import { describe, expect, it } from "vitest";
import { EventPermission } from "@prisma/client";
import {
  CREW_HOURS_CSV_HEADER,
  crewByDay,
  crewHoursCsvRow,
  crewHoursReport,
  findClashes,
  formatHours,
  groupShiftsByDayAndRole,
  hoursToMinutes,
  recordedMinutes,
  resolveShiftScan,
  scheduledMinutes,
  shiftChangeSummary,
  shiftCoverage,
  shiftInputSchema,
  shiftOpenForCrew,
  shiftWhen,
  shiftWithinEvent,
  shiftsOverlap,
  type ScanAssignment,
} from "@/lib/crewShifts";
import { asCrewShiftChangePayload, asCrewShiftSchedulePayload } from "@/lib/crewShiftEmails";
import { describeShiftChanges } from "@/lib/email/crewShifts";
import { RESERVED_EVENT_GRANTS } from "@/lib/permissionCatalogue";
import { crewShiftsBlock } from "@/lib/emailTemplates/blocks";
import { PERMISSION_OPTIONS, permissionChipLabels } from "@/components/event-dashboard/settings/helpers";
import { hasMobileOrganiserPermission, isMobileEventPermission } from "@/lib/mobile/permissions";

/* Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): the pure rules. */

const T = (iso: string) => new Date(iso);
const h = (hours: number) => new Date(Date.UTC(2035, 2, 10, 9) + hours * 3_600_000);

describe("shift input", () => {
  const valid = { title: " Registration desk ", startsAt: h(0).toISOString(), endsAt: h(4).toISOString(), peopleNeeded: "3" };

  it("trims, defaults and coerces", () => {
    expect(shiftInputSchema.parse(valid)).toEqual({ title: "Registration desk", role: "", place: "", description: "", startsAt: valid.startsAt, endsAt: valid.endsAt, peopleNeeded: 3 });
  });

  it("refuses bad times, sizes and unknown fields", () => {
    expect(shiftInputSchema.safeParse({ ...valid, endsAt: valid.startsAt }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, endsAt: h(24.5).toISOString() }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, startsAt: "soon" }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, peopleNeeded: 0 }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, peopleNeeded: 501 }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, peopleNeeded: 1.5 }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, title: "" }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, title: "x".repeat(121) }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, eventId: "other" }).success).toBe(false);
    expect(shiftInputSchema.safeParse({ ...valid, title: "Desk\u0000" }).success).toBe(false);
  });

  it("allows set-up and pack-down up to three days around the event", () => {
    const event = { startDateTime: h(0), endDateTime: h(10) };
    expect(shiftWithinEvent({ startsAt: h(-72), endsAt: h(-70) }, event)).toBe(true);
    expect(shiftWithinEvent({ startsAt: h(-73), endsAt: h(-70) }, event)).toBe(false);
    expect(shiftWithinEvent({ startsAt: h(80), endsAt: h(82) }, event)).toBe(true);
    expect(shiftWithinEvent({ startsAt: h(80), endsAt: h(83) }, event)).toBe(false);
  });
});

describe("overlaps and clashes", () => {
  it("treats back-to-back shifts as not overlapping", () => {
    expect(shiftsOverlap({ startsAt: h(0), endsAt: h(2) }, { startsAt: h(2), endsAt: h(4) })).toBe(false);
    expect(shiftsOverlap({ startsAt: h(0), endsAt: h(3) }, { startsAt: h(2), endsAt: h(4) })).toBe(true);
    expect(shiftsOverlap({ startsAt: h(1), endsAt: h(2) }, { startsAt: h(0), endsAt: h(4) })).toBe(true);
  });

  it("flags only active, overlapping assignments of the same person", () => {
    const clashes = findClashes([
      { crewMemberId: "ana", shiftId: "a", status: "ASSIGNED", startsAt: h(0), endsAt: h(4) },
      { crewMemberId: "ana", shiftId: "b", status: "SIGNED_UP", startsAt: h(3), endsAt: h(5) },
      { crewMemberId: "ana", shiftId: "c", status: "ASSIGNED", startsAt: h(5), endsAt: h(6) },
      { crewMemberId: "ana", shiftId: "d", status: "CANCELLED", startsAt: h(5), endsAt: h(6) },
      { crewMemberId: "ben", shiftId: "a", status: "ASSIGNED", startsAt: h(0), endsAt: h(4) },
      { crewMemberId: "ben", shiftId: "e", status: "CANCELLED", startsAt: h(1), endsAt: h(2) },
    ]);
    expect([...clashes].sort()).toEqual(["ana:a", "ana:b"]);
  });

  it("finds a clash with a long shift that is not the next one", () => {
    const clashes = findClashes([
      { crewMemberId: "ana", shiftId: "long", status: "ASSIGNED", startsAt: h(0), endsAt: h(10) },
      { crewMemberId: "ana", shiftId: "short", status: "ASSIGNED", startsAt: h(1), endsAt: h(2) },
      { crewMemberId: "ana", shiftId: "late", status: "ASSIGNED", startsAt: h(8), endsAt: h(9) },
    ]);
    expect([...clashes].sort()).toEqual(["ana:late", "ana:long", "ana:short"]);
  });
});

