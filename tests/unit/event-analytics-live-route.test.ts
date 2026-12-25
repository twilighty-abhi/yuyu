import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  membership: vi.fn(),
  eventFind: vi.fn(),
  grantFind: vi.fn(),
  rateLimited: vi.fn(),
  live: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/permissions", async () => {
  const catalogue = await import("@/lib/permissionCatalogue");
  return { getMembership: mocks.membership, hasOrgPermission: catalogue.hasOrgPermission, orgPermissionsFor: catalogue.orgPermissionsFor, orgPermissionsCoverGrant: catalogue.orgPermissionsCoverGrant };
});
vi.mock("@/lib/actionRateLimit", () => ({ isUserRateLimited: mocks.rateLimited }));
vi.mock("@/lib/db", () => ({ prisma: { event: { findUnique: mocks.eventFind }, eventCollaborator: { findFirst: mocks.grantFind } } }));
vi.mock("@/lib/eventDashboard/doorOps", () => ({ loadLiveDoor: mocks.live }));

import { GET } from "@/app/api/events/[eventId]/analytics/live/route";

const request = (eventId = "event_1") => GET(new Request(`https://events.example.test/api/events/${eventId}/analytics/live`), { params: Promise.resolve({ eventId }) });

const event = { id: "event_1", organisationId: "org_1", dailyCheckIn: false, startDateTime: new Date(), endDateTime: new Date(), timezone: "UTC", checkInDayStartMinute: 240 };
const live = { asOf: "2027-03-06T18:00:00.000Z", going: 10, checkedIn: 4, day: null, arrivalsLast15Minutes: 2, arrivalsLastHour: 4, lists: [{ id: "list_1", collected: 1, eligible: 4 }] };

async function expectEmpty404(response: Response) {
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.text()).toBe("");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
  mocks.rateLimited.mockResolvedValue(false);
  mocks.eventFind.mockResolvedValue(event);
  mocks.membership.mockResolvedValue(null);
  mocks.grantFind.mockResolvedValue(null);
  mocks.live.mockResolvedValue(live);
});

describe("GET /api/events/:eventId/analytics/live", () => {
  it("answers a signed-out request with the empty 404 and no lookup", async () => {
    mocks.auth.mockResolvedValue(null);
    await expectEmpty404(await request());
    expect(mocks.eventFind).not.toHaveBeenCalled();
    expect(mocks.rateLimited).not.toHaveBeenCalled();
  });

  it("refuses a malformed event id before any lookup", async () => {
    await expectEmpty404(await request("../x"));
    await expectEmpty404(await request("a".repeat(129)));
    expect(mocks.eventFind).not.toHaveBeenCalled();
  });

  it("limits per user before touching the database", async () => {
    mocks.rateLimited.mockResolvedValue(true);
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.rateLimited).toHaveBeenCalledWith("analyticsLive", "user_1");
    expect(mocks.eventFind).not.toHaveBeenCalled();
  });

  it("gives an unknown event and another organisation's event the same empty 404", async () => {
    mocks.eventFind.mockResolvedValueOnce(null);
    await expectEmpty404(await request());
    // Signed in, but neither a member of the event's organisation nor a collaborator.
    await expectEmpty404(await request());
    expect(mocks.membership).toHaveBeenCalledWith("user_1", "org_1");
    expect(mocks.live).not.toHaveBeenCalled();
  });

  it("refuses members and collaborators without the Analytics capability", async () => {
    mocks.membership.mockResolvedValue({ role: "MEMBER" });
    await expectEmpty404(await request());
    mocks.grantFind.mockResolvedValue({ permissions: ["CHECK_IN"] });
    await expectEmpty404(await request());
    mocks.membership.mockResolvedValue(null);
    mocks.grantFind.mockResolvedValue({ permissions: ["CHECK_IN", "EDIT_DETAILS", "JUDGE"] });
    await expectEmpty404(await request());
    expect(mocks.grantFind).toHaveBeenCalledWith({ where: { eventId: "event_1", userId: "user_1" }, select: { permissions: true } });
    expect(mocks.live).not.toHaveBeenCalled();
  });

  it("answers a MANAGE_REGISTRATIONS collaborator with counts only", async () => {
    mocks.grantFind.mockResolvedValue({ permissions: ["MANAGE_REGISTRATIONS"] });
    mocks.live.mockResolvedValue({ ...live, guestEmail: "leak@example.test" });
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toEqual(live);
    expect(Object.keys(body).sort()).toEqual(["arrivalsLast15Minutes", "arrivalsLastHour", "asOf", "checkedIn", "day", "going", "lists"]);
    expect(mocks.live).toHaveBeenCalledWith(event, expect.any(Date));
  });

  it("answers an owner or admin without looking up a grant", async () => {
    mocks.membership.mockResolvedValue({ role: "ADMIN" });
    expect((await request()).status).toBe(200);
    mocks.membership.mockResolvedValue({ role: "OWNER" });
    expect((await request()).status).toBe(200);
    expect(mocks.grantFind).not.toHaveBeenCalled();
  });
});
