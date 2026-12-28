import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxStatus, RsvpStatus } from "@prisma/client";

/*
 * Per-broadcast delivery counts (EventBroadcast.deliveredCount, failedCount,
 * skippedCount) and campaign tags on a broadcast's event links. The real
 * PostgreSQL behaviour (concurrent workers, rollbacks) is covered in
 * tests/integration/broadcast-delivery-counts.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  rsvpFind: vi.fn(),
  rsvpFindFirst: vi.fn(),
  broadcastFind: vi.fn(),
  broadcastTally: vi.fn(),
  eventFind: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
  send: vi.fn(),
  /** Calls in order, so a test can tell what ran inside the transaction. */
  log: [] as string[],
}));

vi.mock("@/lib/db", () => {
  const client = {
    outboxMessage: { updateMany: mocks.updateMany, findMany: mocks.findMany, deleteMany: mocks.deleteMany },
    rSVP: { findUnique: mocks.rsvpFind, findFirst: mocks.rsvpFindFirst },
    eventBroadcast: { findUnique: mocks.broadcastFind, updateMany: mocks.broadcastTally },
    event: { findUnique: mocks.eventFind },
    // Delivery checks suppressions when email keys can be made (MFA_ENCRYPTION_KEY set, as in CI).
    emailSuppression: { findFirst: async () => null, findMany: async () => [] },
    $queryRaw: mocks.queryRaw,
  };
  const prisma = {
    ...client,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      mocks.transaction();
      mocks.log.push("begin");
      // The transaction client is the only one that may count.
      const tx = {
        ...client,
        outboxMessage: {
          updateMany: (args: unknown) => { mocks.log.push("tx.outbox.updateMany"); return mocks.updateMany(args); },
          deleteMany: (args: unknown) => { mocks.log.push("tx.outbox.deleteMany"); return mocks.deleteMany(args); },
        },
        eventBroadcast: { updateMany: (args: unknown) => { mocks.log.push("tx.tally"); return mocks.broadcastTally(args); } },
      };
      const result = await fn(tx);
      mocks.log.push("commit");
      return result;
    },
  };
  return { prisma };
});
vi.mock("@/lib/email", () => ({ sendEventBroadcast: mocks.send }));
vi.mock("@/lib/deliveryTurn", () => ({ markOrganisationsServed: vi.fn(), markEmailClassServed: vi.fn(), accountMailGoesFirst: vi.fn(async () => true) }));
vi.mock("@/lib/instanceBrandingSettings", () => ({ getInstanceBranding: vi.fn() }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: vi.fn() }));

import { deliverOutboxBatch, OUTBOX_KINDS_ADDED_AFTER_1_0, BULK_OUTBOX_KINDS } from "@/lib/outbox";

beforeAll(() => {
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const broadcastEvent = {
  title: "Mixer",
  slug: "mixer",
  startDateTime: new Date("2030-03-07T12:30:00.000Z"),
  timezone: "Asia/Kolkata",
  location: "Hall A",
  isOnline: false,
  coverImageUrl: null,
  page: null,
  organisation: { name: "Org", slug: "org", logoUrl: null },
};

function broadcastMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_1",
    kind: "event-broadcast",
    payload: { to: "priya@example.test", broadcastId: "cbroadcast0000000000001", rsvpId: "rsvp_1" },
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

/** The finish of the message: the outbox call made after the claim. */
function finishCalls() {
  return mocks.updateMany.mock.calls.map(([args]) => args).filter((args) => args.where?.lockedAt instanceof Date);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.log.length = 0;
  mocks.queryRaw.mockResolvedValue([]);
  mocks.rsvpFindFirst.mockResolvedValue(null);
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.deleteMany.mockResolvedValue({ count: 1 });
  mocks.broadcastTally.mockResolvedValue({ count: 1 });
  mocks.send.mockResolvedValue(undefined);
  mocks.broadcastFind.mockResolvedValue({
    subject: "Update",
    body: '<p><a href="{{eventUrl}}">Event</a> <a href="{{scheduleUrl}}">Programme</a> <a href="{{ticketLink}}">Ticket</a> <a href="{{feedbackUrl}}">Feedback</a> <a href="https://elsewhere.example.test/page">Elsewhere</a></p>',
    design: "classic",
    statuses: [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED],
    attendance: "ANY",
    eventId: "event_1",
    event: broadcastEvent,
  });
  mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null, pass: null });
});

