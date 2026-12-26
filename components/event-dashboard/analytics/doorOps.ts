/**
 * Pure helpers for the door operations section and the "Live now" card of the
 * event Analytics tab (lib/eventDashboard/doorOps.ts loads the counts). Free
 * of Prisma and React so they can be unit-tested. Counts and times only.
 */
/** Check-ins and undos recorded in one clock minute (UTC-truncated). */
export type MinuteCount = { minute: Date; checkIns: number; undos: number };

/** The busiest single minute, by check-ins. Ties keep the earliest minute. */
export function peakMinute(minutes: ReadonlyArray<MinuteCount>): { minute: Date; count: number } | null {
  let best: MinuteCount | null = null;
  for (const row of minutes) {
    if (row.checkIns <= 0) continue;
    if (!best || row.checkIns > best.checkIns || (row.checkIns === best.checkIns && row.minute < best.minute)) best = row;
  }
  return best ? { minute: best.minute, count: best.checkIns } : null;
}

/** Window used for the sustained rate: the busiest stretch of this many consecutive minutes. */
export const SUSTAINED_WINDOW_MINUTES = 5;
const MINUTE_MS = 60_000;

/**
 * The busiest `size`-minute stretch, by check-ins, and its average per
 * minute. Minutes without activity are simply absent from `minutes`, so the
 * window is measured on the clock, not on rows. Ties keep the earliest.
 */
export function sustainedRate(minutes: ReadonlyArray<MinuteCount>, size = SUSTAINED_WINDOW_MINUTES): { start: Date; count: number; perMinute: number } | null {
  const rows = minutes.filter((row) => row.checkIns > 0).sort((a, b) => a.minute.getTime() - b.minute.getTime());
  if (rows.length === 0 || size < 1) return null;
  let best: { start: number; count: number } | null = null;
  let sum = 0;
  let tail = 0;
  for (let head = 0; head < rows.length; head += 1) {
    const end = rows[head]!.minute.getTime();
    sum += rows[head]!.checkIns;
    // Keep only minutes inside (end - size, end].
    while (rows[tail]!.minute.getTime() <= end - size * MINUTE_MS) {
      sum -= rows[tail]!.checkIns;
      tail += 1;
    }
    const start = end - (size - 1) * MINUTE_MS;
    if (!best || sum > best.count) best = { start, count: sum };
  }
  return { start: new Date(best!.start), count: best!.count, perMinute: Math.round((best!.count / size) * 10) / 10 };
}

/**
 * How check-ins were made. Unlike `foldCheckInSources` (metrics.ts, kept for
 * the "How people got in" card and the PDF, which count each guest once by
 * their latest check-in), these count every check-in action, and the Yuyu
 * app is split out from the desk.
 */
export type DoorSource = "desk" | "mobile" | "station" | "offline" | "api";
export type DoorSourceCounts = Record<DoorSource, number>;

export const DOOR_SOURCE_LABELS: Record<DoorSource, { label: string; hint: string }> = {
  desk: { label: "Check-in desk", hint: "Scanned or looked up in the browser" },
  mobile: { label: "Yuyu app", hint: "Scanned or looked up in the mobile app" },
  station: { label: "Door station", hint: "Volunteers with the station link and PIN" },
  offline: { label: "Offline, synced later", hint: "Checked in without a connection" },
  api: { label: "Machine API", hint: "Recorded by a connected system with an API client" },
};

export function foldDoorSources(rows: ReadonlyArray<{ source: string | null; count: number }>): DoorSourceCounts {
  const result: DoorSourceCounts = { desk: 0, mobile: 0, station: 0, offline: 0, api: 0 };
  for (const row of rows) {
    if (row.source === "venue-station") result.station += row.count;
    else if (row.source === "api") result.api += row.count;
    else if (row.source === "offline-sync") result.offline += row.count;
    else if (row.source === "mobile-scan" || row.source === "mobile-manual") result.mobile += row.count;
    else result.desk += row.count;
  }
  return result;
}

/** A per-minute series folded into its headline numbers. */
export function summariseMinutes(minutes: ReadonlyArray<MinuteCount>) {
  let checkIns = 0;
  let undos = 0;
  for (const row of minutes) {
    checkIns += row.checkIns;
    undos += row.undos;
  }
  return { checkIns, undos, peak: peakMinute(minutes), sustained: sustainedRate(minutes) };
}

export type MinuteSummary = ReturnType<typeof summariseMinutes>;

/** Who checked people in, for owners and admins. Station and machine API check-ins have no account. */
export type OperatorRow = { kind: "person" | "station" | "api" | "removed"; label: string; checkIns: number; undos: number };

/** At most this many operators are listed; the rest are summed into one line. */
export const MAX_OPERATORS = 12;

/**
 * Turns per-actor counts into display rows: people by name (never email),
 * every station check-in as one "Door station" row, and actions whose account
 * was since deleted as "Removed account". Busiest first; past `MAX_OPERATORS`
 * people the rest are summed as "N others".
 */
