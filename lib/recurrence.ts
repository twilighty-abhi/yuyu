import { Frequency, RRule, rrulestr } from "rrule";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { isValidTimeZone } from "@/lib/timeZone";

const DEFAULT_MAX_INSTANCES = 48;
const ABSOLUTE_MAX_INSTANCES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Upper bounds for one expansion. rrule walks period by period from DTSTART
 * and checks UNTIL (and the search window) only on dates that match, so a
 * rule whose parts never match (30 February, a fifth Monday that is also the
 * 1st) would walk every period up to the year 9999, synchronously, stalling
 * every other request on the server. The guard stops the walk after this many
 * periods or this much time, whichever comes first. Real rules need far
 * fewer: a daily rule anchored ten years back needs about 4,000 periods.
 */
const MAX_PERIODS = 50_000;
const MAX_EXPANSION_MS = 250;

/** The frequencies and rule parts the series form accepts. */
const SUPPORTED_FREQUENCIES = new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const WEEKDAY = "(?:MO|TU|WE|TH|FR|SA|SU)";
const BYDAY_PART = new RegExp(`^([+-]?\\d{1,2})?${WEEKDAY}$`);
const WKST_PART = new RegExp(`^${WEEKDAY}$`);

function intList(min: number, max: number, signed: boolean) {
  const shape = signed ? /^[+-]?\d{1,3}$/ : /^\d{1,3}$/;
  return (value: string) =>
    value.split(",").every((part) => {
      if (!shape.test(part)) return false;
      const n = Math.abs(Number(part));
      return n >= min && n <= max;
    });
}

const RULE_PARTS: Record<string, (value: string) => boolean> = {
  FREQ: (value) => SUPPORTED_FREQUENCIES.has(value),
  INTERVAL: (value) => /^\d{1,3}$/.test(value) && Number(value) >= 1,
  COUNT: (value) => /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= ABSOLUTE_MAX_INSTANCES,
  UNTIL: (value) => /^\d{8}(T\d{6}Z?)?$/.test(value),
  BYDAY: (value) => {
    const parts = value.split(",");
    return parts.length <= 7 && parts.every((part) => {
      const match = part.match(BYDAY_PART);
      if (!match) return false;
      if (match[1] === undefined) return true;
      const n = Math.abs(Number(match[1]));
      return n >= 1 && n <= 53;
    });
  },
  BYMONTHDAY: intList(1, 31, true),
  BYMONTH: intList(1, 12, false),
  BYSETPOS: intList(1, 366, true),
  WKST: (value) => WKST_PART.test(value),
};

/**
 * Whether a repeat rule (one RRULE line, with or without `RRULE:`) uses only
 * what Yuyu supports: a daily, weekly, monthly or yearly frequency and the
 * parts INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH, BYSETPOS and WKST,
 * each at most once and in range. Sub-daily frequencies and the rarer parts
 * (BYYEARDAY, BYWEEKNO, BYHOUR, ...) are refused: the form never needs them,
 * and they are how a rule becomes expensive to expand.
 */
export function isSupportedRecurrenceRule(line: string): boolean {
  const body = line.trim().replace(/^RRULE:/i, "");
  if (!body || body.length > 512) return false;
  const seen = new Set<string>();
  for (const part of body.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return false;
    const key = part.slice(0, eq).trim().toUpperCase();
    const value = part.slice(eq + 1).trim().toUpperCase();
    const check = RULE_PARTS[key];
    if (!check || seen.has(key) || !value || !check(value)) return false;
    seen.add(key);
  }
  if (!seen.has("FREQ") || (seen.has("COUNT") && seen.has("UNTIL"))) return false;
  try {
    RRule.parseString(body);
    return true;
  } catch {
    return false;
  }
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds (local wall clock minus UTC). */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = cachedDateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const wholeSeconds = Math.floor(instant / 1000) * 1000;
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - wholeSeconds;
}

/** The wall-clock time in `timeZone` at `instant`, written as a UTC timestamp (rrule's "floating" time). */
export function toWallClockMs(instant: number, timeZone: string): number {
  return instant + zoneOffsetMs(instant, timeZone);
}

/**
 * The instant at which `timeZone` shows the wall-clock time `wallClock`.
 * A repeated local time (autumn) resolves to the first of the two. A time
 * that doesn't exist (the spring-forward gap) is read with the offset in
 * force before the gap, as RFC 5545 specifies, so 02:30 on that day becomes
 * 03:30.
 */
export function fromWallClockMs(wallClock: number, timeZone: string): number {
  const before = zoneOffsetMs(wallClock - DAY_MS, timeZone);
  const after = zoneOffsetMs(wallClock + DAY_MS, timeZone);
  const candidates = [wallClock - before, wallClock - after].filter((instant) => toWallClockMs(instant, timeZone) === wallClock);
  if (candidates.length > 0) return Math.min(...candidates);
  return wallClock - Math.min(before, after);
}

