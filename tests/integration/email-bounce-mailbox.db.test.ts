import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EmailSuppressionReason, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The bounce mailbox on real PostgreSQL (docs/EMAIL_BOUNCES.md, source 2):
 * the outbox worker remembering what it sent, reports matched through a
 * verified VERP address to that record (after the outbox row is gone), the
 * hard, soft and complaint rules with the BOUNCE_MAILBOX source, each
 * message's bounce and complaint counted once under concurrency, a late
 * bounce moving a broadcast recipient from delivered to bounced, forwarded
 * failures and forged addresses ignored, the poll's lease and position, the
 * write-only settings with their CHECKs, and clean-up. The IMAP server is a
 * fake session; everything else is real.
 */

process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";

const mocks = vi.hoisted(() => ({ broadcast: vi.fn(), rsvp: vi.fn(), alert: vi.fn() }));
// Only the SMTP hand-off is replaced; claims, records and counts are real.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendEventBroadcast: mocks.broadcast,
  sendRSVPConfirmation: mocks.rsvp,
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/opsAlerts")>()), reportOpsAlert: mocks.alert }));

import { prisma } from "@/lib/db";
import { emailKey } from "@/lib/email/emailKey";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret, encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { deliverOutboxBatchWithCount, enqueueEventBroadcastRecipients, enqueueRsvpConfirmation } from "@/lib/outbox";
import { recordMailboxReport, recordSentForBounceMailbox } from "@/lib/core/bounceMailboxReports";
import { recordSoftBounce } from "@/lib/core/emailSuppressions";
import { claimFeedbackReceipt } from "@/lib/core/emailProviderEvents";
import { pollBounceMailbox, type BounceMailboxSession } from "@/lib/email/bounceMailbox";
import { getBounceEnvelopeAddress, getBounceMailboxStatus } from "@/lib/email/bounceMailboxSettings";
import { bounceMailboxSettingsSchema, BOUNCE_PASSWORD_REENTRY_ERROR, saveBounceMailboxSettings } from "@/lib/core/bounceMailboxSettings";
import { parseBounceAddress, verpAddress } from "@/lib/email/verp";
import { parseBounceReport, reportOutcome } from "@/lib/email/bounceReports";
import { purgeExpiredBounceRecords } from "@/lib/retention";
import { clearOutboxQueue } from "../helpers/queues";
import { sampleArf, sampleDsn } from "../helpers/bounceReportSamples";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const address = (label: string) => `${label}-${suffix}@example.test`;
const BOUNCE_ADDRESS = "bounces@mail.example.test";
const base = parseBounceAddress(BOUNCE_ADDRESS)!;
let orgA = "";
let eventA = "";
let savedSettings: Record<string, unknown> | null = null;
const usedKeys = new Set<string>();
const keyOf = (email: string) => {
  const key = emailKey(email);
  usedKeys.add(key);
  return key;
};

const SETTINGS_COLUMNS = {
  bounceMailboxEnabled: true, bounceMailboxAddress: true, bounceImapHost: true, bounceImapPort: true, bounceImapSecure: true,
  bounceImapUser: true, bounceImapPasswordEncrypted: true, bounceImapFolder: true, bounceMailboxDeleteReports: true,
} as const;

async function enableMailbox(extra: Record<string, unknown> = {}) {
  const data = {
    bounceMailboxEnabled: true, bounceMailboxAddress: BOUNCE_ADDRESS, bounceImapHost: "imap.example.test", bounceImapPort: null,
    bounceImapSecure: true, bounceImapUser: "bounces", bounceImapPasswordEncrypted: encryptInstanceConfigSecret("imap-secret", "bounceImapPassword"),
    bounceImapFolder: null, bounceMailboxDeleteReports: true, ...extra,
  };
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
}

async function disableMailbox() {
  await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceMailboxEnabled: false } });
}

