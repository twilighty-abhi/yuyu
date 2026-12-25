import "server-only";

import crypto from "node:crypto";
import { EmailSuppressionSource, Prisma, type EmailEventProvider } from "@prisma/client";
import { prisma } from "@/lib/db";
import { emailKey, emailSubkey, isEmailKeyShape } from "@/lib/email/emailKey";
import { addDeliveryCounts } from "@/lib/email/deliveryStats";
import { verifyMessageReference, type MessageReference } from "@/lib/email/messageReference";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { recordComplaintIn, recordHardBounce, recordSoftBounce } from "@/lib/core/emailSuppressions";

/*
 * Recording a bounce or complaint reported after the message left Yuyu: by
 * an email provider's signed webhook (docs/EMAIL_BOUNCES.md, "Provider
 * webhooks"), and by any later source that matches a report to its message
 * the same way. The rules are those of lib/core/emailSuppressions.ts; this
 * adds what a late report needs:
 *
 * - The report's message reference (lib/email/messageReference.ts) says which
 *   message, organisation and broadcast it is about. It counts only when it
 *   verifies for the reported recipient.
 * - Reports repeat (provider retries, a webhook and a mailbox both
 *   reporting). A hard bounce or complaint moves the counts once per message:
 *   the first report claims an `EmailFeedbackReceipt` in the same transaction.
 *   Soft bounces already count once per message (`EmailSoftBounce`).
 * - A late hard bounce of a broadcast recipient moves one from the
 *   broadcast's delivered count to its bounced count.
 *
 * Without a verified reference a hard bounce still suppresses the address
 * (that needs no organisation) but changes no count; a soft bounce or
 * complaint is not recorded, since neither can be counted once or matched
 * to an organisation. Nothing here logs an address, key or reference.
 */

export type FeedbackKind = "hard" | "soft" | "complaint";

export type FeedbackOutcome = "recorded" | "duplicate" | "ignored";

type FeedbackReason = "HARD_BOUNCE" | "COMPLAINT";

/**
 * Claims the receipt for one message's hard bounce or complaint: true the
 * first time, false when it was already counted. Run it in the transaction
 * that counts the report.
 */
export async function claimFeedbackReceipt(tx: Prisma.TransactionClient, outboxMessageId: string, reason: FeedbackReason, at = new Date()): Promise<boolean> {
  const rows = await tx.$queryRaw<{ claimed: number }[]>`
    INSERT INTO "EmailFeedbackReceipt" ("outboxMessageId", "reason", "receivedAt")
    VALUES (${outboxMessageId}, ${reason}, ${sqlUtcTimestamp(at)})
    ON CONFLICT ("outboxMessageId", "reason") DO NOTHING
    RETURNING 1 AS "claimed"`;
  return rows.length === 1;
}

/**
 * Moves one recipient of a broadcast from delivered to bounced. Only on a
 * broadcast whose counts are tracked, of the organisation the reference
 * named, and never below zero.
 */
async function moveDeliveredToBounced(tx: Prisma.TransactionClient, broadcastId: string, organisationId: string) {
  await tx.$executeRaw`
    UPDATE "EventBroadcast" AS b
    SET "deliveredCount" = b."deliveredCount" - 1, "bouncedCount" = b."bouncedCount" + 1
    FROM "Event" AS e
    WHERE b."id" = ${broadcastId} AND e."id" = b."eventId" AND e."organisationId" = ${organisationId}
      AND b."deliveredCount" > 0`;
}

export type DeliveryFeedback = {
  kind: FeedbackKind;
  emailKey: string;
  reference: MessageReference | null;
  source: EmailSuppressionSource;
  at?: Date;
};