describe("broadcast delivery counts", () => {
  it("counts a delivered message once, inside the transaction that marks it sent", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });

    expect(mocks.broadcastTally).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastTally).toHaveBeenCalledWith({
      where: { id: "cbroadcast0000000000001", deliveredCount: { not: null } },
      data: { deliveredCount: { increment: 1 } },
    });
    expect(mocks.log).toEqual(["begin", "tx.outbox.updateMany", "tx.tally", "commit"]);
    expect(finishCalls().at(-1)).toMatchObject({ where: { id: "msg_1", status: OutboxStatus.PROCESSING }, data: { status: OutboxStatus.SENT } });
  });

  it("counts nothing when another worker took over the claim before the finish", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    // The claim succeeds, then this worker's finish no longer matches its lockedAt.
    mocks.updateMany.mockImplementation(async (args: { where: { lockedAt?: unknown } }) => ({ count: args.where.lockedAt instanceof Date ? 0 : 1 }));
    await deliverOutboxBatch();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
  });

  it("counts nothing when the message was claimed by another pass first", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await deliverOutboxBatch();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
  });

  it("does not count a failure that goes back to the queue for a retry", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ attempts: 0 })]);
    mocks.send.mockRejectedValue(Object.assign(new Error("450 mailbox busy"), { code: "EENVELOPE", responseCode: 450 }));
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(finishCalls().at(-1)).toMatchObject({ data: { status: OutboxStatus.PENDING } });
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("counts the permanent failure on the last attempt once, with the FAILED update", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ attempts: 7 })]);
    mocks.send.mockRejectedValue(Object.assign(new Error("550 no such user"), { code: "EENVELOPE", responseCode: 550 }));
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(finishCalls().at(-1)).toMatchObject({ data: { status: OutboxStatus.FAILED } });
    expect(mocks.broadcastTally).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastTally).toHaveBeenCalledWith({
      where: { id: "cbroadcast0000000000001", failedCount: { not: null } },
      data: { failedCount: { increment: 1 } },
    });
    expect(mocks.log).toEqual(["begin", "tx.outbox.updateMany", "tx.tally", "commit"]);
  });

  it("counts a recipient dropped as no longer eligible as skipped, with the delete", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.REJECTED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null, pass: null });
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.broadcastTally).toHaveBeenCalledWith({
      where: { id: "cbroadcast0000000000001", skippedCount: { not: null } },
      data: { skippedCount: { increment: 1 } },
    });
    expect(mocks.log).toEqual(["begin", "tx.outbox.deleteMany", "tx.tally", "commit"]);
  });

  it("counts a changed address as skipped", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "new@example.test", user: null, pass: null });
    await deliverOutboxBatch();
    expect(mocks.broadcastTally).toHaveBeenCalledWith(expect.objectContaining({ data: { skippedCount: { increment: 1 } } }));
  });

  it("does not count a skip when the delete found nothing (another worker finished it)", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.rsvpFind.mockResolvedValue(null);
    mocks.deleteMany.mockResolvedValue({ count: 0 });
    await deliverOutboxBatch();
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
  });

  it("drops a message whose broadcast was removed without a transaction or count", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    mocks.broadcastFind.mockResolvedValue(null);
    await deliverOutboxBatch();
    expect(mocks.deleteMany).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
  });

  it("fails a malformed payload permanently without guessing a broadcast to count on", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ payload: { to: "not-an-email", broadcastId: "cbroadcast0000000000001", rsvpId: "r" } })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(finishCalls().at(-1)).toMatchObject({ data: { status: OutboxStatus.FAILED } });
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
  });

  it("never counts other kinds, and never opens a transaction for them", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ kind: "event-broadcast-test", payload: { to: "admin@example.test", eventId: "event_1", subject: "Hi", body: "<p>Hi</p>" } })]);
    mocks.eventFind.mockResolvedValue(broadcastEvent);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.broadcastTally).not.toHaveBeenCalled();
  });

  it("keeps broadcasts out of the requeue-once list, which does not reverse a failed count", () => {
    expect(BULK_OUTBOX_KINDS).toContain("event-broadcast");
    expect(OUTBOX_KINDS_ADDED_AFTER_1_0).not.toContain("event-broadcast");
  });
});

