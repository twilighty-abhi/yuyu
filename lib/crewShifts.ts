import { z } from "@/lib/zod";
import { operatingDayOf } from "@/lib/checkInDays";
import { formatDate, formatDayShort, formatTimeRange } from "@/lib/format/datetime";

/*
 * Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): the pure rules shared by the
 * shift board, the crew ticket, the check-in desk's shift mode, the hours CSV
 * and the shift emails. No server imports, so client components and unit
 * tests use the same code as the mutation core in lib/core/crewShifts.ts.
 */

export const MAX_SHIFTS_PER_EVENT = 500;
export const MAX_SHIFT_MINUTES = 24 * 60;
export const MAX_PEOPLE_NEEDED = 500;
/** Shifts may start before the event (set-up) and end after it (pack-down), by up to this much. */
export const SHIFT_EVENT_MARGIN_MS = 3 * 86_400_000;
/** The desk checks a crew member in to a shift from this long before it starts. */
export const SHIFT_CHECK_IN_EARLY_MS = 60 * 60_000;
/** After a shift ends, a scan still offers to check out of it for this long. */
export const SHIFT_CHECK_OUT_GRACE_MS = 4 * 60 * 60_000;
/** The desk can undo a shift check-in for this long after it was recorded (a mistaken scan). */
export const SHIFT_DESK_UNDO_MS = 10 * 60_000;
/** Longest hours override an organiser can record for one shift (the CHECK allows 0..1440 minutes). */
export const MAX_HOURS_OVERRIDE_MINUTES = 24 * 60;

export const SHIFT_LIMITS = { title: 120, role: 120, place: 160, description: 1000 } as const;

export type CrewShiftStatus = "ASSIGNED" | "SIGNED_UP" | "CANCELLED";

const isoInstant = z
  .string()
  .trim()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Enter a valid date and time.");

/**
 * One shift as an organiser enters it. Times are absolute instants (the
 * browser converts the event's local wall time with `zonedInputToIso`).
 * Plain text everywhere: shifts are never rendered as markup.
 */
export const shiftInputSchema = z
  .object({
    title: z.string().trim().min(1, "Enter a title for the shift.").max(SHIFT_LIMITS.title),
    role: z.string().trim().max(SHIFT_LIMITS.role).default(""),
    place: z.string().trim().max(SHIFT_LIMITS.place).default(""),
    description: z.string().trim().max(SHIFT_LIMITS.description).default(""),
    startsAt: isoInstant,
    endsAt: isoInstant,
    peopleNeeded: z.coerce.number().int("Enter a whole number of people.").min(1, "A shift needs at least 1 person.").max(MAX_PEOPLE_NEEDED, `A shift can need up to ${MAX_PEOPLE_NEEDED} people.`),
  })
  .strict()
  .superRefine((value, ctx) => {
    const start = Date.parse(value.startsAt);
    const end = Date.parse(value.endsAt);
    if (Number.isNaN(start) || Number.isNaN(end)) return;
    if (end <= start) ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The shift must end after it starts." });
    else if (end - start > MAX_SHIFT_MINUTES * 60_000) ctx.addIssue({ code: "custom", path: ["endsAt"], message: "A shift can be at most 24 hours long." });
  });

export type ShiftInput = z.infer<typeof shiftInputSchema>;

/** Whether a shift's times fall within the event, give or take the set-up and pack-down margin. */
export function shiftWithinEvent(times: { startsAt: Date; endsAt: Date }, event: { startDateTime: Date; endDateTime: Date }): boolean {
  return times.startsAt.getTime() >= event.startDateTime.getTime() - SHIFT_EVENT_MARGIN_MS && times.endsAt.getTime() <= event.endDateTime.getTime() + SHIFT_EVENT_MARGIN_MS;
}

type Times = { startsAt: Date | string; endsAt: Date | string };

const ms = (value: Date | string) => new Date(value).getTime();

/** Two shifts overlap when each starts before the other ends; back-to-back shifts do not. */
export function shiftsOverlap(a: Times, b: Times): boolean {
  return ms(a.startsAt) < ms(b.endsAt) && ms(b.startsAt) < ms(a.endsAt);
}

export function isActiveStatus(status: CrewShiftStatus): boolean {
  return status !== "CANCELLED";
}

export type ClashInput = { crewMemberId: string; shiftId: string; status: CrewShiftStatus; startsAt: Date | string; endsAt: Date | string };

