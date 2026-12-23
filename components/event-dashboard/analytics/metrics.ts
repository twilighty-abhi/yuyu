/**
 * Pure helpers for the event Analytics tab. Free of Prisma and React so they
 * can be unit-tested. Every number comes from real counts.
 */
import { formatDate, formatTime, formatTimeRange } from "@/lib/format/datetime";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";

const DAY_MS = 86_400_000;

/** Whole percentage of `part` in `whole`, or null when `whole` is empty. */
export function percentOf(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 100);
}

export type FunnelStep = {
  key: "responded" | "going" | "checkedIn" | "feedback";
  label: string;
  /** What the step means, in plain words. */
  hint: string;
  /** Null when the step only happens after the event and nothing is recorded yet. */
  value: number | null;
  /** Bar length as a share of everyone who responded, 0..1. */
  share: number;
  /** Share of the previous step, as a whole percentage (never over 100). */
  percent: number | null;
  /** What the percentage is a share of, e.g. "responses", "going". */
  of: string | null;
  /** Shown instead of a percentage when the step is larger than the one before it. */
  note: string | null;
};

const HINTS: Record<FunnelStep["key"], string> = {
  responded: "Everyone who registered or asked to join",
  going: "Have a confirmed place",
  checkedIn: "Were checked in at the event",
  feedback: "Sent the feedback form",
};
/** How each step's share is described, relative to the step before it. */
const SHARE_OF: Record<FunnelStep["key"], string> = { responded: "", going: "responses", checkedIn: "going", feedback: "checked in" };
/** Feedback can come from anyone with the link, so it may outnumber check-ins. */
const OVERFLOW_NOTE: Partial<Record<FunnelStep["key"], string>> = { feedback: "includes people who didn't check in", checkedIn: "includes door overrides" };

/** "From sign-up to thank-you": responded → going → checked in → gave feedback. */
export function funnelSteps(input: { responded: number; going: number; checkedIn: number; feedback: number; ended: boolean }): FunnelStep[] {
  const later = (value: number) => (input.ended || value > 0 ? value : null);
  const raw: Array<Pick<FunnelStep, "key" | "label" | "value">> = [
    { key: "responded", label: "Responded", value: input.responded },
    { key: "going", label: "Going", value: input.going },
    { key: "checkedIn", label: "Checked in", value: later(input.checkedIn) },
    { key: "feedback", label: "Gave feedback", value: later(input.feedback) },
  ];
  return raw.map((step, index) => {
    const previous = index > 0 ? raw[index - 1]! : null;
    const comparable = previous && step.value != null && previous.value != null && previous.value > 0;
    const overflow = Boolean(comparable && step.value! > previous!.value!);
    const percent = comparable && !overflow ? Math.round((step.value! / previous!.value!) * 100) : null;
    return {
      ...step,
      hint: HINTS[step.key],
      share: step.value == null || input.responded <= 0 ? 0 : Math.min(1, step.value / input.responded),
      percent,
      of: percent != null ? SHARE_OF[step.key] : null,
      note: overflow ? OVERFLOW_NOTE[step.key] ?? null : null,
    };
  });
}

/** One plain sentence that reads the funnel aloud, e.g. "Of 80 responses, 62 are going and 40 checked in." */
export function funnelSentence(input: { responded: number; going: number; checkedIn: number | null; ended: boolean }): string {
  const { responded, going, checkedIn, ended } = input;
  const noun = responded === 1 ? "response" : "responses";
  const goingPart = `${going} ${ended ? (going === 1 ? "had a place" : "had places") : going === 1 ? "is going" : "are going"}`;
  if (checkedIn == null) return `Of ${responded} ${noun}, ${goingPart}.`;
  const turnout = percentOf(checkedIn, going);
  const tail = turnout != null && checkedIn <= going ? ` (${turnout}% turnout)` : "";
  return `Of ${responded} ${noun}, ${goingPart} and ${checkedIn} checked in${tail}.`;
}

/** Places left and how full the event is, or null when there is no capacity limit. */
export function capacityStatus(going: number, capacity: number | null): { left: number; percent: number; full: boolean } | null {
  if (capacity == null || capacity <= 0) return null;
  return { left: Math.max(0, capacity - going), percent: Math.min(100, Math.round((going / capacity) * 100)), full: going >= capacity };
}

export type TimelineColumn = { label: string; count: number };
export type SignupTimeline = {
  columns: TimelineColumn[];
  /** Calendar days per column (1 = one column per day). */
  intervalDays: number;
  /** Calendar days from the first sign-up to the cut-off, inclusive. */
  spanDays: number;
  total: number;
  largest: number;
};

