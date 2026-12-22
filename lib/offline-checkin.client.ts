import type { AttendanceState } from "@/lib/attendanceCheck";
import { isScanCodeShape } from "@/lib/passPaths";

export type OfflineAttendee = {
  rsvpId: string;
  ticketToken: string;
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
  /** Event-group pass QR (docs/EVENT_GROUPS.md). Bearer value: keep only in this offline store. */
  passScanCode?: string | null;
};

/** Rosters saved from this version on carry `passScanCode` for pass registrations. */
export const OFFLINE_ROSTER_VERSION = 2;

export type OfflineRoster = {
  eventId: string;
  generatedAt: string;
  expiresAt: string;
  rows: OfflineAttendee[];
  /** Missing on rosters saved before pass scanning: those can't match pass QR codes. */
  version?: number;
  /**
   * Whether the event is in an event group. Missing on rosters saved before
   * this field existed; those ask for a refresh when a pass QR isn't found.
   */
  isGrouped?: boolean;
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
 * Finds the attendee for a scanned code in an offline roster: an RSVP ticket
 * token first, then an event-group pass scan code. Pure, so it is unit tested.
 */
export function matchOfflineAttendee(roster: Pick<OfflineRoster, "rows" | "version" | "isGrouped">, token: string): OfflineMatch {
  const byTicket = roster.rows.find((row) => row.ticketToken === token);
  if (byTicket) return { kind: "found", attendee: byTicket };
  if (!isScanCodeShape(token)) return { kind: "not-found" };
  const byPass = roster.rows.find((row) => row.passScanCode != null && row.passScanCode === token);
  if (byPass) return { kind: "found", attendee: byPass };
  // Events outside any group never accept pass codes: the same answer as an unknown ticket.
  if (roster.isGrouped === false) return { kind: "not-found" };
  // Saved before pass codes or before `isGrouped`: only a refresh can tell.
  if (roster.isGrouped === undefined || (roster.version ?? 1) < OFFLINE_ROSTER_VERSION) return { kind: "stale-roster" };
  return { kind: "pass-not-in-roster" };
}

export type PendingOfflineCheckIn = {
  id: string;
  eventId: string;
  rsvpId: string;
  checkedInAt: string;
  force: boolean;
};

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
