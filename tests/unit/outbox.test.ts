import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxStatus, RsvpStatus } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  rsvp: vi.fn(),
  approval: vi.fn(),
  eventInvite: vi.fn(),
  collaborator: vi.fn(),
  passwordReset: vi.fn(),
  verification: vi.fn(),
  rsvpFind: vi.fn(),
  rsvpFindFirst: vi.fn(),
  broadcast: vi.fn(),
  broadcastFind: vi.fn(),
  eventFind: vi.fn(),
  eventFindFirst: vi.fn(),
  queryRaw: vi.fn(),
  broadcastTally: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const prisma = { outboxMessage: {
    updateMany: mocks.updateMany,
    findMany: mocks.findMany,
    deleteMany: mocks.deleteMany,
  }, rSVP: { findUnique: mocks.rsvpFind, findFirst: mocks.rsvpFindFirst }, eventBroadcast: { findUnique: mocks.broadcastFind, updateMany: mocks.broadcastTally }, event: { findUnique: mocks.eventFind, findFirst: mocks.eventFindFirst }, $queryRaw: mocks.queryRaw,
  // A broadcast recipient's message is finished in a transaction with its delivery count.
  $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma) };
  return { prisma };
});
vi.mock("@/lib/email", () => ({
  sendRSVPConfirmation: mocks.rsvp,
  sendApprovalNotification: mocks.approval,
  sendEventInvitation: mocks.eventInvite,
  sendCollaboratorInvitation: mocks.collaborator,
  sendEventBroadcast: mocks.broadcast,
}));
// Non-essential kinds ask for the recipient's email preferences at delivery (docs/EMAIL_PREFERENCES.md).
vi.mock("@/lib/email/preferences", () => ({ deliveryPreference: async () => ({ optedOut: false, unsubscribe: null }) }));
vi.mock("@/lib/email/passwordReset", () => ({ sendPasswordResetEmail: mocks.passwordReset }));
vi.mock("@/lib/email/emailVerification", () => ({ sendEmailVerificationEmail: mocks.verification }));

import { deliverOutboxBatch, deliverOutboxBatchWithCount, shareOutboxBatch } from "@/lib/outbox";

