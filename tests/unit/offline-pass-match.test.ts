import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateScanCode } from "@/lib/passTokens";
import { hashOfflineCode, matchOfflineAttendee, offlineBadgeQr, OFFLINE_ROSTER_VERSION, type OfflineAttendee } from "@/lib/offline-checkin.client";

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

describe("offline roster matching by hash (roster version 5)", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const pass = generateScanCode();
  const ticketRow = row({ rsvpId: "rsvp_ticket", ticketToken: undefined, ticketTokenHash: sha256("ticket-only") });
  const passRow = row({ rsvpId: "rsvp_pass", ticketToken: undefined, ticketTokenHash: sha256("ticket-of-pass"), passScanCodeHash: sha256(pass) });
  const roster = { version: OFFLINE_ROSTER_VERSION, isGrouped: true, rows: [ticketRow, passRow] };

  it("hashes a scan with Web Crypto exactly as the server hashes the roster", async () => {
    expect(await hashOfflineCode("ticket-only")).toBe(sha256("ticket-only"));
    expect(await hashOfflineCode(pass)).toBe(sha256(pass));
    expect(await hashOfflineCode("")).toBeNull();
  });

  it("matches tickets and pass codes by their hashes, without any raw code in the roster", async () => {
    expect(matchOfflineAttendee(roster, "ticket-only", await hashOfflineCode("ticket-only"))).toEqual({ kind: "found", attendee: ticketRow });
    expect(matchOfflineAttendee(roster, "ticket-of-pass", await hashOfflineCode("ticket-of-pass"))).toEqual({ kind: "found", attendee: passRow });
    expect(matchOfflineAttendee(roster, pass, await hashOfflineCode(pass))).toEqual({ kind: "found", attendee: passRow });
    expect(matchOfflineAttendee(roster, "nope-nope", await hashOfflineCode("nope-nope"))).toEqual({ kind: "not-found" });
    expect(matchOfflineAttendee(roster, generateScanCode(), await hashOfflineCode("x"))).toEqual({ kind: "pass-not-in-roster" });
    // A hash alone never matches the wrong person: a row's hash is not a code.
    expect(matchOfflineAttendee(roster, sha256("ticket-only"), await hashOfflineCode(sha256("ticket-only")))).toEqual({ kind: "not-found" });
  });

  it("prints the scanned code as the badge QR, and none for a person picked from search", () => {
    expect(offlineBadgeQr(passRow, pass)).toBe(pass);
    expect(offlineBadgeQr(passRow, null)).toBeNull();
    // Rosters saved before version 5 still hold their own codes until they expire.
    expect(offlineBadgeQr(row({ passScanCode: pass }), null)).toBe(pass);
  });
});

describe("offline roster matching of ticket check-in codes (roster version 6)", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const code = `yyp_t_${"k".repeat(27)}`;
  const olderToken = "a".repeat(64);
  const ticketRow = row({ rsvpId: "rsvp_ticket", ticketToken: undefined, scanCodeHash: sha256(code), ticketTokenHash: sha256(olderToken) });
  const roster = { version: OFFLINE_ROSTER_VERSION, isGrouped: true, rows: [ticketRow] };

  it("matches a ticket by its check-in code, and by the ticket token of an older QR", async () => {
    expect(matchOfflineAttendee(roster, code, await hashOfflineCode(code))).toEqual({ kind: "found", attendee: ticketRow });
    expect(matchOfflineAttendee(roster, olderToken, await hashOfflineCode(olderToken))).toEqual({ kind: "found", attendee: ticketRow });
  });

  it("answers not found for an unknown check-in code, never as a pass, and asks to refresh an older roster", async () => {
    const stranger = `yyp_t_${"z".repeat(27)}`;
    const hash = await hashOfflineCode(stranger);
    // Even at a grouped event: a ticket's code is never another event's pass.
    expect(matchOfflineAttendee(roster, stranger, hash)).toEqual({ kind: "not-found" });
    // A roster saved before check-in codes can't know this ticket's code.
    expect(matchOfflineAttendee({ version: 5, isGrouped: false, rows: [row({ ticketToken: undefined, ticketTokenHash: sha256(olderToken) })] }, code, await hashOfflineCode(code))).toEqual({ kind: "stale-roster" });
  });

  it("never puts a ticket token on an offline badge", () => {
    expect(offlineBadgeQr(ticketRow, code)).toBe(code);
    expect(offlineBadgeQr(ticketRow, olderToken)).toBeNull();
    expect(offlineBadgeQr(ticketRow, "tz4a98xxat96iws9zmbrgj3a")).toBeNull();
    // A roster saved before version 5 held the token itself: it is not used either.
    expect(offlineBadgeQr(row({ ticketToken: olderToken }), null)).toBeNull();
  });
});