/**
 * Every active assignment that overlaps another active assignment of the same
 * crew member, as `crewMemberId:shiftId` keys. A clash is a warning on the
 * board (organisers may still double-book); crew signing themselves up are
 * refused instead.
 */
export function findClashes(assignments: readonly ClashInput[]): Set<string> {
  const byMember = new Map<string, ClashInput[]>();
  for (const assignment of assignments) {
    if (!isActiveStatus(assignment.status)) continue;
    const list = byMember.get(assignment.crewMemberId) ?? [];
    list.push(assignment);
    byMember.set(assignment.crewMemberId, list);
  }
  const clashes = new Set<string>();
  for (const list of byMember.values()) {
    const sorted = [...list].sort((a, b) => ms(a.startsAt) - ms(b.startsAt));
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length && ms(sorted[j]!.startsAt) < ms(sorted[i]!.endsAt); j += 1) {
        if (shiftsOverlap(sorted[i]!, sorted[j]!)) {
          clashes.add(`${sorted[i]!.crewMemberId}:${sorted[i]!.shiftId}`);
          clashes.add(`${sorted[j]!.crewMemberId}:${sorted[j]!.shiftId}`);
        }
      }
    }
  }
  return clashes;
}

export type Coverage = { filled: number; needed: number; state: "short" | "full" | "over" };

/** "Needs 6, has 4": the active assignments against the people needed. */
export function shiftCoverage(activeCount: number, needed: number): Coverage {
  return { filled: activeCount, needed, state: activeCount < needed ? "short" : activeCount === needed ? "full" : "over" };
}

export function coverageLabel(coverage: Coverage): string {
  return `${coverage.filled} of ${coverage.needed}`;
}

export function scheduledMinutes(shift: Times): number {
  return Math.max(0, Math.round((ms(shift.endsAt) - ms(shift.startsAt)) / 60_000));
}

/**
 * Hours recorded for one assignment, in minutes, or null when nothing is
 * recorded. An organiser's override wins; otherwise check-in to check-out.
 * Checked in but never checked out counts until the shift's scheduled end
 * (or now, if the shift is still running). Cancelled assignments record none.
 */
export function recordedMinutes(
  assignment: { status: CrewShiftStatus; checkedInAt: Date | string | null; checkedOutAt: Date | string | null; hoursOverrideMinutes: number | null },
  shift: Times,
  now: Date = new Date(),
): number | null {
  if (!isActiveStatus(assignment.status)) return null;
  if (assignment.hoursOverrideMinutes != null) return assignment.hoursOverrideMinutes;
  if (!assignment.checkedInAt) return null;
  const end = assignment.checkedOutAt ? ms(assignment.checkedOutAt) : Math.min(now.getTime(), ms(shift.endsAt));
  return Math.max(0, Math.round((end - ms(assignment.checkedInAt)) / 60_000));
}

/** Minutes as hours with up to two decimals: 90 → "1.5", 100 → "1.67", 0 → "0". */
export function formatHours(minutes: number): string {
  return String(Math.round((minutes / 60) * 100) / 100);
}

/** Hours typed by an organiser ("2.5") as whole minutes, or null when blank. Throws nothing; NaN for junk. */
export function hoursToMinutes(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(trimmed)) return Number.NaN;
  return Math.round(Number(trimmed) * 60);
}

/** The calendar day a shift belongs to: the local date it starts on in the event's time zone. */
export function shiftDay(startsAt: Date | string, timeZone: string): string {
  return operatingDayOf(startsAt, timeZone, 0);
}

export type BoardShift = { id: string; role: string; startsAt: Date | string; endsAt: Date | string; title: string };

/** Shifts grouped by day, then by role (blank roles last as "Other"), each in start order. */
export function groupShiftsByDayAndRole<T extends BoardShift>(shifts: readonly T[], timeZone: string): Array<{ day: string; roles: Array<{ role: string; shifts: T[] }> }> {
  const sorted = [...shifts].sort((a, b) => ms(a.startsAt) - ms(b.startsAt) || ms(a.endsAt) - ms(b.endsAt) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const days = new Map<string, Map<string, T[]>>();
  for (const shift of sorted) {
    const day = shiftDay(shift.startsAt, timeZone);
    const roles = days.get(day) ?? new Map<string, T[]>();
    const role = shift.role.trim();
    const list = roles.get(role) ?? [];
    list.push(shift);
    roles.set(role, list);
    days.set(day, roles);
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, roles]) => ({
      day,
      roles: [...roles.entries()]
        .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)))
        .map(([role, list]) => ({ role, shifts: list })),
    }));
}