// Expected links below use this base URL; pin it so a release environment's
// NEXT_PUBLIC_BASE_URL cannot change them.
beforeAll(() => {
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "http://localhost:3000");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

function message(overrides: Record<string, unknown>) {
  return {
    id: "msg_1",
    kind: "event-invite",
    payload: {},
    status: OutboxStatus.PENDING,
    attempts: 0,
    availableAt: new Date(),
    lockedAt: null,
    sentAt: null,
    lastError: null,
    createdAt: new Date("2030-01-01T00:00:00Z"),
    ...overrides,
  };
}

// Every test starts from fresh mocks: resetting (not only clearing) drops the
// implementations an earlier test installed, so results never depend on order.
beforeEach(() => {
  vi.resetAllMocks();
  mocks.queryRaw.mockResolvedValue([]);
  mocks.rsvpFindFirst.mockResolvedValue(null);
});

describe("outbox delivery", () => {
  beforeEach(() => {
    // stale-claim recovery, then per-message claim/finalization
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteMany.mockResolvedValue({ count: 1 });
    // Delivery checks the recipient is still the registration's address.
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED, guestEmail: "attendee@example.test" });
    mocks.queryRaw.mockResolvedValue([]);
  });

  it("deletes ticket-bearing rows immediately after delivery and reuses a stable Message-ID", async () => {
    mocks.findMany.mockResolvedValue([message({
      kind: "rsvp-confirmation",
      payload: { to: "attendee@example.test", eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-secret" },
    })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.rsvp).toHaveBeenCalledWith(expect.objectContaining({
      checkInToken: "ticket-secret",
      messageId: "<yuyu-msg_1@outbox.invalid>",
    }));
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) }) });
    expect(mocks.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: OutboxStatus.SENT }) }));
  });

  it("gives the confirmation invite the stable calendar UID of the event or series date", async () => {
    const event = { id: "evt_1", startDateTime: new Date("2030-01-01T10:00:00Z"), endDateTime: new Date("2030-01-01T11:00:00Z"), timezone: "UTC", location: "Hall", calendarSequence: 2 };
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED, guestEmail: "attendee@example.test", event });
    const confirmation = () => message({
      kind: "rsvp-confirmation",
      payload: { to: "attendee@example.test", eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-secret" },
    });
    mocks.findMany.mockResolvedValue([confirmation()]);
    await deliverOutboxBatch();
    expect(mocks.rsvp).toHaveBeenCalledWith(expect.objectContaining({
      calendarEvent: { startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: "UTC", location: "Hall", uid: "yuyu-event-evt_1", sequence: 2 },
    }));

    mocks.rsvp.mockClear();
    mocks.rsvpFind.mockResolvedValue({
      status: RsvpStatus.CONFIRMED,
      guestEmail: "attendee@example.test",
      event: null,
      eventInstance: { id: "inst_1", startDateTime: event.startDateTime, endDateTime: event.endDateTime, series: { timezone: "UTC" } },
    });
    mocks.findMany.mockResolvedValue([confirmation()]);
    await deliverOutboxBatch();
    expect(mocks.rsvp).toHaveBeenCalledWith(expect.objectContaining({
      calendarEvent: { startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: "UTC", uid: "yuyu-instance-inst_1" },
    }));
  });

  it("words the confirmation from the RSVP's current crew flag", async () => {
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED, isCrew: true, guestName: "Asha", guestEmail: null, crewMember: { email: "crew@example.test" } });
    mocks.findMany.mockResolvedValue([message({
      kind: "rsvp-confirmation",
      payload: { to: "crew@example.test", eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-secret" },
    })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.rsvp).toHaveBeenCalledWith(expect.objectContaining({ crew: true, recipientName: "Asha" }));

    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteMany.mockResolvedValue({ count: 1 });
    mocks.queryRaw.mockResolvedValue([]);
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED, isCrew: false, guestEmail: "crew@example.test" });
    await deliverOutboxBatch();
    expect(mocks.rsvp).toHaveBeenCalledWith(expect.objectContaining({ crew: false }));
  });

  it("deletes a terminal capability failure instead of retaining its payload", async () => {
    const error = Object.assign(new Error("recipient@example.test https://events.test/join/secret"), { code: "EMESSAGE" });
    mocks.collaborator.mockRejectedValue(error);
    mocks.findMany.mockResolvedValue([message({
      kind: "collaborator-invite",
      attempts: 7,
      payload: { to: "person@example.test", eventTitle: "Event", inviteUrl: "https://events.test/join/secret", expiresAt: "2035-01-01T00:00:00.000Z" },
    })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING }) });
  });

  it("drops a message to an anonymised placeholder address before it uses the send allowance", async () => {
    // Anonymising keeps the registration with a placeholder address (docs/PERSONAL_DATA.md).
    const placeholder = "removed+rsvp_1@anonymised.invalid";
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED, guestEmail: placeholder });
    mocks.findMany.mockResolvedValue([
      message({ kind: "rsvp-confirmation", payload: { to: placeholder, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-secret" } }),
      message({ id: "msg_2", kind: "group-booking", payload: { to: "Removed+booking_1@Anonymised.Invalid", bookingId: "booking_1", manageToken: "manage-secret", reason: "booked" } }),
    ]);
    const reserve = vi.fn().mockResolvedValue(true);

    await expect(deliverOutboxBatchWithCount(20, { reserve })).resolves.toMatchObject({ sent: 0, failed: 0, stopped: null });
    expect(reserve).not.toHaveBeenCalled();
    expect(mocks.rsvp).not.toHaveBeenCalled();
    expect(mocks.rsvpFind).not.toHaveBeenCalled();
    for (const id of ["msg_1", "msg_2"]) {
      expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id, status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) } });
    }
  });

  it("drops a stale RSVP confirmation instead of sending an out-of-date status", async () => {
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED });
    mocks.findMany.mockResolvedValue([message({
      kind: "rsvp-confirmation",
      payload: { to: "attendee@example.test", eventTitle: "Event", status: RsvpStatus.PENDING_APPROVAL, checkInToken: "ticket-secret" },
    })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.rsvp).not.toHaveBeenCalled();
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING }) });
  });

  it("stores only bounded failure metadata and releases the claim for a retry", async () => {
    mocks.eventInvite.mockRejectedValue(Object.assign(new Error("private@example.test token-secret"), { code: "ETIMEDOUT" }));
    mocks.eventFindFirst.mockResolvedValue({ id: "evt_1", slug: "event", organisationId: "org_1", organisation: { slug: "org" } });
    mocks.findMany.mockResolvedValue([message({
      payload: { to: "person@example.test", eventTitle: "Event", organisationName: "Org", orgSlug: "org", eventSlug: "event", expiresAt: "2035-01-01T00:00:00.000Z" },
    })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) }),
      data: expect.objectContaining({ status: OutboxStatus.PENDING, lockedAt: null, lastError: "Error (ETIMEDOUT)" }),
    });
    expect(JSON.stringify(mocks.updateMany.mock.calls)).not.toContain("private@example.test");
    expect(JSON.stringify(mocks.updateMany.mock.calls)).not.toContain("token-secret");
  });

  it("keeps authentication-email retries within the one-hour capability lifetime", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date("2030-01-01T00:00:00.000Z");
      vi.setSystemTime(now);
      mocks.verification.mockRejectedValue(Object.assign(new Error("temporary SMTP failure"), { code: "EMESSAGE" }));
      mocks.findMany.mockResolvedValue([message({
        kind: "email-verification",
        attempts: 4,
        payload: {
          to: "person@example.test",
          verificationUrl: "https://events.test/verify-email?token=secret",
          expiresAt: "2030-01-01T01:00:00.000Z",
        },
      })]);

      await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
      expect(mocks.updateMany).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) }),
        data: expect.objectContaining({
          status: OutboxStatus.PENDING,
          availableAt: new Date("2030-01-01T00:08:00.000Z"),
          lockedAt: null,
        }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an expired invite without attempting delivery", async () => {
    mocks.findMany.mockResolvedValue([message({
      kind: "collaborator-invite",
      payload: { to: "person@example.test", eventTitle: "Event", inviteUrl: "https://events.test/join/secret", expiresAt: "2020-01-01T00:00:00.000Z" },
    })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.collaborator).not.toHaveBeenCalled();
    expect(mocks.deleteMany).toHaveBeenCalled();
  });

  it("fails a message with no attempts left after the worker stopped while sending it, without sending it", async () => {
    // Eight claims; the last was returned to the queue by stale-claim recovery (each claim counted an attempt).
    mocks.eventFindFirst.mockResolvedValue({ id: "evt_1", slug: "event", organisationId: "org_1", organisation: { slug: "org" } });
    mocks.findMany.mockResolvedValue([message({
      attempts: 8,
      payload: { to: "person@example.test", eventTitle: "Event", organisationName: "Org", orgSlug: "org", eventSlug: "event", expiresAt: "2035-01-01T00:00:00.000Z" },
    })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.eventInvite).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) },
      data: { status: OutboxStatus.FAILED, lockedAt: null, lastError: "Worker stopped while sending; no attempts left" },
    });
  });

  it("deletes a ticket-bearing message instead when its attempts ran out the same way", async () => {
    mocks.findMany.mockResolvedValue([message({
      kind: "rsvp-confirmation",
      attempts: 9,
      payload: { to: "attendee@example.test", eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-secret" },
    })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.rsvp).not.toHaveBeenCalled();
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) } });
  });

  it("still sends a message on its last attempt after stale claims", async () => {
    mocks.eventFindFirst.mockResolvedValue({ id: "evt_1", slug: "event", organisationId: "org_1", organisation: { slug: "org" } });
    mocks.findMany.mockResolvedValue([message({
      attempts: 7,
      payload: { to: "person@example.test", eventTitle: "Event", organisationName: "Org", orgSlug: "org", eventSlug: "event", expiresAt: "2035-01-01T00:00:00.000Z" },
    })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.eventInvite).toHaveBeenCalledTimes(1);
  });

  it("quarantines a poison non-capability payload without retrying it eight times", async () => {
    mocks.findMany.mockResolvedValue([message({ kind: "event-invite", payload: { unexpected: "shape" } })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.eventInvite).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING }),
      data: expect.objectContaining({ status: OutboxStatus.FAILED, lockedAt: null, lastError: "PermanentOutboxError" }),
    });
  });
});

