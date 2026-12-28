import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventStatus, OutboxStatus, RsvpStatus } from "@prisma/client";

/*
 * Email preferences are enforced by the outbox worker at delivery
 * (docs/EMAIL_PREFERENCES.md): a non-essential message to a recipient who
 * opted out is dropped (a broadcast recipient counts as skipped), others are
 * sent with their unsubscribe links, and essential mail never asks. The
 * PostgreSQL behaviour is covered in tests/integration/email-preferences.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  rsvpFind: vi.fn(),
  broadcastFind: vi.fn(),
  broadcastTally: vi.fn(),
  eventFind: vi.fn(),
  eventFindFirst: vi.fn(),
  attendanceFind: vi.fn(),
  queryRaw: vi.fn(),
  preference: vi.fn(),
  sendBroadcast: vi.fn(),
  sendAttendance: vi.fn(),
  sendResults: vi.fn(),
  sendInvite: vi.fn(),
  sendRsvp: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const prisma = {
    outboxMessage: { updateMany: mocks.updateMany, findMany: mocks.findMany, deleteMany: mocks.deleteMany },
    rSVP: { findUnique: mocks.rsvpFind, findFirst: vi.fn() },
    eventBroadcast: { findUnique: mocks.broadcastFind, updateMany: mocks.broadcastTally },
    event: { findUnique: mocks.eventFind, findFirst: mocks.eventFindFirst },
    attendanceCheck: { findUnique: mocks.attendanceFind },
    $queryRaw: mocks.queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});
vi.mock("@/lib/email", () => ({
  sendEventBroadcast: mocks.sendBroadcast,
  sendAttendanceCheckEmail: mocks.sendAttendance,
  sendResultsPublishedEmail: mocks.sendResults,
  sendEventInvitation: mocks.sendInvite,
  sendRSVPConfirmation: mocks.sendRsvp,
}));
vi.mock("@/lib/email/preferences", () => ({ deliveryPreference: mocks.preference }));
vi.mock("@/lib/deliveryTurn", () => ({ markOrganisationsServed: vi.fn(), markEmailClassServed: vi.fn(), accountMailGoesFirst: vi.fn(async () => true) }));
vi.mock("@/lib/instanceBrandingSettings", () => ({ getInstanceBranding: vi.fn() }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: vi.fn() }));

import { deliverOutboxBatch } from "@/lib/outbox";

const LINKS = { preferencesUrl: "https://events.example.test/email/preferences/u1.x", oneClickUrl: "https://events.example.test/api/email/unsubscribe?token=u1.x", headers: { "List-Unsubscribe": "<https://events.example.test/api/email/unsubscribe?token=u1.x>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } };
const ATTEND_TOKEN = "A".repeat(43);

function message(kind: string, payload: Record<string, unknown>) {
  return { id: "msg_1", kind, payload, status: OutboxStatus.PENDING, attempts: 0, availableAt: new Date(), lockedAt: null, sentAt: null, lastError: null, createdAt: new Date("2030-01-01T00:00:00Z"), organisationId: "org_1" };
}

const broadcastEvent = { title: "Mixer", slug: "mixer", startDateTime: new Date("2030-03-07T12:30:00Z"), timezone: "UTC", location: "Hall A", isOnline: false, coverImageUrl: null, page: null, organisationId: "org_1", organisation: { name: "Org", slug: "org", logoUrl: null } };

/** The message was dropped: removed under this worker's claim, not marked failed or sent. */
function expectDropped() {
  expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "msg_1", status: OutboxStatus.PROCESSING, lockedAt: expect.any(Date) } });
  const finishes = mocks.updateMany.mock.calls.map(([args]) => args).filter((args) => args.where?.lockedAt instanceof Date);
  expect(finishes).toEqual([]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.queryRaw.mockResolvedValue([]);
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.deleteMany.mockResolvedValue({ count: 1 });
  mocks.broadcastTally.mockResolvedValue({ count: 1 });
  mocks.preference.mockResolvedValue({ optedOut: false, unsubscribe: LINKS });
  mocks.broadcastFind.mockResolvedValue({ subject: "Update", body: "<p>Hi</p>", design: "classic", statuses: [RsvpStatus.CONFIRMED], attendance: "ANY", essentialNotice: false, eventId: "evt_1", event: broadcastEvent });
  mocks.rsvpFind.mockResolvedValue({ eventId: "evt_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, checkInToken: "ticket-secret", guestName: "Priya", guestEmail: "priya@example.test", user: null, pass: null, crewMember: null });
});

describe("email preferences at delivery", () => {
  it("skips a broadcast recipient who opted out, counting them on the broadcast", async () => {
    mocks.findMany.mockResolvedValue([message("event-broadcast", { to: "priya@example.test", broadcastId: "bc_1", rsvpId: "rsvp_1" })]);
    mocks.preference.mockResolvedValue({ optedOut: true, unsubscribe: null });
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.preference).toHaveBeenCalledWith({ kind: "event-broadcast", to: "priya@example.test", organisationId: "org_1", eventId: "evt_1" });
    expect(mocks.sendBroadcast).not.toHaveBeenCalled();
    expectDropped();
    expect(mocks.broadcastTally).toHaveBeenCalledWith({ where: { id: "bc_1", skippedCount: { not: null } }, data: { skippedCount: { increment: 1 } } });
  });

  it("sends a broadcast with the recipient's unsubscribe links", async () => {
    mocks.findMany.mockResolvedValue([message("event-broadcast", { to: "priya@example.test", broadcastId: "bc_1", rsvpId: "rsvp_1" })]);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.sendBroadcast).toHaveBeenCalledWith(expect.objectContaining({ to: "priya@example.test", unsubscribe: LINKS }));
    expect(mocks.broadcastTally).toHaveBeenCalledWith(expect.objectContaining({ data: { deliveredCount: { increment: 1 } } }));
  });

  it("drops an attendance question to a guest who opted out, without counting a failure", async () => {
    mocks.findMany.mockResolvedValue([message("attendance-check", { to: "priya@example.test", rsvpId: "rsvp_1", token: ATTEND_TOKEN })]);
    mocks.attendanceFind.mockResolvedValue({
      tokenHash: (await import("@/lib/attendanceToken")).hashAttendanceToken(ATTEND_TOKEN),
      response: null,
      rsvp: { status: RsvpStatus.CONFIRMED, eventId: "evt_1", guestName: "Priya", user: null },
      event: { title: "Mixer", status: EventStatus.PUBLISHED, startDateTime: new Date(Date.now() + 86_400_000), timezone: "UTC", location: "Hall A", isOnline: false, attendanceCheckReleaseOnDecline: false, organisationId: "org_1", organisation: { name: "Org" } },
    });
    mocks.preference.mockResolvedValue({ optedOut: true, unsubscribe: null });
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.preference).toHaveBeenCalledWith({ kind: "attendance-check", to: "priya@example.test", organisationId: "org_1", eventId: "evt_1" });
    expect(mocks.sendAttendance).not.toHaveBeenCalled();
    expectDropped();
  });

  it("drops a results announcement to an entrant who opted out, and links the others", async () => {
    mocks.findMany.mockResolvedValue([message("results-published", { to: "priya@example.test", eventId: "evt_1" })]);
    mocks.eventFind.mockResolvedValue({ title: "Hack", slug: "hack", resultsPublishedAt: new Date(), organisationId: "org_1", organisation: { slug: "org" } });
    mocks.preference.mockResolvedValueOnce({ optedOut: true, unsubscribe: null });
    await deliverOutboxBatch();
    expect(mocks.sendResults).not.toHaveBeenCalled();
    expectDropped();

    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.preference.mockResolvedValue({ optedOut: false, unsubscribe: LINKS });
    await deliverOutboxBatch();
    expect(mocks.sendResults).toHaveBeenCalledWith(expect.objectContaining({ unsubscribe: LINKS }));
  });

  it("checks an invitation against its event by id, and links the event's current address", async () => {
    mocks.findMany.mockResolvedValue([message("event-invite", { to: "priya@example.test", eventTitle: "Mixer", organisationName: "Org", orgSlug: "org", eventSlug: "old-slug", eventId: "evt_1" })]);
    mocks.eventFindFirst.mockResolvedValue({ id: "evt_1", slug: "mixer", organisationId: "org_1", organisation: { slug: "org" } });
    await deliverOutboxBatch();
    expect(mocks.eventFindFirst).toHaveBeenCalledWith({ where: { id: "evt_1", organisationId: "org_1" }, select: expect.any(Object) });
    expect(mocks.preference).toHaveBeenCalledWith({ kind: "event-invite", to: "priya@example.test", organisationId: "org_1", eventId: "evt_1" });
    expect(mocks.sendInvite).toHaveBeenCalledWith(expect.objectContaining({ eventSlug: "mixer", orgSlug: "org", unsubscribe: LINKS }));
  });

  it("drops an invitation to a guest who opted out of its event", async () => {
    mocks.findMany.mockResolvedValue([message("event-invite", { to: "priya@example.test", eventTitle: "Mixer", organisationName: "Org", orgSlug: "org", eventSlug: "mixer", eventId: "evt_1" })]);
    mocks.eventFindFirst.mockResolvedValue({ id: "evt_1", slug: "mixer", organisationId: "org_1", organisation: { slug: "org" } });
    mocks.preference.mockResolvedValue({ optedOut: true, unsubscribe: null });
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.sendInvite).not.toHaveBeenCalled();
    expectDropped();
  });

  it("finds an older invitation (no event id) by its slugs within the organisation", async () => {
    mocks.findMany.mockResolvedValue([message("event-invite", { to: "priya@example.test", eventTitle: "Mixer", organisationName: "Org", orgSlug: "org", eventSlug: "mixer" })]);
    mocks.eventFindFirst.mockResolvedValue({ id: "evt_1", slug: "mixer", organisationId: "org_1", organisation: { slug: "org" } });
    await deliverOutboxBatch();
    expect(mocks.eventFindFirst).toHaveBeenCalledWith({ where: { slug: "mixer", organisation: { slug: "org" } }, select: expect.any(Object) });
    expect(mocks.preference).toHaveBeenCalledWith({ kind: "event-invite", to: "priya@example.test", organisationId: "org_1", eventId: "evt_1" });
  });

  it("drops an invitation whose event cannot be found instead of minting an organisation-wide unsubscribe", async () => {
    mocks.findMany.mockResolvedValue([message("event-invite", { to: "priya@example.test", eventTitle: "Mixer", organisationName: "Org", orgSlug: "org", eventSlug: "renamed" })]);
    mocks.eventFindFirst.mockResolvedValue(null);
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(mocks.preference).not.toHaveBeenCalled();
    expect(mocks.sendInvite).not.toHaveBeenCalled();
    expectDropped();
  });

  it("sends an essential notice to a recipient who opted out, without unsubscribe links", async () => {
    mocks.findMany.mockResolvedValue([message("event-broadcast", { to: "priya@example.test", broadcastId: "bc_1", rsvpId: "rsvp_1" })]);
    mocks.broadcastFind.mockResolvedValue({ subject: "Cancelled", body: "<p>Sorry</p>", design: "classic", statuses: [RsvpStatus.CONFIRMED], attendance: "ANY", essentialNotice: true, eventId: "evt_1", event: broadcastEvent });
    mocks.preference.mockResolvedValue({ optedOut: true, unsubscribe: null });
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.preference).not.toHaveBeenCalled();
    expect(mocks.sendBroadcast).toHaveBeenCalledWith(expect.objectContaining({ to: "priya@example.test", unsubscribe: null }));
    expect(mocks.broadcastTally).toHaveBeenCalledWith(expect.objectContaining({ data: { deliveredCount: { increment: 1 } } }));
  });

  it("never asks about essential mail", async () => {
    mocks.findMany.mockResolvedValue([message("rsvp-confirmation", { to: "priya@example.test", eventTitle: "Mixer", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-secret" })]);
    mocks.rsvpFind.mockResolvedValue({ status: RsvpStatus.CONFIRMED, isCrew: false, guestName: "Priya", id: "rsvp_1", attendeeKey: "guest:priya@example.test", guardianName: null, guardianRsvpId: null, guestEmail: "priya@example.test", crewMember: null, pass: null, user: null, event: null, eventInstance: null });
    await expect(deliverOutboxBatch()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(mocks.preference).not.toHaveBeenCalled();
    expect(mocks.sendRsvp).toHaveBeenCalledWith(expect.not.objectContaining({ unsubscribe: expect.anything() }));
  });
});