describe("coverage and hours", () => {
  it("says whether a shift is short, full or over", () => {
    expect(shiftCoverage(4, 6)).toEqual({ filled: 4, needed: 6, state: "short" });
    expect(shiftCoverage(6, 6).state).toBe("full");
    expect(shiftCoverage(7, 6).state).toBe("over");
  });

  it("records an override first, then check-in to check-out, capped at the shift end while open", () => {
    const shift = { startsAt: h(0), endsAt: h(4) };
    const base = { status: "ASSIGNED" as const, checkedInAt: null, checkedOutAt: null, hoursOverrideMinutes: null };
    expect(scheduledMinutes(shift)).toBe(240);
    expect(recordedMinutes(base, shift)).toBeNull();
    expect(recordedMinutes({ ...base, hoursOverrideMinutes: 90 }, shift)).toBe(90);
    expect(recordedMinutes({ ...base, hoursOverrideMinutes: 0 }, shift)).toBe(0);
    expect(recordedMinutes({ ...base, checkedInAt: h(0.5), checkedOutAt: h(3) }, shift)).toBe(150);
    expect(recordedMinutes({ ...base, checkedInAt: h(1) }, shift, h(10))).toBe(180);
    expect(recordedMinutes({ ...base, checkedInAt: h(1) }, shift, h(2))).toBe(60);
    expect(recordedMinutes({ ...base, status: "CANCELLED", hoursOverrideMinutes: 90 }, shift)).toBeNull();
  });

  it("formats and parses hours", () => {
    expect(formatHours(90)).toBe("1.5");
    expect(formatHours(100)).toBe("1.67");
    expect(formatHours(0)).toBe("0");
    expect(hoursToMinutes("")).toBeNull();
    expect(hoursToMinutes("2.5")).toBe(150);
    expect(hoursToMinutes("24")).toBe(1440);
    expect(hoursToMinutes("abc")).toBeNaN();
    expect(hoursToMinutes("-1")).toBeNaN();
    expect(hoursToMinutes("1.234")).toBeNaN();
  });

  it("builds the hours report per crew member, safe for spreadsheets", () => {
    const rows = crewHoursReport(
      [{ id: "b", name: "Ben", email: "ben@example.test", role: "" }, { id: "a", name: "=Ana", email: "ana@example.test", role: "Stage" }, { id: "c", name: "Cy", email: "cy@example.test", role: "" }],
      [
        { crewMemberId: "a", status: "ASSIGNED", checkedInAt: h(0), checkedOutAt: h(2), hoursOverrideMinutes: null, startsAt: h(0), endsAt: h(4) },
        { crewMemberId: "a", status: "SIGNED_UP", checkedInAt: null, checkedOutAt: null, hoursOverrideMinutes: null, startsAt: h(5), endsAt: h(6) },
        { crewMemberId: "b", status: "ASSIGNED", checkedInAt: null, checkedOutAt: null, hoursOverrideMinutes: 30, startsAt: h(0), endsAt: h(1) },
        { crewMemberId: "c", status: "CANCELLED", checkedInAt: null, checkedOutAt: null, hoursOverrideMinutes: 30, startsAt: h(0), endsAt: h(1) },
      ],
      h(20),
    );
    expect(rows.map((row) => row.name)).toEqual(["=Ana", "Ben"]);
    expect(rows[0]).toMatchObject({ shifts: 2, scheduledMinutes: 300, recordedMinutes: 120, recordedShifts: 1 });
    expect(CREW_HOURS_CSV_HEADER).toHaveLength(crewHoursCsvRow(rows[0]!).length);
    expect(crewHoursCsvRow(rows[0]!)).toEqual(["=Ana", "ana@example.test", "Stage", "2", "5", "2", "1"]);
  });
});