describe("campaign tags on a sent broadcast's links", () => {
  async function sentEmail() {
    mocks.findMany.mockResolvedValue([broadcastMessage()]);
    await deliverOutboxBatch();
    return mocks.send.mock.calls[0]![0] as { bodyHtml: string; bodyText: string; brand: { eventUrl: string } };
  }
  const tags = "utm_source=yuyu&amp;utm_medium=email&amp;utm_campaign=b-cbroadcast0000000000001";

  it("tags the event page and programme links with the broadcast's campaign", async () => {
    const email = await sentEmail();
    expect(email.bodyHtml).toContain(`href="https://events.example.test/org/mixer?${tags}"`);
    expect(email.bodyHtml).toContain(`href="https://events.example.test/org/mixer/schedule?${tags}"`);
    expect(email.brand.eventUrl).toBe("https://events.example.test/org/mixer?utm_source=yuyu&utm_medium=email&utm_campaign=b-cbroadcast0000000000001");
  });

  it("never tags the ticket, the token-bearing feedback link or an external link", async () => {
    const email = await sentEmail();
    expect(email.bodyHtml).toContain('href="https://events.example.test/ticket/ticket-secret"');
    expect(email.bodyHtml).toContain('href="https://events.example.test/org/mixer/feedback?t=ticket-secret"');
    expect(email.bodyHtml).toContain('href="https://elsewhere.example.test/page"');
    for (const html of [email.bodyHtml, email.bodyText]) {
      expect(html).not.toMatch(/ticket-secret[^"\s]*utm_/);
      expect(html).not.toMatch(/\/ticket\/[^"\s]*utm_/);
      expect(html).not.toMatch(/feedback[^"\s]*utm_/);
      expect(html).not.toMatch(/elsewhere[^"\s]*utm_/);
    }
  });

  it("never tags a pass page link", async () => {
    mocks.rsvpFind.mockResolvedValue({
      eventId: "event_1",
      status: RsvpStatus.CONFIRMED,
      checkedInAt: null,
      checkInToken: "ticket-secret",
      guestName: null,
      guestEmail: null,
      user: null,
      pass: { viewToken: "pass-view-token", booking: { contactName: "Priya", contactEmail: "priya@example.test" } },
    });
    const email = await sentEmail();
    expect(email.bodyHtml).toContain('href="https://events.example.test/pass/pass-view-token"');
    expect(email.bodyHtml).not.toMatch(/pass-view-token[^"]*utm_/);
  });

  it("tags the event-page fallback of the ticket button for someone without a ticket", async () => {
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.WAITLISTED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null, pass: null });
    const email = await sentEmail();
    expect(email.bodyHtml).not.toContain("ticket-secret");
    expect(email.bodyHtml.match(new RegExp(`href="https://events.example.test/org/mixer\\?${tags.replace(/[?&.]/g, "\\$&")}"`, "g"))).toHaveLength(2);
  });

  it("leaves test sends untagged", async () => {
    mocks.findMany.mockResolvedValue([broadcastMessage({ kind: "event-broadcast-test", payload: { to: "admin@example.test", eventId: "event_1", subject: "Hi", body: '<p><a href="{{eventUrl}}">Event</a></p>' } })]);
    mocks.eventFind.mockResolvedValue(broadcastEvent);
    await deliverOutboxBatch();
    const email = mocks.send.mock.calls[0]![0] as { bodyHtml: string; brand: { eventUrl: string } };
    expect(email.bodyHtml).not.toContain("utm_");
    expect(email.brand.eventUrl).not.toContain("utm_");
  });
});