/** Days since the epoch for the calendar date of `date` in `timeZone`. */
function localDay(date: Date, timeZone: string): number {
  const parts = cachedDateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(pick("year"), pick("month") - 1, pick("day")) / DAY_MS;
}

/** "14 Oct" for a local day index. */
function dayLabel(day: number): string {
  return cachedDateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(day * DAY_MS));
}

/**
 * Sign-ups per calendar day (in the event's timezone) from the first sign-up
 * to `until` (now, or the event's end if earlier). Long spans group days so
 * there are at most `maxColumns` columns; the last column always ends on
 * `until`'s day. Null when nobody signed up.
 */
export function signupTimeline(dates: Date[], until: Date, timeZone: string, maxColumns = 14): SignupTimeline | null {
  const inRange = dates.filter((date) => date.getTime() <= until.getTime());
  if (inRange.length === 0) return null;
  const days = inRange.map((date) => localDay(date, timeZone));
  const lastDay = localDay(until, timeZone);
  const firstDay = Math.min(...days);
  const spanDays = lastDay - firstDay + 1;
  const intervalDays = Math.max(1, Math.ceil(spanDays / maxColumns));
  const buckets = Math.ceil(spanDays / intervalDays);
  const startDay = lastDay - buckets * intervalDays + 1;
  const counts = Array.from({ length: buckets }, () => 0);
  for (const day of days) counts[Math.floor((day - startDay) / intervalDays)]! += 1;
  const columns = counts.map((count, index) => {
    const from = startDay + index * intervalDays;
    const to = from + intervalDays - 1;
    return { count, label: intervalDays === 1 ? dayLabel(from) : `${dayLabel(from)} – ${dayLabel(to)}` };
  });
  return { columns, intervalDays, spanDays, total: inRange.length, largest: Math.max(...counts) };
}

/** Sign-ups in the seven days up to `until` (inclusive of today in the event's timezone). */
export function signupsLastWeek(dates: Date[], until: Date, timeZone: string): number {
  const lastDay = localDay(until, timeZone);
  return dates.filter((date) => date.getTime() <= until.getTime() && localDay(date, timeZone) > lastDay - 7).length;
}

/** The calendar day (in the event's timezone) with the most sign-ups; earliest wins a tie. */
export function busiestDay(dates: Date[], timeZone: string): { day: string; count: number } | null {
  const byDay = new Map<string, { count: number; first: number }>();
  for (const date of dates) {
    const key = formatDate(date, timeZone);
    const entry = byDay.get(key);
    if (entry) {
      entry.count += 1;
      entry.first = Math.min(entry.first, date.getTime());
    } else byDay.set(key, { count: 1, first: date.getTime() });
  }
  let best: { day: string; count: number; first: number } | null = null;
  for (const [day, entry] of byDay) {
    if (!best || entry.count > best.count || (entry.count === best.count && entry.first < best.first)) best = { day, ...entry };
  }
  return best ? { day: best.day, count: best.count } : null;
}

/** Groups arrival times into 15, 30 or 60 minute windows (longer for long days), up to 16 columns. */
export function arrivalWindows(times: Date[], timeZone: string) {
  if (times.length === 0) return null;
  const sorted = [...times].sort((a, b) => a.getTime() - b.getTime());
  const first = sorted[0]!.getTime();
  const last = sorted[sorted.length - 1]!.getTime();
  const minutes = [15, 30, 60, 120, 240].find((size) => (last - first) / 60_000 / size < 16) ?? 480;
  const size = minutes * 60_000;
  const start = Math.floor(first / size) * size;
  const count = Math.floor((last - start) / size) + 1;
  const columns = Array.from({ length: count }, (_, index) => ({ start: new Date(start + index * size), count: 0 }));
  for (const time of sorted) columns[Math.floor((time.getTime() - start) / size)]!.count += 1;
  const peak = columns.reduce((best, column) => (column.count > best.count ? column : best), columns[0]!);
  return {
    minutes,
    columns: columns.map((column) => ({ label: formatTime(column.start, timeZone), count: column.count })),
    peak: { label: formatTimeRange(peak.start, new Date(peak.start.getTime() + size), timeZone, { withZone: false }), count: peak.count },
    first: sorted[0]!,
  };
}

export type ArrivalWindows = NonNullable<ReturnType<typeof arrivalWindows>>;

/** How guests were checked in, each counted once by the device that last checked them in. */
export type CheckInSourceCounts = { organiser: number; offline: number; station: number };