/**
 * Who needs feeding each day: the distinct crew members with an active
 * assignment on a shift that day, with their food preferences (summarised by
 * the caller). One meal per person per day however many shifts they work.
 */
export function crewByDay(
  rows: ReadonlyArray<{ crewMemberId: string; foodPreference: string; status: CrewShiftStatus; startsAt: Date | string }>,
  timeZone: string,
): Array<{ day: string; people: number; foodPreferences: string[] }> {
  const days = new Map<string, Map<string, string>>();
  for (const row of rows) {
    if (!isActiveStatus(row.status)) continue;
    const day = shiftDay(row.startsAt, timeZone);
    const people = days.get(day) ?? new Map<string, string>();
    people.set(row.crewMemberId, row.foodPreference);
    days.set(day, people);
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, people]) => ({ day, people: people.size, foodPreferences: [...people.values()] }));
}

export type ScanAssignment = {
  id: string;
  status: CrewShiftStatus;
  startsAt: Date | string;
  endsAt: Date | string;
  checkedInAt: Date | string | null;
  checkedOutAt: Date | string | null;
};

export type ScanTarget<T extends ScanAssignment> =
  /** On a shift that is still running (or ended within the grace period): offer check-out. */
  | { kind: "on-shift"; assignment: T }
  /** A shift that starts within the hour or is running now and has no check-in yet: check in. */
  | { kind: "check-in"; assignment: T }
  /** Nothing to do now; the next shift today or later, if any. */
  | { kind: "none"; next: T | null };

/**
 * What scanning a crew ticket in shift mode does. In order:
 * 1. a running shift they are checked in to and not out of: on shift;
 * 2. a shift running now (or starting within the hour) with no check-in: check in to it (the earliest);
 * 3. a shift they are still checked in to that ended within the grace period: on shift (to check out);
 * 4. otherwise nothing, with the next upcoming shift.
 */
export function resolveShiftScan<T extends ScanAssignment>(assignments: readonly T[], now: Date = new Date()): ScanTarget<T> {
  const t = now.getTime();
  const active = assignments.filter((assignment) => isActiveStatus(assignment.status)).sort((a, b) => ms(a.startsAt) - ms(b.startsAt));
  const open = active.filter((assignment) => assignment.checkedInAt && !assignment.checkedOutAt);
  const running = open.find((assignment) => ms(assignment.endsAt) > t);
  if (running) return { kind: "on-shift", assignment: running };
  const current = active.find((assignment) => !assignment.checkedInAt && ms(assignment.startsAt) - SHIFT_CHECK_IN_EARLY_MS <= t && t < ms(assignment.endsAt));
  if (current) return { kind: "check-in", assignment: current };
  const ended = open.filter((assignment) => ms(assignment.endsAt) <= t && t - ms(assignment.endsAt) <= SHIFT_CHECK_OUT_GRACE_MS).pop();
  if (ended) return { kind: "on-shift", assignment: ended };
  return { kind: "none", next: active.find((assignment) => ms(assignment.startsAt) > t) ?? null };
}

export type DeskAttendanceAction = "checkIn" | "checkOut" | "undoCheckIn" | "undoCheckOut";

/** Why the desk may not make an attendance change; the Shifts board (MANAGE_VOLUNTEERS) can. */
export const DESK_SHIFT_ATTENDANCE_REFUSED = "The check-in desk can only check crew in or out of a shift happening now. Ask a volunteer coordinator to change it from the Shifts board.";

/**
 * Whether the check-in desk (CHECK_IN, docs/VOLUNTEER_SHIFTS.md) may make an
 * attendance change on one assignment. The desk works on a shift happening
 * now, as a scan does (`resolveShiftScan`): check in from an hour before it
 * starts until it ends, check out while it runs or within the grace period
 * after it, and undo a check-in only within a few minutes of it, before a
 * check-out. Undoing a check-out, and every other change, stays on the
 * Shifts board, which needs MANAGE_VOLUNTEERS.
 */