class RecurrenceBudgetExceeded extends Error {}

/**
 * Bound rrule's period walk. rrule reads `options.interval` twice for every
 * period it steps through (the loop check and the date increment), matched or
 * not, so counting those reads counts periods. tests/unit/recurrence-safety
 * times never-matching rules, so an rrule upgrade that stops reading it fails
 * there instead of silently losing the guard.
 */
function guardPeriodWalk(rule: RRule) {
  const options = rule.options as { interval: number };
  const interval = options.interval;
  const startedAt = Date.now();
  let reads = 0;
  Object.defineProperty(options, "interval", {
    configurable: true,
    enumerable: true,
    get() {
      reads += 1;
      if (reads > MAX_PERIODS * 2 || ((reads & 0x3ff) === 0 && Date.now() - startedAt > MAX_EXPANSION_MS)) {
        throw new RecurrenceBudgetExceeded();
      }
      return interval;
    },
  });
}

/**
 * Expand a series' rule (ICS-style `DTSTART` + `RRULE`) into occurrence
 * windows between `from` and `until`, at most `maxInstances` of them.
 *
 * The rule is expanded in the series' own wall-clock time, so a weekly 18:00
 * stays at 18:00 local time across daylight-saving changes; each occurrence is
 * then converted to its real instant in `timeZone`. Returns an empty list for
 * an unparsable or sub-daily rule, and for one too expensive to expand (see
 * MAX_PERIODS).
 */
export function materializeInstances(
  recurrenceIcs: string,
  instanceDurationMs: number,
  opts?: { maxInstances?: number; from?: Date; until?: Date; timeZone?: string },
): { startDateTime: Date; endDateTime: Date }[] {
  const maxInstances = Math.min(ABSOLUTE_MAX_INSTANCES, Math.max(0, Math.floor(opts?.maxInstances ?? DEFAULT_MAX_INSTANCES)));
  const from = opts?.from ?? new Date();
  const until = opts?.until ?? new Date(from.getTime() + 366 * DAY_MS);
  const timeZone = opts?.timeZone && isValidTimeZone(opts.timeZone) ? opts.timeZone : "UTC";
  if (maxInstances === 0 || until < from) return [];
  const windowStart = toWallClockMs(from.getTime(), timeZone) - DAY_MS;
  const windowEnd = toWallClockMs(until.getTime(), timeZone) + DAY_MS;

  let rule: RRule;
  try {
    const parsed = rrulestr(recurrenceIcs);
    if (!(parsed instanceof RRule)) return [];
    const options = parsed.origOptions;
    if (options.freq === undefined || options.freq > Frequency.DAILY || !options.dtstart) return [];
    rule = new RRule({
      ...options,
      tzid: null,
      dtstart: new Date(toWallClockMs(options.dtstart.getTime(), timeZone)),
      // Folding the window end into UNTIL ends the walk at the first date past it.
      until: new Date(Math.min(options.until ? toWallClockMs(options.until.getTime(), timeZone) : windowEnd, windowEnd)),
    });
  } catch {
    return [];
  }

  guardPeriodWalk(rule);
  let wallClockStarts: Date[];
  try {
    // A day of slack on both sides; the exact window is applied to the real instants below.
    wallClockStarts = rule.between(new Date(windowStart), new Date(windowEnd), true, (_date, count) => count < maxInstances + 3);
  } catch (error) {
    if (error instanceof RecurrenceBudgetExceeded) return [];
    throw error;
  }

  const out: { startDateTime: Date; endDateTime: Date }[] = [];
  for (const wallClock of wallClockStarts) {
    const start = fromWallClockMs(wallClock.getTime(), timeZone);
    if (start < from.getTime() || start > until.getTime()) continue;
    out.push({ startDateTime: new Date(start), endDateTime: new Date(start + instanceDurationMs) });
    if (out.length >= maxInstances) break;
  }
  return out;
}

export function buildRecurrenceIcs(dtStart: Date, rruleLine: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = dtStart.getUTCFullYear();
  const m = pad(dtStart.getUTCMonth() + 1);
  const d = pad(dtStart.getUTCDate());
  const hh = pad(dtStart.getUTCHours());
  const mm = pad(dtStart.getUTCMinutes());
  const ss = pad(dtStart.getUTCSeconds());
  const dt = `${y}${m}${d}T${hh}${mm}${ss}Z`;
  const line = rruleLine.trim().startsWith("RRULE:")
    ? rruleLine.trim()
    : `RRULE:${rruleLine.trim()}`;
  return `DTSTART:${dt}\n${line}`;
}
