import type { RsvpStatus } from "@prisma/client";
import type { AttendanceState } from "@/lib/attendanceCheck";
import { gateCheckInForStatus } from "@/lib/checkIn";
import { isScanCodeShape, isTicketScanCodeShape } from "@/lib/passPaths";
import { operatingDayOf, type CheckInDay } from "@/lib/checkInDays";

export type OfflineAttendee = {
  rsvpId: string;
  /**
   * Roster version 5: SHA-256 (hex) of the ticket token and of the pass QR.
   * Scans are hashed (`hashOfflineCode`) and matched against these, so the
   * device never stores the bearer tokens themselves (docs/SECURITY.md).
   * Version 6 adds `scanCodeHash`, the hash of the registration's check-in
   * code (what a ticket QR holds now); `ticketTokenHash` still matches QR
   * codes issued before check-in codes existed.
   */
  scanCodeHash?: string;
  ticketTokenHash?: string;
  passScanCodeHash?: string | null;
  /** Rosters saved before version 5 only (they expire within 24 hours). Bearer value. */
  ticketToken?: string;
  displayName: string;
  email: string | null;
  status: string;
  checkedInAt: string | null;
  // Older rosters stored on a shared device do not have these fields yet.
  checkInDetails?: Array<{ label: string; value: string }>;
  registrationDetails?: Array<{ key: string; label: string; value: string }>;
  /** TEAM events: the attendee's team name. */
  teamName?: string | null;
  /** Attendance confirmation reply badge; null when never asked. */
  attendance?: AttendanceState | null;
  /** Event-group pass QR (docs/EVENT_GROUPS.md), on rosters saved before version 5 only. Bearer value. */
  passScanCode?: string | null;
  /**
   * Per-day check-in (docs/DAILY_CHECK_IN.md): check-in time per event day
   * (`YYYY-MM-DD`). On those rosters `checkedInAt` is the roster day's only.
   */
  dayCheckIns?: Record<string, string>;
  /**
   * Pass registrations (roster version 4): an opaque value shared by everyone
   * in one booking, never the booking id. Rows without it have no companions.
   */
  bookingKey?: string;
};

/**
 * 2: rows carry `passScanCode` for pass registrations.
 * 3: rosters of events with per-day check-in carry their days and per-day check-ins.
 * 4: pass registrations carry `bookingKey`, for "Check in all" offline.
 * 5: rows carry SHA-256 hashes of the ticket token and pass QR, never the codes.
 * 6: rows carry `scanCodeHash`, the hash of the ticket's check-in code.
 */
export const OFFLINE_ROSTER_VERSION = 6;
/** The first roster version whose rows carry the hash of the ticket's check-in code. */
const TICKET_SCAN_CODE_ROSTER_VERSION = 6;
/** The first roster version whose rows carry pass scan codes. */
const PASS_CODE_ROSTER_VERSION = 2;

export type OfflineRoster = {
  eventId: string;
  generatedAt: string;
  expiresAt: string;
  rows: OfflineAttendee[];
  /** Missing on rosters saved before pass scanning: those can't match pass QR codes. */
  version?: number;
  /** Per-day check-in only (docs/DAILY_CHECK_IN.md); absent for other events and older rosters. */
  dailyCheckIn?: true;
  checkInDays?: CheckInDay[];
  /** The day `rows[].checkedInAt` describes ("today" when the roster was downloaded). */
  rosterDay?: string;
  timezone?: string;
  checkInDayStartMinute?: number;
  /**
   * Whether the event is in an event group. Missing on rosters saved before
   * this field existed; those ask for a refresh when a pass QR isn't found.
   */
  isGrouped?: boolean;
  /**
   * The event takes walk-ins (docs/EVENT_GROUPS.md, "Walk-in entry"). Walk-ins
   * need a connection and are never queued; offline the desk says so.
   */
  walkIns?: boolean;
};

export type OfflineMatch =
  | { kind: "found"; attendee: OfflineAttendee }
  /** A pass QR scanned against a roster saved before pass codes were included: refresh it. */
  | { kind: "stale-roster" }
  /**
   * A pass QR of a grouped event that this roster doesn't hold. The roster
   * can't tell this group's passes from others', so the operator checks
   * online, which answers exactly (lib/core/passScan.ts).
   */
  | { kind: "pass-not-in-roster" }
  | { kind: "not-found" };

/**
 * SHA-256 of a scanned code (UTF-8), as lowercase hex: what roster version 5
 * stores instead of ticket tokens and pass QR codes. Web Crypto only exists
 * in secure contexts (HTTPS or localhost); elsewhere this answers null and
 * only rosters saved before version 5 can match.
 */