/** A fake IMAP folder: messages by UID, and what the poll deleted. */
function fakeMailbox(initial: Array<{ uid: number; raw: string }>, options: { uidValidity?: bigint } = {}) {
  const messages = new Map(initial.map((message) => [message.uid, message.raw]));
  const deleted: number[] = [];
  const reads: number[] = [];
  const state = { uidValidity: options.uidValidity ?? BigInt(7), closed: 0 };
  const connect = async (): Promise<BounceMailboxSession> => ({
    async open() {
      return { uidValidity: state.uidValidity, uidNext: Math.max(0, ...messages.keys()) + 1 };
    },
    async uidsAfter(after) {
      return [...messages.keys()].filter((uid) => uid > after);
    },
    async source(uid) {
      reads.push(uid);
      const raw = messages.get(uid);
      return raw === undefined ? null : new TextEncoder().encode(raw);
    },
    async delete(uids) {
      for (const uid of uids) {
        deleted.push(uid);
        messages.delete(uid);
      }
    },
    async close() {
      state.closed += 1;
    },
  });
  return { messages, deleted, reads, state, connect, add: (uid: number, raw: string) => messages.set(uid, raw) };
}

async function resetPollState() {
  await prisma.emailBounceMailboxState.deleteMany({});
}

async function drain() {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await deliverOutboxBatchWithCount(20)).due === 0) return;
  }
  throw new Error("queue did not drain");
}

/** A send record for a message that was never queued here (the outbox row is gone). */
async function sentMessage(to: string, extra: { organisationId?: string | null; broadcastId?: string | null } = {}) {
  const outboxMessageId = `c${randomUUID().replaceAll("-", "").slice(0, 24)}`;
  keyOf(to);
  await recordSentForBounceMailbox({ outboxMessageId, to, organisationId: extra.organisationId === undefined ? orgA : extra.organisationId, broadcastId: extra.broadcastId ?? null });
  return outboxMessageId;
}

async function suppressions(email: string) {
  return prisma.emailSuppression.findMany({ where: { emailKey: emailKey(email) }, orderBy: { reason: "asc" } });
}

async function today(organisationId: string | null) {
  const day = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
  return prisma.emailDeliveryDay.findFirst({ where: { day, organisationId } });
}

