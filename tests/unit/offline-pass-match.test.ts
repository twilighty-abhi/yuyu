import { describe, expect, it } from "vitest";
import { generateScanCode } from "@/lib/passTokens";
import { matchOfflineAttendee, OFFLINE_ROSTER_VERSION, type OfflineAttendee } from "@/lib/offline-checkin.client";

const row = (overrides: Partial<OfflineAttendee>): OfflineAttendee => ({
  rsvpId: "rsvp_1",
  ticketToken: "ticket-token-1",
  displayName: "Ada",
  email: null,
  status: "CONFIRMED",
  checkedInAt: null,
  ...overrides,
});

describe("offline roster matching", () => {
  const pass = generateScanCode();
  const ticketRow = row({ rsvpId: "rsvp_ticket", ticketToken: "ticket-only" });
  const passRow = row({ rsvpId: "rsvp_pass", ticketToken: "ticket-of-pass", passScanCode: pass });

  it("matches tickets first, then pass scan codes", () => {
    const roster = { version: OFFLINE_ROSTER_VERSION, rows: [ticketRow, passRow] };
    expect(matchOfflineAttendee(roster, "ticket-only")).toEqual({ kind: "found", attendee: ticketRow });
    expect(matchOfflineAttendee(roster, "ticket-of-pass")).toEqual({ kind: "found", attendee: passRow });
    expect(matchOfflineAttendee(roster, pass)).toEqual({ kind: "found", attendee: passRow });
  });

  it("sends an unknown pass online on a grouped event, and asks to refresh an old roster", () => {
    const stranger = generateScanCode();
    expect(matchOfflineAttendee({ version: OFFLINE_ROSTER_VERSION, isGrouped: true, rows: [passRow] }, stranger)).toEqual({ kind: "pass-not-in-roster" });
    // Rosters saved before pass scanning have no version and no passScanCode.
    expect(matchOfflineAttendee({ rows: [ticketRow] }, pass)).toEqual({ kind: "stale-roster" });
    // Saved before `isGrouped` existed: only a refresh can tell.
    expect(matchOfflineAttendee({ version: OFFLINE_ROSTER_VERSION, rows: [passRow] }, stranger)).toEqual({ kind: "stale-roster" });
  });

  it("answers not found for a pass code at an event outside any group, like an unknown ticket", () => {
    expect(matchOfflineAttendee({ version: OFFLINE_ROSTER_VERSION, isGrouped: false, rows: [ticketRow] }, pass)).toEqual({ kind: "not-found" });
  });

  it("treats other unknown codes as not found, and never matches a missing pass code", () => {
    expect(matchOfflineAttendee({ version: OFFLINE_ROSTER_VERSION, rows: [ticketRow, row({ rsvpId: "x", ticketToken: "t", passScanCode: null })] }, "nope-nope")).toEqual({ kind: "not-found" });
    expect(matchOfflineAttendee({ rows: [ticketRow] }, "unknown-ticket")).toEqual({ kind: "not-found" });
  });
});
