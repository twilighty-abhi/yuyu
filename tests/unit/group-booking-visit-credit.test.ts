import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * A new event-group booking is credited to how the tab's visit to the group
 * page began (docs/EVENT_GROUPS.md, "Page visits"): the optional `visit` is
 * taken off before the strict booking schema, a malformed one is ignored,
 * and only a booking that was actually created is credited, once, after the
 * answer (never "you already have a booking" or a refused booking).
 */

const mocks = vi.hoisted(() => ({
  book: vi.fn(),
  record: vi.fn(),
  after: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "test" }) }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/permissions", () => ({ canManageEvents: () => false, getMembership: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({
  isRegistrationRateLimited: async () => false,
  isGroupBookingRateLimited: async () => false,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("@/lib/pageAnalytics/record", () => ({ recordGroupRegistrationSource: mocks.record }));
vi.mock("@/lib/core/groupPasses", () => ({
  MAX_EVENTS_PER_PERSON: 20,
  MAX_REGISTRATIONS_PER_BOOKING: 40,
  registrationsInBooking: (people: Array<{ eventIds: string[] }>) => people.reduce((sum, person) => sum + new Set(person.eventIds).size, 0),
  bookGroupPasses: mocks.book,
  addEventsWithManageToken: vi.fn(),
  cancelEventWithManageToken: vi.fn(),
  cancelManyWithManageToken: vi.fn(),
  requestLostPass: vi.fn(),
}));

import { bookGroupPassesAction } from "@/app/actions/group-passes";

const created = { ok: true, data: { kind: "created", viewToken: "v", passes: [{}, {}], waitlisted: [] } };
const request = (extra: Record<string, unknown> = {}) => ({ orgSlug: "org", groupSlug: "fest", contactName: "Asha", contactEmail: "a@example.test", people: [{ name: "Asha", eventIds: ["e1", "e2"] }, { name: "Ravi", eventIds: ["e1"] }], ...extra });

async function runAfterTasks() {
  for (const [task] of mocks.after.mock.calls) await (task as () => unknown)();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.book.mockResolvedValue(created);
});

describe("crediting a group booking to its visit", () => {
  it("strips the visit before booking and credits a created booking once, however many people and events", async () => {
    const result = await bookGroupPassesAction(request({ visit: { s: "Poster", m: "print", c: "" } }));
    expect(result).toEqual(created);
    expect(mocks.book.mock.calls[0]![0]).not.toHaveProperty("visit");
    expect(mocks.book.mock.calls[0]![0]).toMatchObject({ orgSlug: "org", groupSlug: "fest" });
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await runAfterTasks();
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(mocks.record).toHaveBeenCalledWith({ orgSlug: "org", groupSlug: "fest" }, { s: "Poster", m: "print", c: "" }, expect.any(Headers));
  });

  it("credits nothing without a visit, with a malformed one, for an existing booking or a refused one", async () => {
    await bookGroupPassesAction(request());
    expect(mocks.book.mock.calls[0]![0]).not.toHaveProperty("visit");

    const malformed = await bookGroupPassesAction(request({ visit: { s: 42, extra: true } }));
    expect(malformed).toEqual(created);
    expect(mocks.book.mock.calls[1]![0]).not.toHaveProperty("visit");

    mocks.book.mockResolvedValueOnce({ ok: true, data: { kind: "existing", linkSent: true } });
    await bookGroupPassesAction(request({ visit: { s: "poster" } }));

    mocks.book.mockResolvedValueOnce({ ok: false, error: "Full." });
    expect(await bookGroupPassesAction(request({ visit: { s: "poster" } }))).toEqual({ ok: false, error: "Full." });

    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("still refuses a request that is not an object", async () => {
    expect(await bookGroupPassesAction(null)).toEqual({ ok: false, error: "Invalid registration." });
    expect(await bookGroupPassesAction(["visit"])).toEqual({ ok: false, error: "Invalid registration." });
    expect(mocks.book).not.toHaveBeenCalled();
  });
});
