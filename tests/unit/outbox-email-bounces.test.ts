import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxStatus, RsvpStatus } from "@prisma/client";

/*
 * Send-time bounces in the outbox worker (docs/EMAIL_BOUNCES.md). A hard
 * bounce finishes the message at once (failed, status code only), suppresses
 * the address and counts as bounced on its broadcast, in one transaction; a
 * soft bounce is counted once and the message retried; neither raises an
 * alert of its own; any other refusal behaves as before. PostgreSQL
 * behaviour is in tests/integration/email-bounces.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  rsvpFind: vi.fn(),
  broadcastFind: vi.fn(),
  broadcastTally: vi.fn(),
  queryRaw: vi.fn(),
  send: vi.fn(),
  sendCollaborator: vi.fn(),
  preference: vi.fn(),
  hardBounce: vi.fn(),
  softBounce: vi.fn(),
  addCounts: vi.fn(),
  checkAlerts: vi.fn(),
  tallySent: vi.fn(),
  tallyFlush: vi.fn(),
  alert: vi.fn(),
  claimReceipt: vi.fn(),
  log: [] as string[],
}));

vi.mock("@/lib/db", () => {
  const client = {
    outboxMessage: { updateMany: mocks.updateMany, findMany: mocks.findMany, deleteMany: mocks.deleteMany },
    rSVP: { findUnique: mocks.rsvpFind, findFirst: vi.fn() },
    eventBroadcast: { findUnique: mocks.broadcastFind, updateMany: mocks.broadcastTally },
    $queryRaw: mocks.queryRaw,
  };
  const prisma = {
    ...client,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      mocks.log.push("begin");
      const tx = {
        ...client,
        outboxMessage: {
          updateMany: (args: unknown) => { mocks.log.push("tx.outbox.updateMany"); return mocks.updateMany(args); },
          deleteMany: (args: unknown) => { mocks.log.push("tx.outbox.deleteMany"); return mocks.deleteMany(args); },
        },
        eventBroadcast: { updateMany: (args: unknown) => { mocks.log.push("tx.tally"); return mocks.broadcastTally(args); } },
        marker: "tx",
      };
      const result = await fn(tx);
      mocks.log.push("commit");
      return result;
    },
  };
  return { prisma };
});
vi.mock("@/lib/email", () => ({ sendEventBroadcast: mocks.send, sendCollaboratorInvitation: mocks.sendCollaborator }));
vi.mock("@/lib/email/preferences", () => ({ deliveryPreference: mocks.preference }));
vi.mock("@/lib/core/emailSuppressions", () => ({ recordHardBounce: mocks.hardBounce, recordSoftBounce: mocks.softBounce }));
vi.mock("@/lib/core/emailProviderEvents", () => ({ claimFeedbackReceipt: mocks.claimReceipt }));
vi.mock("@/lib/email/providerWebhookSettings", () => ({ enabledEmailEventProviders: vi.fn(async () => []) }));
vi.mock("@/lib/email/deliveryStats", () => ({
  addDeliveryCounts: mocks.addCounts,
  checkEmailRateAlerts: mocks.checkAlerts,
  createDeliveryTally: () => {
    let total = 0;
    return { sent: (organisationId: string | null) => { total += 1; mocks.tallySent(organisationId); }, get total() { return total; }, flush: mocks.tallyFlush };
  },
}));
vi.mock("@/lib/deliveryTurn", () => ({ markOrganisationsServed: vi.fn(), markEmailClassServed: vi.fn(), accountMailGoesFirst: vi.fn(async () => true) }));
vi.mock("@/lib/instanceBrandingSettings", () => ({ getInstanceBranding: vi.fn() }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.alert }));

import { deliverOutboxBatchWithCount } from "@/lib/outbox";

const ADDRESS = "priya@example.test";

beforeAll(() => {
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test");
  vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

function broadcastMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_1",
    kind: "event-broadcast",
    payload: { to: ADDRESS, broadcastId: "cbroadcast0000000000001", rsvpId: "rsvp_1" },
    status: OutboxStatus.PENDING,
    attempts: 0,
    availableAt: new Date(),
    lockedAt: null,
    sentAt: null,
    lastError: null,
    createdAt: new Date("2030-01-01T00:00:00Z"),
    organisationId: "org_1",
    ...overrides,
  };
}

/** A single-recipient refusal as Nodemailer throws it. */
function refusal(response: string) {
  return Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), { code: "EENVELOPE", response, responseCode: Number(response.slice(0, 3)), command: "RCPT TO" });
}

