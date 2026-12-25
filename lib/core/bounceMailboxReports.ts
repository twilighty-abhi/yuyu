import "server-only";

import { EmailSuppressionSource, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { emailKey } from "@/lib/email/emailKey";
import { addDeliveryCounts } from "@/lib/email/deliveryStats";
import { bounceVerdictFor, type ReportOutcome } from "@/lib/email/bounceReports";
import { claimFeedbackReceipt } from "@/lib/core/emailProviderEvents";
import { isDeletedOrganisationError, recordComplaintIn, recordHardBounce, recordSoftBounce } from "@/lib/core/emailSuppressions";

/*
 * Recording what the bounce mailbox finds (docs/EMAIL_BOUNCES.md, source 2).
 *
 * While the mailbox is on, the outbox worker keeps one EmailSendRecord per
 * message it handed to the mail server with a VERP envelope sender: the
 * recipient's email key (never the address), the organisation and the
 * broadcast. A report names the message through its verified VERP address
 * (lib/email/verp.ts) and is matched to that record, because the outbox row
 * itself may be gone (link-bearing messages are deleted once sent).
 *
 * - A bounce counts only when a failed recipient group of the report is
 *   about the message's recipient: its Final-Recipient (or, only when the
 *   group has none, its Original-Recipient). A failure further down a
 *   forwarding chain or alias expansion (Final-Recipient another mailbox,
 *   Original-Recipient the message's recipient) is about another mailbox
 *   and must not silence this one. The verdict comes from the matching
 *   groups alone, never from a group about another mailbox.
 * - Each message's hard bounce and complaint count once (`hardBouncedAt`,
 *   `complainedAt`, claimed with a conditional update in the transaction that
 *   records them), so a report read twice, by a retried poll or a second
 *   replica, changes nothing. Soft bounces are unique per message already
 *   (EmailSoftBounce.outboxMessageId), shared with the SMTP source.
 * - A late hard bounce on a broadcast moves one recipient from delivered to
 *   bounced.
 *
 * Nothing here stores, logs or audits the report, an address or a key.
 */

/** How long a send record is kept: reports later than this are not matched. */
export const SEND_RECORD_KEEP_DAYS = 30;

export type MailboxReportResult =
  /** The report changed something. */
  | "recorded"
  /** This message's bounce or complaint was already recorded. */
  | "duplicate"
  /** No send record for the message (sent while the mailbox was off, or over 30 days ago). */
  | "unknown_message"
  /** The failed recipient is not the message's recipient. */
  | "recipient_mismatch";

/**
 * Remembers one message sent with a VERP envelope sender. Called by the
 * outbox worker after the mail server accepted it; a retry of the same
 * message keeps the first row.
 */
export async function recordSentForBounceMailbox(input: { outboxMessageId: string; to: string; organisationId: string | null; broadcastId: string | null }, client: typeof prisma = prisma): Promise<void> {
  await client.emailSendRecord.createMany({
    data: [{ outboxMessageId: input.outboxMessageId, emailKey: emailKey(input.to), organisationId: input.organisationId, broadcastId: input.broadcastId }],
    skipDuplicates: true,
  });
}

async function moveDeliveredToBounced(tx: Prisma.TransactionClient, broadcastId: string) {
  // Only broadcasts whose counts are tracked, and never below zero (CHECKs).
  await tx.$executeRaw`
    UPDATE "EventBroadcast"
    SET "deliveredCount" = "deliveredCount" - 1, "bouncedCount" = "bouncedCount" + 1
    WHERE "id" = ${broadcastId} AND "deliveredCount" IS NOT NULL AND "deliveredCount" > 0`;
}

/**
 * Records one report about one message. `outcome` comes from
 * lib/email/bounceReports.ts (`reportOutcome`), never null here.
 */
export async function recordMailboxReport(input: { outboxMessageId: string; outcome: NonNullable<ReportOutcome>; at?: Date }, client: typeof prisma = prisma): Promise<MailboxReportResult> {
  const at = input.at ?? new Date();
  const record = await client.emailSendRecord.findUnique({ where: { outboxMessageId: input.outboxMessageId } });
  if (!record) return "unknown_message";
  const source = EmailSuppressionSource.BOUNCE_MAILBOX;

  if (input.outcome.type === "bounce") {
    const verdict = bounceVerdictFor(input.outcome.failures, (address) => emailKey(address) === record.emailKey);
    if (!verdict) return "recipient_mismatch";
    if (verdict.kind === "soft") {
      const result = await recordSoftBounce({ emailKey: record.emailKey, source, organisationId: record.organisationId, outboxMessageId: record.outboxMessageId, at }, client);
      return result.counted ? "recorded" : "duplicate";
    }
    return client.$transaction(async (tx) => {
      const claimed = await tx.emailSendRecord.updateMany({ where: { outboxMessageId: record.outboxMessageId, hardBouncedAt: null }, data: { hardBouncedAt: at } });
      if (claimed.count !== 1) return "duplicate" as const;
      // A provider webhook may have counted this message's bounce already (lib/core/emailProviderEvents.ts): it counts once.
      if (!(await claimFeedbackReceipt(tx, record.outboxMessageId, "HARD_BOUNCE", at))) return "duplicate" as const;
      await recordHardBounce(tx, { emailKey: record.emailKey, source, at });
      await addDeliveryCounts(tx, { organisationId: record.organisationId, counts: { hardBounces: 1 }, at });
      if (record.broadcastId) await moveDeliveredToBounced(tx, record.broadcastId);
      return "recorded" as const;
    });
  }

  const complaint = async (organisationId: string | null) => client.$transaction(async (tx) => {
    const claimed = await tx.emailSendRecord.updateMany({ where: { outboxMessageId: record.outboxMessageId, complainedAt: null }, data: { complainedAt: at } });
    if (claimed.count !== 1) return "duplicate" as const;
    // Likewise a complaint a provider webhook already counted.
    if (!(await claimFeedbackReceipt(tx, record.outboxMessageId, "COMPLAINT", at))) return "duplicate" as const;
    // Mail without an organisation (account mail) or from one deleted since
    // counts as the instance's complaint only: there is no organisation to
    // opt the address out of.
    const recorded = organisationId ? (await recordComplaintIn(tx, { emailKey: record.emailKey, organisationId, source, at })).recorded : false;
    if (!recorded) await addDeliveryCounts(tx, { organisationId: null, counts: { complaints: 1 }, at });
    return "recorded" as const;
  });
  try {
    return await complaint(record.organisationId);
  } catch (error) {
    // The organisation was deleted between the check and the insert.
    if (isDeletedOrganisationError(error)) return complaint(null);
    throw error;
  }
}