describe("days, meals and the board", () => {
  it("groups by the local day a shift starts on, then by role with blank roles last", () => {
    const shifts = [
      { id: "1", title: "Late", role: "Stage", startsAt: T("2035-03-10T22:30:00Z"), endsAt: T("2035-03-11T02:00:00Z") },
      { id: "2", title: "Desk", role: "", startsAt: T("2035-03-10T09:00:00Z"), endsAt: T("2035-03-10T12:00:00Z") },
      { id: "3", title: "Doors", role: "Arrivals", startsAt: T("2035-03-10T08:00:00Z"), endsAt: T("2035-03-10T10:00:00Z") },
    ];
    // In Kolkata (UTC+5:30) the late shift starts on the 11th.
    expect(groupShiftsByDayAndRole(shifts, "Asia/Kolkata")).toEqual([
      { day: "2035-03-10", roles: [{ role: "Arrivals", shifts: [shifts[2]] }, { role: "", shifts: [shifts[1]] }] },
      { day: "2035-03-11", roles: [{ role: "Stage", shifts: [shifts[0]] }] },
    ]);
    expect(groupShiftsByDayAndRole(shifts, "UTC").map((group) => group.day)).toEqual(["2035-03-10"]);
  });

  it("counts one meal per person per day", () => {
    expect(crewByDay([
      { crewMemberId: "a", foodPreference: "Vegan", status: "ASSIGNED", startsAt: h(0) },
      { crewMemberId: "a", foodPreference: "Vegan", status: "ASSIGNED", startsAt: h(5) },
      { crewMemberId: "b", foodPreference: "", status: "SIGNED_UP", startsAt: h(1) },
      { crewMemberId: "c", foodPreference: "Jain", status: "CANCELLED", startsAt: h(1) },
      { crewMemberId: "c", foodPreference: "Jain", status: "ASSIGNED", startsAt: h(24) },
    ], "UTC")).toEqual([
      { day: "2035-03-10", people: 2, foodPreferences: ["Vegan", ""] },
      { day: "2035-03-11", people: 1, foodPreferences: ["Jain"] },
    ]);
  });

  it("formats a shift's time on one day or across midnight", () => {
    expect(shiftWhen(T("2035-03-10T09:00:00Z"), T("2035-03-10T13:00:00Z"), "UTC", T("2035-01-01T00:00:00Z"))).toBe("Sat 10 Mar · 9:00 AM – 1:00 PM UTC");
    expect(shiftWhen(T("2035-03-10T22:00:00Z"), T("2035-03-11T02:00:00Z"), "UTC", T("2035-01-01T00:00:00Z"))).toContain("Sun 11 Mar");
  });

  it("describes what changed", () => {
    const before = { title: "Desk", role: "Welcome", place: "Hall A", startsAt: h(0), endsAt: h(4), description: "" };
    expect(shiftChangeSummary(before, { ...before })).toEqual([]);
    expect(shiftChangeSummary(before, { ...before, place: "Hall B", endsAt: h(5) })).toEqual(["place", "time"]);
    expect(describeShiftChanges(["time"])).toBe("time");
    expect(describeShiftChanges(["place", "time"])).toBe("place and time");
    expect(describeShiftChanges(["title", "place", "description"])).toBe("title, place and details");
  });
});