export async function hashOfflineCode(code: string): Promise<string | null> {
  if (!code || typeof crypto === "undefined" || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The badge QR for an offline result: the check-in code or pass code this
 * scan carried (the roster holds no codes since version 5), or a
 * pre-version-5 roster's own pass code. Null for a person picked from
 * search, and for a scan of an older QR that held the ticket token: a badge
 * never carries the ticket token (docs/SECURITY.md, "Ticket check-in
 * codes"), so that badge is printed once the desk is online again.
 */
export function offlineBadgeQr(attendee: Pick<OfflineAttendee, "passScanCode">, scanned: string | null): string | null {
  return attendee.passScanCode ?? (scanned && isScanCodeShape(scanned) ? scanned : null);
}

/**
 * Finds the attendee for a scanned code in an offline roster: a ticket's
 * check-in code or (older QR codes) its ticket token first, then an
 * event-group pass scan code. `tokenHash` is
 * `hashOfflineCode(token)`; rows saved before version 5 match the raw code.
 * Pure, so it is unit tested.
 */
export function matchOfflineAttendee(roster: Pick<OfflineRoster, "rows" | "version" | "isGrouped">, token: string, tokenHash: string | null = null): OfflineMatch {
  if (!token) return { kind: "not-found" };
  const byTicket = roster.rows.find((row) => (tokenHash != null && (row.scanCodeHash === tokenHash || row.ticketTokenHash === tokenHash)) || (row.ticketToken != null && row.ticketToken === token));
  if (byTicket) return { kind: "found", attendee: byTicket };
  if (!isScanCodeShape(token)) return { kind: "not-found" };
  // A ticket's check-in code is never a pass: unknown here, unless the roster predates these codes.
  if (isTicketScanCodeShape(token)) return (roster.version ?? 1) < TICKET_SCAN_CODE_ROSTER_VERSION ? { kind: "stale-roster" } : { kind: "not-found" };
  const byPass = roster.rows.find((row) => (tokenHash != null && row.passScanCodeHash != null && row.passScanCodeHash === tokenHash) || (row.passScanCode != null && row.passScanCode === token));
  if (byPass) return { kind: "found", attendee: byPass };
  // Events outside any group never accept pass codes: the same answer as an unknown ticket.
  if (roster.isGrouped === false) return { kind: "not-found" };
  // Saved before pass codes or before `isGrouped`: only a refresh can tell.
  if (roster.isGrouped === undefined || (roster.version ?? 1) < PASS_CODE_ROSTER_VERSION) return { kind: "stale-roster" };
  return { kind: "pass-not-in-roster" };
}

/* ---------- Check in a whole booking offline (docs/EVENT_GROUPS.md) ---------- */

export type OfflineBookingCompanion = { rsvpId: string; displayName: string; status: RsvpStatus; alreadyCheckedIn: boolean };

/**
 * "Also in this booking" from the saved roster: the others with the same
 * booking key, with whether this device knows they are checked in for `day`.
 * Empty for ordinary registrations and for rosters saved before version 4.
 */
export function offlineBookingCompanions(
  roster: Pick<OfflineRoster, "rows">,
  attendee: Pick<OfflineAttendee, "rsvpId" | "bookingKey">,
  day: CheckInDay | string | null,
): OfflineBookingCompanion[] {
  if (!attendee.bookingKey) return [];
  return roster.rows
    .filter((row) => row.bookingKey === attendee.bookingKey && row.rsvpId !== attendee.rsvpId)
    .map((row) => ({ rsvpId: row.rsvpId, displayName: row.displayName, status: row.status as RsvpStatus, alreadyCheckedIn: Boolean(offlineCheckedInAt(row, day)) }));
}

export type OfflineBookingPlanEntry = { attendee: OfflineAttendee; outcome: "queue" | "already" | "skipped"; reason?: string };

/**
 * What "Check in all" does offline, scanned person first: queue each
 * confirmed person not yet checked in or queued for `day`; report those
 * already in; skip anyone not confirmed (never an override), as the desk
 * does online. Each queued person syncs as an ordinary offline check-in.
 */
export function planOfflineBookingCheckIn(
  roster: Pick<OfflineRoster, "rows">,
  attendee: OfflineAttendee,
  queue: readonly Pick<PendingOfflineCheckIn, "rsvpId" | "day">[],
  day: CheckInDay | string | null,
): OfflineBookingPlanEntry[] {
  const companions = new Set(offlineBookingCompanions(roster, attendee, day).map((person) => person.rsvpId));
  const people = [attendee, ...roster.rows.filter((row) => companions.has(row.rsvpId))];
  return people.map((person) => {
    const gate = gateCheckInForStatus(person.status as RsvpStatus, false);
    if (!gate.ok) return { attendee: person, outcome: "skipped", reason: gate.reason };
    if (offlineCheckedInAt(person, day) || isQueuedOffline(queue, person.rsvpId, day)) return { attendee: person, outcome: "already" };
    return { attendee: person, outcome: "queue" };
  });
}

export type PendingOfflineCheckIn = {
  id: string;
  eventId: string;
  rsvpId: string;
  checkedInAt: string;
  force: boolean;
  /**
   * Per-day check-in: the day chosen when scanning. Items queued before the
   * event used per-day check-in have none; the server then uses the day the
   * scan time falls on.
   */
  day?: string;
};

/* ---------- Per-day check-in (docs/DAILY_CHECK_IN.md) ---------- */

/**
 * Whether a saved roster can't be trusted for this event's check-in mode and
 * must be downloaded again: the event now checks in per day but the roster
 * predates that (so its `checkedInAt` may be another day's), or the other way
 * round. The desk shows "Download the roster again" when this is true.
 */
export function offlineRosterNeedsRefresh(roster: Pick<OfflineRoster, "dailyCheckIn" | "checkInDays"> | undefined, event: { dailyCheckIn: boolean }): boolean {
  if (!roster) return false;
  const rosterIsDaily = roster.dailyCheckIn === true && Array.isArray(roster.checkInDays) && roster.checkInDays.length > 0;
  return event.dailyCheckIn !== rosterIsDaily;
}

/**
 * The event day an offline scan counts for: today in the event's time zone
 * (from the roster), clamped to the event's days like the server does.
 * Null for rosters without per-day check-in.
 */
export function offlineRosterDay(roster: Pick<OfflineRoster, "dailyCheckIn" | "checkInDays" | "timezone" | "checkInDayStartMinute">, now: Date = new Date()): CheckInDay | null {
  const days = roster.dailyCheckIn ? roster.checkInDays : undefined;
  if (!days || days.length === 0 || !roster.timezone) return null;
  const today = operatingDayOf(now, roster.timezone, roster.checkInDayStartMinute);
  if (today <= days[0]!.date) return days[0]!;
  return days.find((day) => day.date === today) ?? days[days.length - 1]!;
}

/** When the attendee checked in for `day` (or at all, without per-day check-in), as far as this device knows. */
export function offlineCheckedInAt(attendee: Pick<OfflineAttendee, "checkedInAt" | "dayCheckIns">, day: CheckInDay | string | null): string | null {
  if (!day) return attendee.checkedInAt;
  const date = typeof day === "string" ? day : day.date;
  return attendee.dayCheckIns?.[date] ?? null;
}

/** The roster after a local check-in, for `day` on per-day rosters. Pure. */
export function markOfflineCheckIn(roster: OfflineRoster, rsvpId: string, checkedInAt: string, day: CheckInDay | string | null): OfflineRoster {
  const date = day ? (typeof day === "string" ? day : day.date) : null;
  return {
    ...roster,
    rows: roster.rows.map((row) => {
      if (row.rsvpId !== rsvpId) return row;
      if (!date) return { ...row, checkedInAt };
      return { ...row, dayCheckIns: { ...(row.dayCheckIns ?? {}), [date]: checkedInAt }, ...(date === roster.rosterDay ? { checkedInAt } : {}) };
    }),
  };
}

/** Whether this person is already queued for this day (or at all, without per-day check-in). */
export function isQueuedOffline(queue: readonly Pick<PendingOfflineCheckIn, "rsvpId" | "day">[], rsvpId: string, day: CheckInDay | string | null): boolean {
  const date = day ? (typeof day === "string" ? day : day.date) : undefined;
  return queue.some((item) => item.rsvpId === rsvpId && (date === undefined || item.day === undefined || item.day === date));
}

/** The sync request entries for queued items; `day` only when one was recorded. */
export function offlineSyncEntries(items: readonly PendingOfflineCheckIn[]) {
  return items.map(({ id, rsvpId, checkedInAt, force, day }) => ({ rsvpId, clientMutationId: id, checkedInAt, force, ...(day ? { day } : {}) }));
}

/**
 * What the desk tells the operator about failed sync items, with each
 * reason (and the guest's name from the saved list when there is one), or
 * null when nothing needs attention. Items over the sync allowance
 * (`waitingError`) are left out: they sync again a minute later.
 */
export function offlineSyncAttentionMessage(
  failed: readonly { rsvpId: string; error: string }[],
  names: ReadonlyMap<string, string>,
  waitingError: string,
): string | null {
  const attention = failed.filter((item) => item.error !== waitingError);
  if (attention.length === 0) return null;
  if (attention.length === 1) {
    const [item] = attention;
    const name = names.get(item!.rsvpId);
    return `${name ? `${name}: ` : "1 check-in needs attention. "}${item!.error}`;
  }
  const byReason = new Map<string, number>();
  for (const item of attention) byReason.set(item.error, (byReason.get(item.error) ?? 0) + 1);
  return `${attention.length} check-ins need attention. ${[...byReason].map(([reason, count]) => (count > 1 ? `${reason} (${count})` : reason)).join(" ")}`;
}

/**
 * The queued items a sync finished (synced or already checked in, or
 * refused for good because the check-in was undone after the scan). Servers
 * that report `completedMutationIds` are matched per item, so a person queued
 * for two days is cleared day by day; otherwise by person, as before.
 */
export function completedOfflineQueueIds(
  items: readonly Pick<PendingOfflineCheckIn, "id" | "rsvpId">[],
  result: { syncedIds: string[]; alreadyCheckedInIds: string[]; completedMutationIds?: string[] },
): string[] {
  if (result.completedMutationIds) {
    const done = new Set(result.completedMutationIds);
    return items.filter((item) => done.has(item.id)).map((item) => item.id);
  }
  const done = new Set([...result.syncedIds, ...result.alreadyCheckedInIds]);
  return items.filter((item) => done.has(item.rsvpId)).map((item) => item.id);
}

const DB_NAME = "yuyu-offline-checkin";
const DB_VERSION = 1;
const ROSTER_STORE = "rosters";
const QUEUE_STORE = "queue";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ROSTER_STORE)) db.createObjectStore(ROSTER_STORE, { keyPath: "eventId" });
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        const store = db.createObjectStore(QUEUE_STORE, { keyPath: "id" });
        store.createIndex("eventId", "eventId", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

async function runTransaction<T>(storeName: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = run(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

export function saveOfflineRoster(roster: OfflineRoster) {
  return runTransaction(ROSTER_STORE, "readwrite", (store) => store.put(roster));
}

export function getOfflineRoster(eventId: string) {
  return runTransaction<OfflineRoster | undefined>(ROSTER_STORE, "readonly", (store) => store.get(eventId)).then(async (roster) => {
    if (roster && new Date(roster.expiresAt).getTime() <= Date.now()) {
      await removeOfflineRoster(eventId);
      return undefined;
    }
    return roster;
  });
}

export function queueOfflineCheckIn(checkIn: Omit<PendingOfflineCheckIn, "id">) {
  const item: PendingOfflineCheckIn = { ...checkIn, id: crypto.randomUUID() };
  return runTransaction(QUEUE_STORE, "readwrite", (store) => store.put(item));
}

export async function getPendingOfflineCheckIns(eventId: string): Promise<PendingOfflineCheckIn[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(QUEUE_STORE, "readonly");
    const request = transaction.objectStore(QUEUE_STORE).index("eventId").getAll(eventId);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

export async function removeQueuedOfflineCheckIns(ids: string[]) {
  if (ids.length === 0) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(QUEUE_STORE, "readwrite");
    const store = transaction.objectStore(QUEUE_STORE);
    ids.forEach((id) => store.delete(id));
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

export function removeOfflineRoster(eventId: string) {
  return runTransaction(ROSTER_STORE, "readwrite", (store) => store.delete(eventId));
}

/**
 * Deletes every saved roster whose 24-hour lifetime has passed, not only the
 * one being opened. Runs when a check-in desk loads.
 */
export async function purgeExpiredOfflineRosters(now: number = Date.now()): Promise<void> {
  const rosters = await runTransaction<OfflineRoster[]>(ROSTER_STORE, "readonly", (store) => store.getAll() as IDBRequest<OfflineRoster[]>);
  const expired = rosters.filter((roster) => !(new Date(roster.expiresAt).getTime() > now)).map((roster) => roster.eventId);
  for (const eventId of expired) await removeOfflineRoster(eventId);
}

/**
 * Sign-out: removes every saved roster (attendee names, emails, answers) from
 * this browser, so the next person on a shared device can't read them.
 * Queued check-ins hold only registration ids and times; they stay and sync
 * when someone with check-in access for that event signs in. Never throws:
 * signing out must not depend on IndexedDB.
 */
export async function clearOfflineCheckInRosters(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    await runTransaction(ROSTER_STORE, "readwrite", (store) => store.clear());
  } catch {
    // Private browsing or storage disabled: nothing was saved.
  }
}
