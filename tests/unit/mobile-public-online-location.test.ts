import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findMany: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { event: { findMany: mocks.findMany } } }));
// Only the list reads are exercised; the event-page read's access check is not.
vi.mock("@/lib/publicEventAccess", () => ({ resolvePublicEventAccessForUser: vi.fn() }));
vi.mock("@/lib/feedback", () => ({ canReachFeedbackForm: vi.fn(), feedbackAccessSelect: {} }));
vi.mock("@/lib/core/registrationWindow", () => ({ registrationClosedReason: vi.fn() }));
vi.mock("@/lib/eventPlaces", () => ({ publicRegistrationFull: vi.fn() }));
vi.mock("@/lib/rsvpCapacity", () => ({ countConfirmedForEvent: vi.fn() }));

import { listDiscoverEvents, searchPublicEvents } from "@/lib/mobile/publicEvents";

const meeting = "https://meet.example.test/private-room";

function row(id: string, isOnline: boolean, location: string) {
  return {
    id,
    slug: id,
    title: id,
    coverImageUrl: null,
    startDateTime: new Date("2027-04-01T09:00:00.000Z"),
    endDateTime: new Date("2027-04-01T10:00:00.000Z"),
    timezone: "UTC",
    location,
    mapLinkUrl: null,
    isOnline,
    status: "PUBLISHED",
    registrationMode: "INDIVIDUAL",
    page: { accentColor: null },
    organisation: { slug: "org", name: "Org", logoUrl: null },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findMany.mockResolvedValue([row("webinar", true, meeting), row("meetup", false, "Town Hall")]);
});

describe("mobile public event reads", () => {
  it("send an online event's location empty and keep an in-person venue", async () => {
    for (const result of [
      await searchPublicEvents("webinar", "https://events.example.test"),
      await listDiscoverEvents({ limit: 10, baseUrl: "https://events.example.test", now: new Date("2027-03-01T00:00:00.000Z") }),
    ]) {
      expect(result?.events.map((event) => [event.slug, event.isOnline, event.location])).toEqual([
        ["webinar", true, ""],
        ["meetup", false, "Town Hall"],
      ]);
      expect(JSON.stringify(result)).not.toContain("private-room");
    }
  });
});