/** The source rows a check-in can carry, folded into the three groups organisers recognise. */
export function foldCheckInSources(rows: Array<{ source: string | null; count: number }>): CheckInSourceCounts {
  const result: CheckInSourceCounts = { organiser: 0, offline: 0, station: 0 };
  for (const row of rows) {
    if (row.source === "venue-station") result.station += row.count;
    else if (row.source === "offline-sync") result.offline += row.count;
    else result.organiser += row.count;
  }
  return result;
}

export type ChoiceField = { id: string; label: string; type: string; options: unknown };
/** Answer rows already counted by the database: one row per field and value. */
export type ChoiceValueCount = { fieldId: string; valueText: string | null; valueBool: boolean | null; count: number };
export type ChoiceSummary = {
  id: string;
  label: string;
  type: string;
  /** People who answered the question. */
  answered: number;
  /** Per-option counts in the form's order; typed-in "Other" answers are one count, never shown. */
  choices: Array<{ label: string; count: number }>;
  /** What each bar is measured against: people who answered, or picks for one-answer questions. */
  whole: number;
};

const CHOICE_TYPES = new Set(["SELECT", "RADIO", "MULTI_SELECT", "CHECKBOX"]);

function stringOptions(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((option): option is string => typeof option === "string" && option.trim().length > 0) : [];
}

/**
 * Choice questions reduced to per-option counts, the same rules as the PDF
 * report: anything typed in ("Other") is counted, never copied, so a written
 * answer cannot leak through the Analytics tab. Questions nobody answered and
 * free-text, number, date, email and phone questions are left out.
 */
export function summariseChoiceCounts(fields: ChoiceField[], rows: ChoiceValueCount[], answeredByField: ReadonlyMap<string, number>): ChoiceSummary[] {
  const summaries: ChoiceSummary[] = [];
  for (const field of fields) {
    if (!CHOICE_TYPES.has(field.type)) continue;
    const answered = answeredByField.get(field.id) ?? 0;
    if (answered === 0) continue;
    const own = rows.filter((row) => row.fieldId === field.id);
    let choices: ChoiceSummary["choices"];
    if (field.type === "CHECKBOX") {
      const count = (value: boolean) => own.filter((row) => row.valueBool === value).reduce((sum, row) => sum + row.count, 0);
      choices = [
        { label: "Yes", count: count(true) },
        { label: "No", count: count(false) },
      ];
    } else {
      const counts = new Map(stringOptions(field.options).map((option) => [option, 0]));
      let other = 0;
      for (const row of own) {
        const value = (row.valueText ?? "").trim();
        if (!value) continue;
        if (counts.has(value)) counts.set(value, counts.get(value)! + row.count);
        else other += row.count;
      }
      choices = [...counts].map(([label, count]) => ({ label, count }));
      if (other > 0) choices.push({ label: "Other", count: other });
    }
    const picks = choices.reduce((sum, choice) => sum + choice.count, 0);
    summaries.push({ id: field.id, label: field.label, type: field.type, answered, choices, whole: field.type === "MULTI_SELECT" ? answered : picks });
  }
  return summaries;
}

export type AttendanceOutcome = {
  coming: number;
  notComing: number;
  noReply: number;
  /** Of those who said yes, how many were checked in. */
  comingCheckedIn: number;
  /** Of those who never replied, how many were checked in. */
  noReplyCheckedIn: number;
};

/**
 * One sentence comparing "Are you still coming?" replies with the door, e.g.
 * "38 of 40 who said yes were checked in (95%)." Null before anyone is
 * checked in, because the comparison means nothing yet.
 */
export function attendanceOutcomeSentence(outcome: AttendanceOutcome, checkInStarted: boolean): string | null {
  if (!checkInStarted || outcome.coming === 0) return null;
  const percent = percentOf(outcome.comingCheckedIn, outcome.coming);
  return `${outcome.comingCheckedIn} of ${outcome.coming} who said yes ${outcome.comingCheckedIn === 1 ? "was" : "were"} checked in${percent != null ? ` (${percent}%)` : ""}.`;
}

export type OccurrenceStats = { id: string; start: Date; going: number; waitlisted: number; checkedIn: number };

/** Turnout for one series date, or null before anyone could be checked in. */
export function occurrenceTurnout(row: Pick<OccurrenceStats, "going" | "checkedIn">, ended: boolean): string {
  if (!ended && row.checkedIn === 0) return "—";
  const percent = percentOf(row.checkedIn, row.going);
  return percent == null || row.checkedIn > row.going ? String(row.checkedIn) : `${percent}%`;
}
