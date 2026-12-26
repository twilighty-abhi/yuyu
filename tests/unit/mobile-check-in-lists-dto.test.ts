import { describe, expect, it } from "vitest";
import { toCheckInListsDto, toListCheckInResult, toListLookupDto, toListRosterDto } from "@/lib/mobile/checkInLists";
import { mobileError } from "@/lib/mobile/http";

/* Mobile check-in list DTOs (contract 1.9.0): explicit fields only, so nothing extra the core carries reaches the app. */

const base = {
  listId: "list-1",
  listName: "Swag",
  rsvpId: "rsvp-1",
  displayName: "Robin Example",
  email: "robin@example.test",
  status: "CONFIRMED" as const,
  alreadyCheckedIn: false,
  checkedInAt: "2031-03-06T09:53:10.000Z",
  entryCheckedInAt: null,
  message: "Checked in to Swag",
};

describe("mobile check-in list DTOs", () => {
  it("drops anything the core result carries beyond the contract, such as a ticket token", () => {
    const leaky = { ...base, ticketToken: "secret-token", token: "secret-token" };
    const dto = toListCheckInResult(leaky);
    expect(dto).toEqual(base);
    expect(JSON.stringify(dto)).not.toContain("secret-token");
  });

  it("names the chosen session only for room check-ins", () => {
    expect(toListCheckInResult({ ...base, sessionId: "session-1", sessionTitle: "Building with sensors" })).toEqual({ ...base, session: { id: "session-1", title: "Building with sensors" } });
    expect(toListCheckInResult(base)).not.toHaveProperty("session");
  });

  it("maps lists, session times and rooms to the contract's names", () => {
    const window = { listId: "list-2", sessionId: "session-1", title: "Keynote", start: "2031-03-06T09:00:00.000Z", end: "2031-03-06T10:00:00.000Z", opens: "2031-03-06T08:45:00.000Z" };
    const dto = toCheckInListsDto({
      generatedAt: "2031-03-06T09:10:00.000Z",
      lists: [
        { id: "list-1", name: "Swag", sortOrder: 0, archived: false, requiresEntryCheckIn: false, eventDay: null, sessionId: null, stationEnabled: true, collected: 1, eligible: 2, session: null },
        { id: "list-2", name: "Keynote", sortOrder: 0, archived: false, requiresEntryCheckIn: true, eventDay: "2031-03-06", sessionId: "session-1", stationEnabled: false, collected: 0, eligible: 1, session: { id: "session-1", trackId: "track-1", trackName: "Main Hall", start: window.start, end: window.end } },
      ],
      rooms: [{ id: "track-1", name: "Main Hall", current: window, next: null }],
    });
    // Organiser-only settings (position, archived flag, door station) stay on the web.
    expect(dto.lists[0]).toEqual({ id: "list-1", name: "Swag", requiresEntryCheckIn: false, eventDay: null, collected: 1, eligible: 2, session: null });
    expect(dto.lists[1]!.session).toEqual({ id: "session-1", trackId: "track-1", trackName: "Main Hall", startDateTime: window.start, endDateTime: window.end });
    expect(dto.rooms[0]).toEqual({ id: "track-1", name: "Main Hall", current: { listId: "list-2", sessionId: "session-1", title: "Keynote", startDateTime: window.start, endDateTime: window.end, opensAt: window.opens }, next: null });
  });

  it("maps lookup rows and roster pages without extra fields", () => {
    const row = { rsvpId: "rsvp-1", displayName: "Robin", email: null, status: "WAITLISTED" as const, entryCheckedInAt: null, listCheckedInAt: null };
    expect(toListLookupDto([{ ...row, ticketToken: "secret" } as typeof row])).toEqual({ rows: [row] });
    expect(toListRosterDto({ rows: [{ ...row, eligible: false }], nextCursor: null, counts: { all: 1, collected: 0, notCollected: 1 } })).toEqual({
      guests: [{ ...row, eligible: false }],
      nextCursor: null,
      counts: { all: 1, collected: 0, notCollected: 1 },
    });
  });

  it("answers NO_SESSION with 409", async () => {
    const response = mobileError("NO_SESSION", "Nothing is open in Main Hall right now.");
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ ok: false, error: { code: "NO_SESSION", message: "Nothing is open in Main Hall right now." } });
  });
});