describe("shift mode at the desk", () => {
  const row = (id: string, start: number, end: number, extra: Partial<ScanAssignment> = {}): ScanAssignment => ({ id, status: "ASSIGNED", startsAt: h(start), endsAt: h(end), checkedInAt: null, checkedOutAt: null, ...extra });

  it("checks in from an hour before the start until the end", () => {
    expect(resolveShiftScan([row("a", 2, 6)], h(0.9))).toEqual({ kind: "none", next: expect.objectContaining({ id: "a" }) });
    expect(resolveShiftScan([row("a", 2, 6)], h(1))).toMatchObject({ kind: "check-in", assignment: { id: "a" } });
    expect(resolveShiftScan([row("a", 2, 6)], h(5.9))).toMatchObject({ kind: "check-in" });
    expect(resolveShiftScan([row("a", 2, 6)], h(6))).toEqual({ kind: "none", next: null });
  });

  it("offers check-out while on a running shift, then the next due shift, then a recently ended one", () => {
    const onA = row("a", 0, 4, { checkedInAt: h(0) });
    expect(resolveShiftScan([onA, row("b", 4, 8)], h(3))).toMatchObject({ kind: "on-shift", assignment: { id: "a" } });
    // At 4:30 shift A has ended: B is due, so the scan checks in to B.
    expect(resolveShiftScan([onA, row("b", 4, 8)], h(4.5))).toMatchObject({ kind: "check-in", assignment: { id: "b" } });
    // Nothing due: the shift they never checked out of, within four hours.
    expect(resolveShiftScan([onA], h(7.5))).toMatchObject({ kind: "on-shift", assignment: { id: "a" } });
    expect(resolveShiftScan([onA], h(8.5))).toEqual({ kind: "none", next: null });
    expect(resolveShiftScan([row("a", 0, 4, { checkedInAt: h(0), checkedOutAt: h(4) })], h(4.5))).toEqual({ kind: "none", next: null });
  });

  it("ignores cancelled assignments", () => {
    expect(resolveShiftScan([row("a", 0, 4, { status: "CANCELLED" })], h(1))).toEqual({ kind: "none", next: null });
  });

  it("lets crew change their shifts only before the start", () => {
    expect(shiftOpenForCrew({ startsAt: h(1) }, h(0))).toBe(true);
    expect(shiftOpenForCrew({ startsAt: h(1) }, h(1))).toBe(false);
  });
});

describe("shift emails", () => {
  it("accepts only well-formed payloads", () => {
    expect(asCrewShiftSchedulePayload({ to: "a@example.test", crewMemberId: "m1" })).toEqual({ to: "a@example.test", crewMemberId: "m1" });
    expect(asCrewShiftSchedulePayload({ to: "nobody", crewMemberId: "m1" })).toBeNull();
    expect(asCrewShiftSchedulePayload(["a@example.test"])).toBeNull();
    expect(asCrewShiftChangePayload({ to: "a@example.test", crewMemberId: "m1", shiftId: "s1", changes: ["time"] })).toEqual({ to: "a@example.test", crewMemberId: "m1", shiftId: "s1", changes: ["time"] });
    expect(asCrewShiftChangePayload({ to: "a@example.test", crewMemberId: "m1", shiftId: "s1", changes: [] })).toBeNull();
    expect(asCrewShiftChangePayload({ to: "a@example.test", crewMemberId: "m1", shiftId: "s1", changes: ["capacity"] })).toBeNull();
  });

  it("escapes organiser text in the shift list", () => {
    const html = crewShiftsBlock([{ title: "<script>alert(1)</script>", when: "Sat", role: "A & B", place: null }]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("A &amp; B");
    expect(crewShiftsBlock([])).toBe("");
  });
});

describe("the MANAGE_VOLUNTEERS grant", () => {
  it("is offered to co-organisers with its own label", () => {
    expect(PERMISSION_OPTIONS.map((option) => option.value)).toContain(EventPermission.MANAGE_VOLUNTEERS);
    expect(permissionChipLabels([EventPermission.MANAGE_VOLUNTEERS])).toEqual(["Volunteers"]);
    // Every grant in the schema is offered exactly once, except the reserved ones nothing may assign yet.
    expect(new Set(PERMISSION_OPTIONS.map((option) => option.value))).toEqual(new Set(Object.values(EventPermission).filter((grant) => !RESERVED_EVENT_GRANTS.includes(grant))));
  });

  it("is web-only, like JUDGE", () => {
    expect(isMobileEventPermission(EventPermission.MANAGE_VOLUNTEERS)).toBe(false);
    expect(isMobileEventPermission(EventPermission.JUDGE)).toBe(false);
    expect(isMobileEventPermission(EventPermission.CHECK_IN)).toBe(true);
    expect(hasMobileOrganiserPermission([EventPermission.MANAGE_VOLUNTEERS, EventPermission.JUDGE])).toBe(false);
    expect(hasMobileOrganiserPermission([EventPermission.MANAGE_VOLUNTEERS, EventPermission.CHECK_IN])).toBe(true);
  });
});