/** Records one late bounce or complaint (see the file comment for the rules). */
export async function recordDeliveryFeedback(feedback: DeliveryFeedback, client: typeof prisma = prisma): Promise<FeedbackOutcome> {
  if (!isEmailKeyShape(feedback.emailKey)) throw new Error("Invalid email key.");
  const at = feedback.at ?? new Date();
  const { reference } = feedback;

  if (feedback.kind === "hard") {
    if (!reference) {
      await recordHardBounce(client, { emailKey: feedback.emailKey, source: feedback.source, at });
      return "recorded";
    }
    return client.$transaction(async (tx) => {
      const fresh = await claimFeedbackReceipt(tx, reference.outboxMessageId, "HARD_BOUNCE", at);
      await recordHardBounce(tx, { emailKey: feedback.emailKey, source: feedback.source, at });
      if (!fresh) return "duplicate";
      await addDeliveryCounts(tx, { organisationId: reference.organisationId, counts: { hardBounces: 1 }, at });
      if (reference.broadcastId && reference.organisationId) await moveDeliveredToBounced(tx, reference.broadcastId, reference.organisationId);
      return "recorded";
    });
  }

  if (feedback.kind === "soft") {
    if (!reference) return "ignored";
    const result = await recordSoftBounce({ emailKey: feedback.emailKey, source: feedback.source, organisationId: reference.organisationId, outboxMessageId: reference.outboxMessageId, at }, client);
    return result.counted ? "recorded" : "duplicate";
  }

  // A complaint is about one organisation's email; account mail has none.
  const organisationId = reference?.organisationId;
  if (!reference || !organisationId) return "ignored";
  try {
    return await client.$transaction(async (tx) => {
      if (!(await claimFeedbackReceipt(tx, reference.outboxMessageId, "COMPLAINT", at))) return "duplicate";
      const { recorded } = await recordComplaintIn(tx, { emailKey: feedback.emailKey, organisationId, source: feedback.source, at });
      return recorded ? "recorded" : "ignored";
    });
  } catch (error) {
    // The organisation was deleted between the check and the insert.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return "ignored";
    throw error;
  }
}

/** One report as a provider parser gives it: the kind, the recipient's address and the reference it carried. */
export type ReportedFeedback = { kind: FeedbackKind; recipient: string; reference: string | null };

export type ReportSummary = Record<FeedbackOutcome, number>;

/**
 * Records the reports of one verified webhook request, in order. Each
 * reference is checked against its own recipient; one that does not verify
 * is treated as missing. Throws on a database error, so the provider retries
 * the request (every report is idempotent).
 */
export async function recordReportedFeedback(reports: readonly ReportedFeedback[], source: EmailSuppressionSource, client: typeof prisma = prisma): Promise<ReportSummary> {
  const summary: ReportSummary = { recorded: 0, duplicate: 0, ignored: 0 };
  for (const report of reports) {
    const outcome = await recordDeliveryFeedback({
      kind: report.kind,
      emailKey: emailKey(report.recipient),
      reference: verifyMessageReference(report.reference, report.recipient),
      source,
    }, client);
    summary[outcome] += 1;
  }
  return summary;
}

const PROVIDER_TOKEN_LABEL = "yuyu-email-provider-token-v1";
const PROVIDER_TOKEN_PREFIX = "email-provider-token:";

/**
 * Claims a provider's one-time signature token (Mailgun's HMAC covers only
 * its timestamp and token, not the event; lib/email/providerEvents/index.ts).
 * True when the token is new, or was claimed before by the same payload (a
 * provider retry, which is idempotent); false when another payload already
 * used it. The claim is a `VerificationToken` row, so its uniqueness holds
 * across workers and replicas (like the MFA replay markers) and retention
 * deletes it once `expires` passes, when the signature is refused anyway.
 * Only keyed digests are stored, never the token or the payload.
 */
export async function claimProviderToken(
  claim: { provider: EmailEventProvider; token: string; payloadDigest: string; expires: Date },
  client: typeof prisma = prisma,
): Promise<boolean> {
  const digest = (value: string) => crypto.createHmac("sha256", emailSubkey(PROVIDER_TOKEN_LABEL)).update(value, "utf8").digest("hex");
  const token = `${PROVIDER_TOKEN_PREFIX}${digest(`token\n${claim.provider}\n${claim.token}`)}`;
  const identifier = `${PROVIDER_TOKEN_PREFIX}${digest(`payload\n${claim.provider}\n${claim.payloadDigest}`)}`;
  const created = await client.verificationToken.createMany({ data: { identifier, token, expires: claim.expires }, skipDuplicates: true });
  if (created.count === 1) return true;
  const existing = await client.verificationToken.findUnique({ where: { token }, select: { identifier: true } });
  return existing?.identifier === identifier;
}