describe("event broadcast delivery", () => {
  const broadcastEvent = {
    title: "Mixer",
    slug: "mixer",
    startDateTime: new Date("2030-03-07T12:30:00.000Z"),
    timezone: "Asia/Kolkata",
    location: "Hall A",
    isOnline: false,
    organisation: { name: "Org", slug: "org" },
  };

  beforeEach(() => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteMany.mockResolvedValue({ count: 1 });
    mocks.broadcastFind.mockResolvedValue({
      subject: "Update for {{name}}",
      body: "Hi {{name}}, {{event}} starts {{eventDate}} at {{location}}. Ticket: {{ticketLink}}",
      statuses: [RsvpStatus.CONFIRMED],
      attendance: "ANY",
      eventId: "event_1",
      event: broadcastEvent,
    });
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null });
  });

  it("renders the template per recipient at send time and keeps a sent row without capabilities", async () => {
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: "priya@example.test", broadcastId: "broadcast_1", rsvpId: "rsvp_1" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    const sent = mocks.broadcast.mock.calls[0]?.[0];
    expect(sent.to).toBe("priya@example.test");
    expect(sent.subject).toBe("Update for Priya");
    expect(sent.bodyText).toContain("Hi Priya, Mixer starts");
    expect(sent.bodyText).toContain("at Hall A. Ticket: ");
    expect(sent.bodyText).toContain("/ticket/ticket-secret");
    expect(sent.bodyHtml).toContain("Hi Priya, Mixer starts");
    expect(sent.messageId).toBe("<yuyu-msg_1@outbox.invalid>");
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: OutboxStatus.SENT }) }));
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("greets the booking contact and links the pass page for a pass registration", async () => {
    mocks.rsvpFind.mockResolvedValue({
      eventId: "event_1",
      status: RsvpStatus.CONFIRMED,
      checkedInAt: null,
      checkInToken: "ticket-secret",
      guestName: "Young Person",
      guestEmail: null,
      user: null,
      pass: { viewToken: "pass-view-token", booking: { contactName: "Priya", contactEmail: "Priya@Example.test" } },
    });
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: "priya@example.test", broadcastId: "broadcast_1", rsvpId: "rsvp_1" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    const sent = mocks.broadcast.mock.calls[0]?.[0];
    expect(sent.subject).toBe("Update for Priya");
    expect(sent.bodyText).toContain("Hi Priya, Mixer starts");
    expect(sent.bodyText).toContain("/pass/pass-view-token");
    expect(sent.bodyText).not.toContain("ticket-secret");
    expect(sent.bodyText).not.toContain("Young Person");
  });

  it("does not expose a ticket link to registrations that are not confirmed", async () => {
    mocks.broadcastFind.mockResolvedValue({
      subject: "Waitlist update",
      body: "Details: {{ticketLink}}",
      statuses: [RsvpStatus.WAITLISTED],
      attendance: "ANY",
      eventId: "event_1",
      event: broadcastEvent,
    });
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.WAITLISTED, checkedInAt: null, checkInToken: "ticket-secret", guestName: null, guestEmail: null, user: { name: "Asha", email: "asha@example.test" } });
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: "asha@example.test", broadcastId: "broadcast_1", rsvpId: "rsvp_1" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    const sent = mocks.broadcast.mock.calls[0]?.[0];
    expect(sent.bodyText).not.toContain("ticket-secret");
    expect(sent.bodyText).toContain("/org/mixer");
  });

  it("drops a recipient whose registration left the audience after queuing", async () => {
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.REJECTED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null });
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: "priya@example.test", broadcastId: "broadcast_1", rsvpId: "rsvp_1" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING }) });
  });

  it("counts a recipient anonymised after queuing as skipped and sends nothing", async () => {
    const placeholder = "removed+rsvp_1@anonymised.invalid";
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Deleted person", guestEmail: placeholder, user: null });
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: placeholder, broadcastId: "broadcast_1", rsvpId: "rsvp_1" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "msg_1", status: OutboxStatus.PROCESSING }) });
    expect(mocks.broadcastTally).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "broadcast_1" }) }));
  });

  it("drops a recipient whose registration belongs to a different event than the broadcast", async () => {
    mocks.rsvpFind.mockResolvedValue({ eventId: "event_other", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null });
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: "priya@example.test", broadcastId: "broadcast_1", rsvpId: "rsvp_1" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("marks a malformed broadcast payload as a permanent failure", async () => {
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast", payload: { to: "not-an-email", broadcastId: "b", rsvpId: "r" } })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 1 });
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: OutboxStatus.FAILED }) }));
  });

  it("renders test sends with sample values and a visible test prefix", async () => {
    mocks.eventFind.mockResolvedValue(broadcastEvent);
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast-test", payload: { to: "admin@example.test", eventId: "event_1", subject: "Hello {{name}}", body: "{{event}} / {{ticketLink}}", recipientName: "Admin" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    const sent = mocks.broadcast.mock.calls[0]?.[0];
    expect(sent.subject).toBe("[Test] Hello Admin");
    expect(sent.bodyText).toBe("Mixer / http://localhost:3000/org/mixer");
  });

  it("links a test send's ticket button to the organiser's own ticket when they are confirmed", async () => {
    mocks.eventFind.mockResolvedValue(broadcastEvent);
    mocks.rsvpFindFirst.mockResolvedValue({ checkInToken: "own-ticket-token" });
    mocks.findMany.mockResolvedValue([message({ kind: "event-broadcast-test", payload: { to: "admin@example.test", eventId: "event_1", subject: "Hi", body: "{{ticketLink}}" } })]);

    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.broadcast.mock.calls.at(-1)?.[0].bodyText).toBe("http://localhost:3000/ticket/own-ticket-token");
    expect(mocks.rsvpFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ eventId: "event_1", status: RsvpStatus.CONFIRMED }),
    }));
  });

  it("claims account emails first, then the rest in the order of the per-owner ranking", async () => {
    const reset = message({ id: "reset_1", kind: "password-reset", createdAt: new Date("2030-01-02T00:00:00Z") });
    const rest = ["ticket_0", "bulk_0", "ticket_1"].map((id) => message({ id, kind: id.startsWith("bulk") ? "attendance-check" : "rsvp-confirmation" }));
    mocks.findMany.mockImplementation(async ({ where, take }: { where: { kind?: { in?: string[] }; id?: { in: string[] } }; take?: number }) =>
      where.id ? [...rest].reverse().filter((row) => where.id!.in.includes(row.id)) : [reset].slice(0, take),
    );
    mocks.queryRaw.mockResolvedValue(rest.map(({ id }) => ({ id })));
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await deliverOutboxBatch(4);
    const account = mocks.findMany.mock.calls[0]![0];
    expect(account.where.kind.in).toEqual(expect.arrayContaining(["password-reset", "email-verification", "collaborator-invite"]));
    expect(account.where.kind.in).not.toContain("rsvp-confirmation");
    // One ranking query for the other mail: turns per owner, the owner's organisations inside a turn, tiers within one.
    expect(mocks.queryRaw).toHaveBeenCalledOnce();
    const [strings, ...values] = mocks.queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    expect(strings.join("?")).toContain('PARTITION BY m."organisationId"');
    expect(strings.join("?")).toContain('PARTITION BY "sharer"');
    expect(strings.join("?")).toContain('"lastServedAt" ASC NULLS FIRST');
    // A whole batch is ranked, so the query knows whether other mail is waiting.
    expect(values.at(-1)).toBe(4);
    const claimed = mocks.updateMany.mock.calls.slice(2).map(([args]) => args.where.id);
    expect(claimed).toEqual(["reset_1", "ticket_0", "bulk_0", "ticket_1"]);
  });

  it("shares the batch with other mail when account email alone would fill it", async () => {
    const account = [message({ id: "a", kind: "password-reset" }), message({ id: "b", kind: "email-verification" })];
    const rest = [message({ id: "t1", kind: "rsvp-confirmation" }), message({ id: "t2", kind: "rsvp-confirmation" })];
    mocks.findMany.mockImplementation(async ({ where }: { where: { id?: { in: string[] } } }) => (where.id ? rest : account));
    mocks.queryRaw.mockResolvedValue(rest.map(({ id }) => ({ id })));
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await deliverOutboxBatch(2);
    expect(mocks.updateMany.mock.calls.slice(2).map(([args]) => args.where.id)).toEqual(["a", "t1"]);
  });

  it("alternates the two classes and lets one use what the other leaves", () => {
    const account = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const tenant = ["t1", "t2", "t3", "t4", "t5", "t6"];
    expect(shareOutboxBatch(account, tenant, 6, true)).toEqual(["a1", "t1", "a2", "t2", "a3", "t3"]);
    expect(shareOutboxBatch(account, tenant, 5, false)).toEqual(["t1", "a1", "t2", "a2", "t3"]);
    expect(shareOutboxBatch(account, ["t1"], 6, true)).toEqual(["a1", "t1", "a2", "a3", "a4", "a5"]);
    expect(shareOutboxBatch(["a1"], tenant, 6, false)).toEqual(["t1", "a1", "t2", "t3", "t4", "t5"]);
    expect(shareOutboxBatch(account, [], 4, false)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(shareOutboxBatch([], [], 4, true)).toEqual([]);
  });

  it("returns new-kind emails an older release failed as unknown to the queue, once", async () => {
    mocks.findMany.mockResolvedValue([]);
    await deliverOutboxBatch();
    const requeue = mocks.updateMany.mock.calls.map(([args]) => args).find((args) => args.where.status === OutboxStatus.FAILED);
    expect(requeue?.where).toMatchObject({ attempts: 1, lastError: "PermanentOutboxError" });
    expect(requeue?.where.kind.in).toEqual(expect.arrayContaining(["team-created", "team-member-added", "submission-received", "submission-link", "results-published", "attendance-check"]));
    expect(requeue?.where.kind.in).not.toContain("rsvp-confirmation");
    expect(requeue?.data).toMatchObject({ status: OutboxStatus.PENDING, lockedAt: null });
    expect(requeue?.data.lastError).not.toBe("PermanentOutboxError");
  });
});
