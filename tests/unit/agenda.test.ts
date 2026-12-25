import { describe, expect, it } from "vitest";
import { AGENDA_IMPORT_LIMIT, agendaClashes, localAgendaKey, parseLocalAgenda, savedTicketKey, serialiseLocalAgenda, starredCountLabel } from "@/lib/agenda";

/* Personal agenda helpers (docs/FEATURES.md, "Personal agenda"). */

const at = (minutes: number) => new Date(Date.UTC(2030, 4, 4, 9, 0) + minutes * 60_000).toISOString();
const session = (id: string, start: number, end: number) => ({ id, start: at(start), end: at(end) });

describe("agendaClashes", () => {
  it("pairs overlapping sessions both ways, in start order", () => {
    const clashes = agendaClashes([session("c", 30, 90), session("a", 0, 45), session("b", 60, 120), session("d", 200, 230)]);
    expect(Object.fromEntries(clashes)).toEqual({ a: ["c"], c: ["a", "b"], b: ["c"] });
  });

  it("does not count sessions that only touch", () => {
    expect(agendaClashes([session("a", 0, 30), session("b", 30, 60)]).size).toBe(0);
  });

  it("finds a clash a live delay creates (times passed are live times)", () => {
    // Planned 09:00–10:00 and 10:00–11:00; the first runs 15 minutes late.
    expect(Object.fromEntries(agendaClashes([session("late", 15, 75), session("next", 60, 120)]))).toEqual({ late: ["next"], next: ["late"] });
  });

  it("counts a session's own overrun against sessions in other tracks", () => {
    // Track A keynote planned 09:00–10:00, marked 30 minutes over; a track B talk starts at 10:00.
    const keynote = { ...session("keynote", 0, 60), overrunMinutes: 30 };
    expect(Object.fromEntries(agendaClashes([keynote, session("trackB", 60, 120)]))).toEqual({ keynote: ["trackB"], trackB: ["keynote"] });
    // A session starting once the overrun ends (the pushed same-track successor) does not clash.
    expect(agendaClashes([keynote, session("next", 90, 150)]).size).toBe(0);
    // Negative or unreadable overruns count as none.
    expect(agendaClashes([{ ...session("a", 0, 60), overrunMinutes: -30 }, session("b", 60, 90)]).size).toBe(0);
    expect(agendaClashes([{ ...session("a", 0, 60), overrunMinutes: Number.NaN }, session("b", 60, 90)]).size).toBe(0);
  });

  it("handles a long session overlapping several short ones, and Date inputs", () => {
    const clashes = agendaClashes([
      { id: "long", start: new Date(at(0)), end: new Date(at(240)) },
      { id: "one", start: new Date(at(10)), end: new Date(at(20)) },
      { id: "two", start: new Date(at(100)), end: new Date(at(130)) },
    ]);
    expect(clashes.get("long")).toEqual(["one", "two"]);
    expect(clashes.get("one")).toEqual(["long"]);
    expect(clashes.get("two")).toEqual(["long"]);
  });

  it("ignores sessions with unreadable times and is empty for none", () => {
    expect(agendaClashes([]).size).toBe(0);
    expect(agendaClashes([{ id: "bad", start: "nope", end: "nope" }, session("a", 0, 30)]).size).toBe(0);
  });
});

describe("local stars", () => {
  it("uses one key per event, next to the saved-ticket key", () => {
    expect(localAgendaKey("acme", "launch-2030")).toBe("yuyu:agenda:acme:e:launch-2030");
    expect(savedTicketKey("acme", "launch-2030")).toBe("yuyu:rsvp:acme:e:launch-2030");
  });

  it("round-trips, deduplicates and refuses anything that isn't a plausible id", () => {
    expect(parseLocalAgenda(serialiseLocalAgenda(["s1", "s2", "s1"]))).toEqual(["s1", "s2"]);
    expect(parseLocalAgenda(JSON.stringify(["s1", 4, null, "bad id", "<script>", "x".repeat(65), "s2"]))).toEqual(["s1", "s2"]);
    expect(parseLocalAgenda(null)).toEqual([]);
    expect(parseLocalAgenda("{not json")).toEqual([]);
    expect(parseLocalAgenda(JSON.stringify({ sessions: "s1" }))).toEqual([]);
    expect(parseLocalAgenda(JSON.stringify(42))).toEqual([]);
  });

  it("caps what it reads and writes", () => {
    const many = Array.from({ length: AGENDA_IMPORT_LIMIT + 50 }, (_, index) => `s${index}`);
    expect(parseLocalAgenda(JSON.stringify(many))).toHaveLength(AGENDA_IMPORT_LIMIT);
    expect(JSON.parse(serialiseLocalAgenda(many)).sessions).toHaveLength(AGENDA_IMPORT_LIMIT);
  });
});

describe("starredCountLabel", () => {
  it("formats counts for the schedule editor", () => {
    expect(starredCountLabel(1)).toBe("1 starred");
    expect(starredCountLabel(1420)).toBe("1,420 starred");
  });
});