function finishCalls() {
  return mocks.updateMany.mock.calls.map(([args]) => args).filter((args) => args.where?.lockedAt instanceof Date);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.log.length = 0;
  mocks.queryRaw.mockResolvedValue([]);
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.deleteMany.mockResolvedValue({ count: 1 });
  mocks.broadcastTally.mockResolvedValue({ count: 1 });
  mocks.preference.mockResolvedValue({ optedOut: false, unsubscribe: null });
  mocks.softBounce.mockResolvedValue({ counted: true, suppressed: false });
  mocks.tallyFlush.mockResolvedValue(undefined);
  mocks.checkAlerts.mockResolvedValue(0);
  mocks.claimReceipt.mockResolvedValue(true);
  mocks.broadcastFind.mockResolvedValue({
    subject: "Update",
    body: "<p>Hello</p>",
    design: "classic",
    statuses: [RsvpStatus.CONFIRMED],
    attendance: "ANY",
    essentialNotice: false,
    eventId: "event_1",
    event: { title: "Mixer", slug: "mixer", startDateTime: new Date("2030-03-07T12:30:00Z"), timezone: "UTC", location: "Hall A", isOnline: false, coverImageUrl: null, page: null, organisationId: "org_1", organisation: { name: "Org", slug: "org", logoUrl: null } },
  });
  mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: ADDRESS, user: null, pass: null, crewMember: null });
});

describe("hard bounces at send time", () => {
  it("finishes the message as a hard bounce in one transaction, without retrying or alerting", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockRejectedValue(refusal("550 5.1.1 The email account that you tried to reach does not exist"));

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ sent: 0, failed: 0, bounced: 1, due: 1 });

    expect(finishCalls().at(-1)).toEqual({
      where: { id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) },
      data: { status: OutboxStatus.FAILED, lockedAt: null, lastError: "Hard bounce (5.1.1)" },
    });
    // The suppression is keyed by the HMAC, never the address.
    expect(mocks.hardBounce).toHaveBeenCalledWith(expect.objectContaining({ marker: "tx" }), { emailKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), source: "SMTP" });
    expect(JSON.stringify(mocks.hardBounce.mock.calls)).not.toContain(ADDRESS);
    expect(mocks.broadcastTally).toHaveBeenCalledWith({ where: { id: "cbroadcast0000000000001", deliveredCount: { not: null } }, data: { bouncedCount: { increment: 1 } } });
    expect(mocks.addCounts).toHaveBeenCalledWith(expect.objectContaining({ marker: "tx" }), { organisationId: "org_1", counts: { hardBounces: 1 } });
    expect(mocks.log).toEqual(["begin", "tx.outbox.updateMany", "tx.tally", "commit"]);
    // It reached the mail server, so it counts as sent for the day's rates.
    expect(mocks.tallySent).toHaveBeenCalledWith("org_1");
    expect(mocks.tallyFlush).toHaveBeenCalledTimes(1);
    expect(mocks.checkAlerts).toHaveBeenCalledTimes(1);
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.softBounce).not.toHaveBeenCalled();
  });

  it("records the suppression but counts nothing when another worker took the claim", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockRejectedValue(refusal("550 5.1.1 unknown"));
    mocks.updateMany.mockImplementation(async (args: { where: { lockedAt?: unknown } }) => ({ count: args.where.lockedAt instanceof Date ? 0 : 1 }));

    await deliverOutboxBatchWithCount(20);

    expect(mocks.hardBounce).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
    expect(mocks.addCounts).not.toHaveBeenCalled();
  });

  it("claims the message's receipt in the same transaction, so a later provider report of the same bounce counts nothing", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockRejectedValue(refusal("550 5.1.1 unknown"));

    await deliverOutboxBatchWithCount(20);

    expect(mocks.claimReceipt).toHaveBeenCalledWith(expect.objectContaining({ marker: "tx" }), "msg_1", "HARD_BOUNCE");
  });

  it("counts nothing when the bounce was already reported for this message", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockRejectedValue(refusal("550 5.1.1 unknown"));
    mocks.claimReceipt.mockResolvedValue(false);

    await deliverOutboxBatchWithCount(20);

    expect(mocks.hardBounce).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
    expect(mocks.addCounts).not.toHaveBeenCalled();
  });

  it("deletes a link-bearing message instead of keeping it as failed", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ kind: "collaborator-invite", payload: { to: ADDRESS, eventTitle: "Mixer", inviteUrl: "https://events.example.test/invite/secret" }, organisationId: null })]);
    mocks.sendCollaborator.mockRejectedValue(refusal("550 5.2.1 account disabled"));

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ bounced: 1, failed: 0 });

    expect(mocks.log).toEqual(["begin", "tx.outbox.deleteMany", "commit"]);
    expect(finishCalls()).toEqual([]);
    expect(mocks.hardBounce).toHaveBeenCalledTimes(1);
    expect(mocks.addCounts).toHaveBeenCalledWith(expect.anything(), { organisationId: null, counts: { hardBounces: 1 } });
  });
});