export function operatorRows(
  rows: ReadonlyArray<{ actorUserId: string | null; station: boolean; api?: boolean; name: string | null; checkIns: number; undos: number }>,
): { rows: OperatorRow[]; others: { people: number; checkIns: number; undos: number } | null } {
  const people: OperatorRow[] = [];
  const station: OperatorRow = { kind: "station", label: "Door station", checkIns: 0, undos: 0 };
  const api: OperatorRow = { kind: "api", label: "Machine API", checkIns: 0, undos: 0 };
  const removed: OperatorRow = { kind: "removed", label: "Removed account", checkIns: 0, undos: 0 };
  for (const row of rows) {
    if (row.actorUserId) {
      people.push({ kind: "person", label: row.name?.trim() || "Unnamed account", checkIns: row.checkIns, undos: row.undos });
      continue;
    }
    const target = row.station ? station : row.api ? api : removed;
    target.checkIns += row.checkIns;
    target.undos += row.undos;
  }
  people.sort((a, b) => b.checkIns - a.checkIns || b.undos - a.undos || a.label.localeCompare(b.label));
  const shown = people.slice(0, MAX_OPERATORS);
  const rest = people.slice(MAX_OPERATORS);
  const others = rest.length
    ? { people: rest.length, checkIns: rest.reduce((sum, row) => sum + row.checkIns, 0), undos: rest.reduce((sum, row) => sum + row.undos, 0) }
    : null;
  const extra = [station, api, removed].filter((row) => row.checkIns + row.undos > 0);
  return { rows: [...shown, ...extra], others };
}

/* ---------- Live now ---------- */

/** The card shows from two hours before the start until the end. */
export const LIVE_LEAD_MS = 2 * 60 * 60_000;
/** How often the card asks for fresh counts while the tab is visible. */
export const LIVE_POLL_MS = 15_000;
/** After a 429 the card waits this long before asking again. */
export const LIVE_BACKOFF_MS = 60_000;
/** Open lists returned by the live route, at most. */
export const LIVE_MAX_LISTS = 12;

export function isDoorLive(event: { startDateTime: Date; endDateTime: Date }, now: Date): boolean {
  return now.getTime() >= event.startDateTime.getTime() - LIVE_LEAD_MS && now.getTime() <= event.endDateTime.getTime();
}

/** Whether the card should poll now: visible, online and before the end. */
export function shouldPollLive(input: { visible: boolean; online: boolean; now: number; endsAt: number }): boolean {
  return input.visible && input.online && input.now <= input.endsAt;
}

/**
 * The DTO of `GET /api/events/:eventId/analytics/live`: counts only.
 * `checkedIn` is guests checked in at entry (today's day on events with a
 * check-in each day, then `day` is that day's number), `arrivals*` are
 * check-ins in the last 15 and 60 minutes, and `lists` holds open check-in
 * lists by id (their names stay in the page).
 */
export type LiveDoor = {
  asOf: string;
  going: number;
  checkedIn: number;
  day: number | null;
  arrivalsLast15Minutes: number;
  arrivalsLastHour: number;
  lists: Array<{ id: string; collected: number; eligible: number }>;
};

const LIVE_KEYS = ["asOf", "going", "checkedIn", "day", "arrivalsLast15Minutes", "arrivalsLastHour", "lists"].sort().join();
const LIST_KEYS = ["collected", "eligible", "id"].join();

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000_000;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly checks a live response in the browser (no extra keys, counts
 * only), so a proxy error page or an older server's shape is ignored rather
 * than shown. Kept dependency-free to stay out of the client bundle's way.
 */
export function parseLiveDoor(value: unknown): LiveDoor | null {
  if (!isPlainObject(value) || Object.keys(value).sort().join() !== LIVE_KEYS) return null;
  const { asOf, going, checkedIn, day, arrivalsLast15Minutes, arrivalsLastHour, lists } = value;
  if (typeof asOf !== "string" || asOf.length > 40 || Number.isNaN(Date.parse(asOf))) return null;
  if (!isCount(going) || !isCount(checkedIn) || !isCount(arrivalsLast15Minutes) || !isCount(arrivalsLastHour)) return null;
  if (day !== null && !(isCount(day) && day >= 1 && day <= 366)) return null;
  if (!Array.isArray(lists) || lists.length > LIVE_MAX_LISTS) return null;
  for (const list of lists) {
    if (!isPlainObject(list) || Object.keys(list).sort().join() !== LIST_KEYS) return null;
    if (typeof list.id !== "string" || list.id.length < 1 || list.id.length > 64 || !isCount(list.collected) || !isCount(list.eligible)) return null;
  }
  return value as LiveDoor;
}

/** Check-ins per minute over the last 15 minutes, one decimal. */
export function liveRate(live: Pick<LiveDoor, "arrivalsLast15Minutes">): number {
  return Math.round((live.arrivalsLast15Minutes / 15) * 10) / 10;
}

/** The sentence a screen reader hears when the numbers change. */
export function liveSentence(live: LiveDoor): string {
  const scope = live.day ? `on day ${live.day}` : "so far";
  const arrivals = live.arrivalsLast15Minutes === 1 ? "1 check-in" : `${live.arrivalsLast15Minutes} check-ins`;
  return `${live.checkedIn} checked in ${scope} of ${live.going} going. ${arrivals} in the last 15 minutes.`;
}
