import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Event-group registrations are limited per client address by the
 * registrations they create (`groupBookingPlacesIp`), for public bookings and
 * for events added from a manage link alike (docs/SECURITY.md).
 */

const mocks = vi.hoisted(() => ({
  registrationLimited: vi.fn(),
  bookingLimited: vi.fn(),
  book: vi.fn(),
  addEvents: vi.fn(),
  record: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/permissions", () => ({ canManageEvents: () => false, getMembership: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({
  isRegistrationRateLimited: mocks.registrationLimited,
  isGroupBookingRateLimited: mocks.bookingLimited,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), recordGuestConfirmation: mocks.record }));
vi.mock("@/lib/core/groupPasses", () => ({
  MAX_EVENTS_PER_PERSON: 20,
  MAX_REGISTRATIONS_PER_BOOKING: 40,
  registrationsInBooking: (people: Array<{ eventIds: string[] }>) => people.reduce((sum, person) => sum + new Set(person.eventIds).size, 0),
  bookGroupPasses: mocks.book,
  addEventsWithManageToken: mocks.addEvents,
  cancelEventWithManageToken: vi.fn(),
  cancelManyWithManageToken: vi.fn(),
  requestLostPass: vi.fn(),
}));

import { bookGroupPassesAction, manageAddEventsAction } from "@/app/actions/group-passes";

const ids = (count: number) => Array.from({ length: count }, (_, index) => `event_${index}`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.registrationLimited.mockResolvedValue(false);
  mocks.bookingLimited.mockResolvedValue(false);
  mocks.book.mockResolvedValue({ ok: true, data: { kind: "existing", linkSent: false } });
  mocks.addEvents.mockResolvedValue({ ok: true, data: { waitlisted: [] } });
});

describe("group-pass registration limits per address", () => {
  it("counts the contact's mailbox for a new booking only, not for a repeat, a refusal or a manage link", async () => {
    const booking = { orgSlug: "org", groupSlug: "fest", contactEmail: "Parent+Fest@example.test", people: [{ eventIds: ids(2) }] };
    mocks.book.mockResolvedValue({ ok: true, data: { kind: "created", viewToken: "view", passes: [], waitlisted: [] } });
    await bookGroupPassesAction(booking);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(booking.contactEmail);
    mocks.record.mockClear();
    // An address that already has a booking: its manage link draws on its own limits.
    mocks.book.mockResolvedValue({ ok: true, data: { kind: "existing", linkSent: true } });
    await bookGroupPassesAction(booking);
    mocks.book.mockResolvedValue({ ok: false, error: "This event is full." });
    await bookGroupPassesAction(booking);
    mocks.registrationLimited.mockResolvedValue("Too many registration attempts. Please try again shortly.");
    await bookGroupPassesAction(booking);
    mocks.registrationLimited.mockResolvedValue(false);
    await manageAddEventsAction({ token: "manage-token", passId: "pass_1", eventIds: ids(2) });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("charges a booking by the registrations it asks for, at most 40", async () => {
    await bookGroupPassesAction({ orgSlug: "org", groupSlug: "fest", contactEmail: "a@example.test", people: [{ eventIds: ids(3) }, { eventIds: [...ids(2), "event_0"] }] });
    expect(mocks.bookingLimited).toHaveBeenLastCalledWith(5);
    await bookGroupPassesAction({ orgSlug: "org", groupSlug: "fest", contactEmail: "a@example.test", people: [{ eventIds: ids(30) }, { eventIds: ids(30) }] });
    expect(mocks.bookingLimited).toHaveBeenLastCalledWith(40);
  });

  it("charges events added from a manage link, at most 20, and refuses once the budget is spent", async () => {
    await manageAddEventsAction({ token: "manage-token", passId: "pass_1", eventIds: [...ids(4), "event_0"] });
    expect(mocks.bookingLimited).toHaveBeenLastCalledWith(4);
    expect(mocks.addEvents).toHaveBeenCalledTimes(1);
    await manageAddEventsAction({ token: "manage-token", passId: "pass_1", eventIds: ids(50) });
    expect(mocks.bookingLimited).toHaveBeenLastCalledWith(20);

    mocks.bookingLimited.mockResolvedValue(true);
    expect(await manageAddEventsAction({ token: "manage-token", passId: "pass_1", eventIds: ids(2) })).toEqual({ ok: false, error: "Too many attempts. Please try again in a minute." });
    expect(mocks.addEvents).toHaveBeenCalledTimes(2);
  });
});