describe("soft bounces at send time", () => {
  it("counts the soft bounce once and retries the message like any failure, without an alert", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ attempts: 2 })]);
    mocks.send.mockRejectedValue(refusal("452 4.2.2 The recipient's inbox is out of storage space"));

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ sent: 0, failed: 1, bounced: 0 });

    expect(mocks.softBounce).toHaveBeenCalledWith({ emailKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), source: "SMTP", organisationId: "org_1", outboxMessageId: "msg_1" });
    expect(finishCalls().at(-1)).toMatchObject({ data: { status: OutboxStatus.PENDING } });
    expect(mocks.hardBounce).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.tallySent).not.toHaveBeenCalled();
  });

  it("still retries the message when the soft bounce cannot be recorded", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockRejectedValue(refusal("552 5.2.2 Mailbox full"));
    mocks.softBounce.mockRejectedValue(new Error("database unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ failed: 1 });

    expect(finishCalls().at(-1)).toMatchObject({ data: { status: OutboxStatus.PENDING } });
    expect(warn.mock.calls.flat().join(" ")).not.toContain(ADDRESS);
    warn.mockRestore();
  });
});

describe("other refusals", () => {
  it("handle a policy refusal exactly as before: a retry with an alert, nothing recorded", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockRejectedValue(refusal("550 5.7.1 Message rejected as spam"));

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ failed: 1, bounced: 0 });

    expect(mocks.hardBounce).not.toHaveBeenCalled();
    expect(mocks.softBounce).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ title: "Email delivery failed; will retry" }));
  });

  it("count a delivered message as sent for the day", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockResolvedValue(undefined);

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ sent: 1, bounced: 0 });

    expect(mocks.tallySent).toHaveBeenCalledWith("org_1");
    expect(mocks.tallyFlush).toHaveBeenCalledTimes(1);
  });

  it("never fail the batch when the day's counts cannot be saved", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.send.mockResolvedValue(undefined);
    mocks.tallyFlush.mockRejectedValue(new Error("database unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ sent: 1 });
    warn.mockRestore();
  });
});