beforeAll(async () => {
  savedSettings = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: SETTINGS_COLUMNS });
  orgA = (await prisma.organisation.create({ data: { name: `Mailbox ${suffix}`, slug: `mailbox-${suffix}` } })).id;
  eventA = (await prisma.event.create({
    data: { organisationId: orgA, title: `Mailbox ${suffix}`, slug: `mailbox-event-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
});

beforeEach(async () => {
  mocks.broadcast.mockReset().mockResolvedValue(undefined);
  mocks.rsvp.mockReset().mockResolvedValue(undefined);
  mocks.alert.mockReset();
  await clearOutboxQueue();
  await resetPollState();
  await disableMailbox();
});

afterAll(async () => {
  await clearOutboxQueue();
  await resetPollState();
  await prisma.emailSuppression.deleteMany({ where: { emailKey: { in: [...usedKeys] } } });
  await prisma.emailSoftBounce.deleteMany({ where: { emailKey: { in: [...usedKeys] } } });
  await prisma.emailSendRecord.deleteMany({ where: { emailKey: { in: [...usedKeys] } } });
  await prisma.organisation.deleteMany({ where: { id: orgA } });
  await prisma.emailDeliveryDay.deleteMany({ where: { organisationId: null, sent: 0 } });
  const restore = savedSettings ?? { bounceMailboxEnabled: false, bounceMailboxAddress: null, bounceImapHost: null, bounceImapPort: null, bounceImapSecure: true, bounceImapUser: null, bounceImapPasswordEncrypted: null, bounceImapFolder: null, bounceMailboxDeleteReports: true };
  await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: restore });
  await prisma.$disconnect();
});

describe("the outbox worker's send records", () => {
  it("remembers each message it sent while the mailbox is on, and nothing while it is off", async () => {
    const guestEmail = address("record");
    keyOf(guestEmail);
    const rsvp = await prisma.rSVP.create({ data: { eventId: eventA, guestEmail, guestName: "Rae Cord", attendeeKey: `guest:${guestEmail}`, status: RsvpStatus.CONFIRMED }, select: { id: true } });
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId: eventA, statuses: [RsvpStatus.CONFIRMED], subject: "Doors", body: "<p>Hi</p>", recipientCount: 1, deliveredCount: 0, failedCount: 0, skippedCount: 0 } });

    await enqueueEventBroadcastRecipients(prisma, [{ to: guestEmail, broadcastId: broadcast.id, rsvpId: rsvp.id }]);
    await drain();
    expect(await prisma.emailSendRecord.count({ where: { emailKey: emailKey(guestEmail) } })).toBe(0);

    await enableMailbox();
    expect(await getBounceEnvelopeAddress()).toEqual(base);
    await enqueueEventBroadcastRecipients(prisma, [{ to: guestEmail, broadcastId: broadcast.id, rsvpId: rsvp.id }]);
    const queued = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "event-broadcast", status: "PENDING" }, select: { id: true } });
    await drain();
    const record = await prisma.emailSendRecord.findUniqueOrThrow({ where: { outboxMessageId: queued.id } });
    expect(record).toMatchObject({ emailKey: emailKey(guestEmail), organisationId: orgA, broadcastId: broadcast.id, hardBouncedAt: null, complainedAt: null });
    // The address is never stored.
    expect(JSON.stringify(record)).not.toContain(guestEmail);
  });

  it("keeps the first record when a message is recorded twice", async () => {
    const id = await sentMessage(address("twice"));
    await recordSentForBounceMailbox({ outboxMessageId: id, to: address("other"), organisationId: null, broadcastId: null });
    const record = await prisma.emailSendRecord.findUniqueOrThrow({ where: { outboxMessageId: id } });
    expect(record.emailKey).toBe(emailKey(address("twice")));
    expect(record.organisationId).toBe(orgA);
  });
});

describe("recording a report", () => {
  it("suppresses a hard bounce once, from the bounce mailbox, and moves the broadcast recipient to bounced", async () => {
    const email = address("hard");
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId: eventA, statuses: [RsvpStatus.CONFIRMED], subject: "Late", body: "<p>Hi</p>", recipientCount: 1, deliveredCount: 1, failedCount: 0, skippedCount: 0 } });
    const id = await sentMessage(email, { broadcastId: broadcast.id });
    const before = (await today(orgA))?.hardBounces ?? 0;

    const results = await Promise.all(Array.from({ length: 5 }, () => recordMailboxReport({ outboxMessageId: id, outcome: { type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: email.toUpperCase() }] } })));
    expect(results.filter((result) => result === "recorded")).toHaveLength(1);
    expect(results.filter((result) => result === "duplicate")).toHaveLength(4);
    const rows = await suppressions(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: EmailSuppressionReason.HARD_BOUNCE, source: "BOUNCE_MAILBOX", organisationId: null, expiresAt: null });
    expect((await today(orgA))?.hardBounces).toBe(before + 1);
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcast.id }, select: { deliveredCount: true, bouncedCount: true } })).toEqual({ deliveredCount: 0, bouncedCount: 1 });
  });

  it("never takes a broadcast's delivered count below zero", async () => {
    const email = address("zero");
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId: eventA, statuses: [RsvpStatus.CONFIRMED], subject: "Zero", body: "<p>Hi</p>", recipientCount: 1, deliveredCount: 0, failedCount: 0, skippedCount: 0 } });
    const id = await sentMessage(email, { broadcastId: broadcast.id });
    await expect(recordMailboxReport({ outboxMessageId: id, outcome: { type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: email }] } })).resolves.toBe("recorded");
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcast.id }, select: { deliveredCount: true, bouncedCount: true } })).toEqual({ deliveredCount: 0, bouncedCount: 0 });
  });

  it("ignores a failure about another mailbox (a forwarding chain) and an unknown message", async () => {
    const email = address("forwarder");
    const id = await sentMessage(email);
    await expect(recordMailboxReport({ outboxMessageId: id, outcome: { type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: address("forwarded-to") }] } })).resolves.toBe("recipient_mismatch");
    await expect(recordMailboxReport({ outboxMessageId: id, outcome: { type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: null }] } })).resolves.toBe("recipient_mismatch");
    await expect(recordMailboxReport({ outboxMessageId: "cnosuchmessage000000000000", outcome: { type: "complaint" } })).resolves.toBe("unknown_message");
    expect(await suppressions(email)).toEqual([]);
  });

  it("ignores an alias expansion's failure and takes the verdict from the recipient's own group", async () => {
    const email = address("alias");
    const id = await sentMessage(email);
    // Final-Recipient is the mailbox the alias expanded to; Original-Recipient is the address Yuyu sent to.
    const alias = reportOutcome(await parseBounceReport(sampleDsn({ to: BOUNCE_ADDRESS, recipient: address("expanded"), status: "5.1.1", originalRecipient: email })));
    expect(alias?.type).toBe("bounce");
    await expect(recordMailboxReport({ outboxMessageId: id, outcome: alias! })).resolves.toBe("recipient_mismatch");
    expect(await suppressions(email)).toEqual([]);
    // A soft failure for the recipient next to a hard failure for another mailbox is a soft bounce.
    const mixed = reportOutcome(await parseBounceReport(sampleDsn({ to: BOUNCE_ADDRESS, recipient: email, status: "5.2.2", extraRecipients: [{ recipient: address("other-mailbox"), action: "failed", status: "5.1.1" }] })));
    await expect(recordMailboxReport({ outboxMessageId: id, outcome: mixed! })).resolves.toBe("recorded");
    expect((await prisma.emailSendRecord.findUniqueOrThrow({ where: { outboxMessageId: id } })).hardBouncedAt).toBeNull();
    expect(await suppressions(email)).toEqual([]);
    expect(await prisma.emailSoftBounce.count({ where: { outboxMessageId: id } })).toBe(1);
  });

  it("counts a soft bounce once per message, shared with the SMTP source, and suppresses on the third", async () => {
    const email = address("soft");
    const first = await sentMessage(email);
    // The mail server already refused this message as a soft bounce while sending.
    await recordSoftBounce({ emailKey: emailKey(email), source: "SMTP", organisationId: orgA, outboxMessageId: first });
    await expect(recordMailboxReport({ outboxMessageId: first, outcome: { type: "bounce", failures: [{ kind: "soft", status: "4.2.2", address: email }] } })).resolves.toBe("duplicate");
    const second = await sentMessage(email);
    const third = await sentMessage(email);
    await expect(recordMailboxReport({ outboxMessageId: second, outcome: { type: "bounce", failures: [{ kind: "soft", status: "5.2.2", address: email }] } })).resolves.toBe("recorded");
    expect(await suppressions(email)).toEqual([]);
    await expect(recordMailboxReport({ outboxMessageId: third, outcome: { type: "bounce", failures: [{ kind: "soft", status: "5.2.2", address: email }] } })).resolves.toBe("recorded");
    const rows = await suppressions(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: EmailSuppressionReason.SOFT_BOUNCE, source: "BOUNCE_MAILBOX" });
    expect(rows[0]!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
  });

  it("counts a hard bounce or complaint once when a provider webhook already counted it", async () => {
    const email = address("cross-source");
    const bounced = await sentMessage(email);
    const complained = await sentMessage(email);
    await prisma.$transaction(async (tx) => {
      await claimFeedbackReceipt(tx, bounced, "HARD_BOUNCE");
      await claimFeedbackReceipt(tx, complained, "COMPLAINT");
    });
    const before = await today(orgA);
    await expect(recordMailboxReport({ outboxMessageId: bounced, outcome: { type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: email }] } })).resolves.toBe("duplicate");
    await expect(recordMailboxReport({ outboxMessageId: complained, outcome: { type: "complaint" } })).resolves.toBe("duplicate");
    const after = await today(orgA);
    expect(after?.hardBounces ?? 0).toBe(before?.hardBounces ?? 0);
    expect(after?.complaints ?? 0).toBe(before?.complaints ?? 0);
    await prisma.emailFeedbackReceipt.deleteMany({ where: { outboxMessageId: { in: [bounced, complained] } } });
  });

  it("records a complaint against the sending organisation once, even when read concurrently", async () => {
    const email = address("complaint");
    const id = await sentMessage(email);
    const before = (await today(orgA))?.complaints ?? 0;
    const results = await Promise.all(Array.from({ length: 4 }, () => recordMailboxReport({ outboxMessageId: id, outcome: { type: "complaint" } })));
    expect(results.filter((result) => result === "recorded")).toHaveLength(1);
    const rows = await suppressions(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: EmailSuppressionReason.COMPLAINT, organisationId: orgA, source: "BOUNCE_MAILBOX" });
    expect((await today(orgA))?.complaints).toBe(before + 1);
  });

  it("counts a complaint about account mail, or from a deleted organisation, for the instance only", async () => {
    const email = address("account-complaint");
    const instanceBefore = (await today(null))?.complaints ?? 0;
    const accountMail = await sentMessage(email, { organisationId: null });
    await expect(recordMailboxReport({ outboxMessageId: accountMail, outcome: { type: "complaint" } })).resolves.toBe("recorded");
    const gone = await sentMessage(email, { organisationId: "deleted-organisation" });
    await expect(recordMailboxReport({ outboxMessageId: gone, outcome: { type: "complaint" } })).resolves.toBe("recorded");
    expect(await suppressions(email)).toEqual([]);
    expect((await today(null))?.complaints).toBe(instanceBefore + 2);
  });
});

describe("polling the mailbox", () => {
  async function queuedAndSent(label: string) {
    const guestEmail = address(label);
    keyOf(guestEmail);
    const rsvp = await prisma.rSVP.create({ data: { eventId: eventA, guestEmail, guestName: label, attendeeKey: `guest:${guestEmail}`, status: RsvpStatus.CONFIRMED }, select: { id: true, checkInToken: true } });
    await enqueueRsvpConfirmation(prisma, { to: guestEmail, eventTitle: "Mailbox", status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
    const queued = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "rsvp-confirmation", status: "PENDING" }, select: { id: true } });
    await drain();
    // A ticket email is deleted once sent: only the send record is left.
    expect(await prisma.outboxMessage.count({ where: { id: queued.id } })).toBe(0);
    return { email: guestEmail, outboxId: queued.id };
  }

  it("starts at the newest message, then records a hard bounce for a ticket email whose outbox row is gone", async () => {
    await enableMailbox();
    const mailbox = fakeMailbox([{ uid: 3, raw: "Subject: old mail\r\n\r\nolder than the bounce mailbox" }]);
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "ok", read: 0, recorded: 0 });
    expect(mailbox.reads).toEqual([]);
    expect(await prisma.emailBounceMailboxState.findUniqueOrThrow({ where: { id: "global" } })).toMatchObject({ uidValidity: BigInt(7), lastUid: BigInt(3), leaseUntil: null, lastError: null });

    const sent = await queuedAndSent("ticket-bounce");
    const verp = verpAddress(base, sent.outboxId)!;
    mailbox.add(4, sampleDsn({ to: verp, recipient: sent.email }));
    mailbox.add(5, "From: someone@example.net\r\nTo: bounces@mail.example.test\r\nSubject: Hello\r\n\r\nNot a report.");
    // Within a minute of the last poll, nothing happens unless forced.
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "skipped" });
    await expect(pollBounceMailbox({ connect: mailbox.connect, force: true })).resolves.toEqual({ status: "ok", read: 2, recorded: 1 });
    expect(mailbox.deleted).toEqual([4]);
    expect(mailbox.messages.has(5)).toBe(true);
    const rows = await suppressions(sent.email);
    expect(rows.map((row) => [row.reason, row.source])).toEqual([[EmailSuppressionReason.HARD_BOUNCE, "BOUNCE_MAILBOX"]]);
    expect(await prisma.emailBounceMailboxState.findUniqueOrThrow({ where: { id: "global" } })).toMatchObject({ lastUid: BigInt(5), lastRead: 2, lastRecorded: 1 });
    const status = await getBounceMailboxStatus();
    expect(status).toMatchObject({ enabled: true, hasPassword: true, passwordUnreadable: false });
    expect(JSON.stringify(status)).not.toContain("imap-secret");
  });

  it("records a complaint report and ignores one with a forged mac or another bounce address", async () => {
    await enableMailbox({ bounceMailboxDeleteReports: false });
    const mailbox = fakeMailbox([]);
    await pollBounceMailbox({ connect: mailbox.connect });
    const sent = await queuedAndSent("arf");
    const verp = verpAddress(base, sent.outboxId)!;
    const forged = verp.replace(/\.[a-z2-7]{13}@/, ".aaaaaaaaaaaaa@");
    mailbox.add(1, sampleArf({ returnPath: forged }));
    mailbox.add(2, sampleArf({ returnPath: verp.replace("@mail.example.test", "@other.example.test") }));
    mailbox.add(3, sampleArf({ returnPath: verp }));
    await expect(pollBounceMailbox({ connect: mailbox.connect, force: true })).resolves.toEqual({ status: "ok", read: 3, recorded: 1 });
    expect(mailbox.deleted).toEqual([]);
    const rows = await suppressions(sent.email);
    expect(rows.map((row) => [row.reason, row.organisationId])).toEqual([[EmailSuppressionReason.COMPLAINT, orgA]]);
  });

  it("lets one replica poll at a time and starts over when the mailbox changes", async () => {
    await enableMailbox();
    const mailbox = fakeMailbox([{ uid: 10, raw: "Subject: x\r\n\r\ny" }]);
    const results = await Promise.all([pollBounceMailbox({ connect: mailbox.connect }), pollBounceMailbox({ connect: mailbox.connect }), pollBounceMailbox({ connect: mailbox.connect })]);
    expect(results.filter((result) => result.status === "ok")).toHaveLength(1);
    expect(results.filter((result) => result.status === "skipped")).toHaveLength(2);
    mailbox.add(11, "Subject: x\r\n\r\ny");
    // Another folder: the position starts again at its newest message.
    await enableMailbox({ bounceImapFolder: "Bounces" });
    await expect(pollBounceMailbox({ connect: mailbox.connect, force: true })).resolves.toEqual({ status: "ok", read: 0, recorded: 0 });
    expect(mailbox.reads).toEqual([]);
    expect((await prisma.emailBounceMailboxState.findUniqueOrThrow({ where: { id: "global" } })).lastUid).toBe(BigInt(11));
  });

  it("records a failure as a category, alerts once, and recovers", async () => {
    await enableMailbox();
    const refused = async (): Promise<BounceMailboxSession> => {
      throw Object.assign(new Error("Authentication failed for bounces"), { authenticationFailed: true });
    };
    await expect(pollBounceMailbox({ connect: refused, force: true })).resolves.toEqual({ status: "error", error: "auth" });
    await expect(pollBounceMailbox({ connect: refused, force: true })).resolves.toEqual({ status: "error", error: "auth" });
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.alert.mock.calls)).not.toContain("bounces@");
    const state = await prisma.emailBounceMailboxState.findUniqueOrThrow({ where: { id: "global" } });
    expect(state).toMatchObject({ lastError: "auth", leaseUntil: null });
    const mailbox = fakeMailbox([]);
    await expect(pollBounceMailbox({ connect: mailbox.connect, force: true })).resolves.toMatchObject({ status: "ok" });
    expect((await prisma.emailBounceMailboxState.findUniqueOrThrow({ where: { id: "global" } })).lastError).toBeNull();
  });

  it("does nothing while the mailbox is off", async () => {
    const mailbox = fakeMailbox([]);
    await expect(pollBounceMailbox({ connect: mailbox.connect, force: true })).resolves.toEqual({ status: "disabled" });
    expect(mailbox.state.closed).toBe(0);
  });
});

describe("the write-only settings", () => {
  const form = (extra: Record<string, unknown> = {}) => bounceMailboxSettingsSchema.parse({ enabled: true, address: "Bounces@Mail.Example.test", host: "imap.example.test", port: "", secure: true, user: "bounces", password: "", folder: "", deleteReports: true, ...extra });

  it("encrypts the password, keeps it for the same server and asks again for another", async () => {
    await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceMailboxEnabled: false, bounceImapHost: null, bounceImapUser: null, bounceImapPasswordEncrypted: null } });
    await expect(saveBounceMailboxSettings(form())).resolves.toEqual({ ok: false, error: "Enter the IMAP password before turning the bounce mailbox on." });
    await expect(saveBounceMailboxSettings(form({ password: "first-secret" }))).resolves.toMatchObject({ ok: true, audit: { enabled: true, passwordChanged: true } });
    const saved = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID }, select: SETTINGS_COLUMNS });
    expect(saved.bounceMailboxAddress).toBe("bounces@mail.example.test");
    expect(saved.bounceImapPasswordEncrypted).not.toContain("first-secret");
    expect(decryptInstanceConfigSecret(saved.bounceImapPasswordEncrypted!, "bounceImapPassword")).toBe("first-secret");

    await expect(saveBounceMailboxSettings(form({ folder: "Bounces" }))).resolves.toMatchObject({ ok: true, audit: { passwordChanged: false, serverChanged: false } });
    await expect(saveBounceMailboxSettings(form({ host: "imap.elsewhere.test" }))).resolves.toEqual({ ok: false, error: BOUNCE_PASSWORD_REENTRY_ERROR });
    await expect(saveBounceMailboxSettings(form({ port: "143", secure: false }))).resolves.toEqual({ ok: false, error: BOUNCE_PASSWORD_REENTRY_ERROR });
    // Turning it off and clearing the server drops the password.
    await expect(saveBounceMailboxSettings(form({ enabled: false, host: "", user: "" }))).resolves.toMatchObject({ ok: true });
    expect((await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID }, select: { bounceImapPasswordEncrypted: true } })).bounceImapPasswordEncrypted).toBeNull();
  });

  it("refuses an address that cannot carry the VERP tag", () => {
    expect(bounceMailboxSettingsSchema.safeParse({ enabled: false, address: "bounces+x@example.test", secure: true, deleteReports: true }).success).toBe(false);
    expect(bounceMailboxSettingsSchema.safeParse({ enabled: false, address: "a-very-long-bounce-local-part@example.test", secure: true, deleteReports: true }).success).toBe(false);
    expect(bounceMailboxSettingsSchema.safeParse({ enabled: true, secure: true, deleteReports: true }).success).toBe(false);
  });

  it("is enforced by the database: on needs a complete mailbox, and the port is a port", async () => {
    await expect(prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceMailboxEnabled: true, bounceMailboxAddress: null } })).rejects.toThrow(/InstanceSetting_bounce_mailbox_complete|check constraint/i);
    await expect(prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceImapPort: 70000 } })).rejects.toThrow(/InstanceSetting_bounce_imap_port|check constraint/i);
    await expect(prisma.emailSendRecord.create({ data: { outboxMessageId: `c${suffix}shape`, emailKey: "not-a-key" } })).rejects.toThrow(/EmailSendRecord_email_key_shape|check constraint/i);
  });
});

describe("the operator key check", () => {
  /** Runs scripts/check-instance-secrets.mjs as an operator would. */
  function keyCheckOutput() {
    const run = spawnSync(process.execPath, ["scripts/check-instance-secrets.mjs"], { encoding: "utf8", env: process.env });
    const output = `${run.stdout}${run.stderr}`;
    if (!/Stored secrets decrypt|MFA_ENCRYPTION_KEY cannot decrypt/.test(output)) throw new Error(`check-instance-secrets did not finish (exit ${run.status}).`);
    return output;
  }

  it("reports a bounce mailbox password this key cannot decrypt, and where to re-enter it", async () => {
    await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceMailboxEnabled: false, bounceImapPasswordEncrypted: encryptInstanceConfigSecret("imap-secret", "bounceImapPassword") } });
    expect(keyCheckOutput()).not.toContain("Bounce mailbox IMAP password");
    // A value encrypted under another key: right shape, wrong authentication tag.
    const foreign = ["v1", randomBytes(12).toString("base64url"), randomBytes(16).toString("base64url"), randomBytes(11).toString("base64url")].join(".");
    await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceImapPasswordEncrypted: foreign } });
    const output = keyCheckOutput();
    expect(output).toContain("Bounce mailbox IMAP password (Super admin -> Email)");
    expect(output).not.toContain(foreign);
    await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { bounceImapPasswordEncrypted: null } });
  });
});

describe("clean-up", () => {
  it("deletes send records after 30 days", async () => {
    const email = address("old");
    const id = await sentMessage(email);
    await prisma.emailSendRecord.update({ where: { outboxMessageId: id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
    const fresh = await sentMessage(email);
    await purgeExpiredBounceRecords();
    expect(await prisma.emailSendRecord.count({ where: { outboxMessageId: id } })).toBe(0);
    expect(await prisma.emailSendRecord.count({ where: { outboxMessageId: fresh } })).toBe(1);
  });
});