export function deskMayChangeShiftAttendance(assignment: ScanAssignment, action: DeskAttendanceAction, now: Date = new Date()): boolean {
  if (!isActiveStatus(assignment.status)) return false;
  const t = now.getTime();
  const starts = ms(assignment.startsAt);
  const ends = ms(assignment.endsAt);
  if (action === "checkIn") return !assignment.checkedInAt && starts - SHIFT_CHECK_IN_EARLY_MS <= t && t < ends;
  if (action === "checkOut") return Boolean(assignment.checkedInAt) && !assignment.checkedOutAt && t - ends <= SHIFT_CHECK_OUT_GRACE_MS;
  if (action === "undoCheckIn") {
    if (!assignment.checkedInAt || assignment.checkedOutAt) return false;
    const since = t - ms(assignment.checkedInAt);
    return since >= -60_000 && since <= SHIFT_DESK_UNDO_MS;
  }
  return false;
}

/** Whether crew may still sign up for (or withdraw from) a shift: before it starts. */
export function shiftOpenForCrew(shift: { startsAt: Date | string }, now: Date = new Date()): boolean {
  return ms(shift.startsAt) > now.getTime();
}

export const CREW_HOURS_CSV_HEADER = ["Name", "Email", "Crew role", "Shifts", "Scheduled hours", "Recorded hours", "Shifts with recorded hours"] as const;

export type HoursRow = { name: string; email: string; role: string; shifts: number; scheduledMinutes: number; recordedMinutes: number; recordedShifts: number };

/**
 * The hours report: one row per crew member with at least one active
 * assignment, in name order. Scheduled hours add up the active shifts;
 * recorded hours add up `recordedMinutes`.
 */
export function crewHoursReport(
  members: ReadonlyArray<{ id: string; name: string; email: string; role: string }>,
  assignments: ReadonlyArray<{
    crewMemberId: string;
    status: CrewShiftStatus;
    checkedInAt: Date | string | null;
    checkedOutAt: Date | string | null;
    hoursOverrideMinutes: number | null;
    startsAt: Date | string;
    endsAt: Date | string;
  }>,
  now: Date = new Date(),
): HoursRow[] {
  const byId = new Map(members.map((member) => [member.id, member]));
  const rows = new Map<string, HoursRow>();
  for (const assignment of assignments) {
    if (!isActiveStatus(assignment.status)) continue;
    const member = byId.get(assignment.crewMemberId);
    if (!member) continue;
    const row = rows.get(member.id) ?? { name: member.name, email: member.email, role: member.role, shifts: 0, scheduledMinutes: 0, recordedMinutes: 0, recordedShifts: 0 };
    row.shifts += 1;
    row.scheduledMinutes += scheduledMinutes(assignment);
    const recorded = recordedMinutes(assignment, assignment, now);
    if (recorded != null) {
      row.recordedMinutes += recorded;
      row.recordedShifts += 1;
    }
    rows.set(member.id, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
}

export function crewHoursCsvRow(row: HoursRow): string[] {
  return [row.name, row.email, row.role, String(row.shifts), formatHours(row.scheduledMinutes), formatHours(row.recordedMinutes), String(row.recordedShifts)];
}

/** What changed in a shift edit that the people on it should hear about. */
export function shiftChangeSummary(
  before: { title: string; role: string; place: string; startsAt: Date | string; endsAt: Date | string; description: string },
  after: { title: string; role: string; place: string; startsAt: Date | string; endsAt: Date | string; description: string },
): Array<"title" | "role" | "place" | "time" | "description"> {
  const changes: Array<"title" | "role" | "place" | "time" | "description"> = [];
  if (before.title !== after.title) changes.push("title");
  if (before.role !== after.role) changes.push("role");
  if (before.place !== after.place) changes.push("place");
  if (ms(before.startsAt) !== ms(after.startsAt) || ms(before.endsAt) !== ms(after.endsAt)) changes.push("time");
  if (before.description !== after.description) changes.push("description");
  return changes;
}

/** "Sat 14 Mar · 9:00 AM – 1:00 PM GMT", or the full range when a shift crosses midnight. */
export function shiftWhen(startsAt: Date | string, endsAt: Date | string, timeZone: string, reference: Date | string = new Date()): string {
  return formatDate(startsAt, timeZone) === formatDate(endsAt, timeZone)
    ? `${formatDayShort(startsAt, timeZone, reference)} · ${formatTimeRange(startsAt, endsAt, timeZone)}`
    : formatTimeRange(startsAt, endsAt, timeZone);
}
