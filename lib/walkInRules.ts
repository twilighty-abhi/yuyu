import type { EventEntryMode } from "@prisma/client";

/**
 * Walk-in entry rules (docs/EVENT_GROUPS.md, "Walk-in entry"). Pure and
 * client-safe: the server applies them under the Event row lock; the UI uses
 * them only to show labels early.
 *
 * Entry modes apply only to events in an event group, because walk-ins are
 * admitted by scanning a pass and passes exist only in groups. An event
 * outside a group is always REGISTRATION_ONLY, whatever its stored mode.
 */

export const ENTRY_MODES = ["REGISTRATION_ONLY", "WALK_IN", "BOTH"] as const satisfies readonly EventEntryMode[];

export const ENTRY_MODE_LABELS: Record<EventEntryMode, string> = {
  REGISTRATION_ONLY: "Registration only",
  WALK_IN: "Walk-in only",
  BOTH: "Registration and walk-in",
};

export const MAX_WALK_IN_PLACES = 1_000_000;

export type EntryModeEvent = { eventGroupId: string | null; entryMode: EventEntryMode };

/** The mode that actually applies: REGISTRATION_ONLY outside a group. */
export function effectiveEntryMode(event: EntryModeEvent): EventEntryMode {
  return event.eventGroupId ? event.entryMode : "REGISTRATION_ONLY";
}

/** Whether a scan may add a pass holder who has no registration here. */
export function allowsWalkIns(event: EntryModeEvent): boolean {
  const mode = effectiveEntryMode(event);
  return mode === "WALK_IN" || mode === "BOTH";
}

/** Whether people can register online (WALK_IN events need no registration). */
export function takesOnlineRegistration(event: EntryModeEvent): boolean {
  return effectiveEntryMode(event) !== "WALK_IN";
}

export type PlacesEvent = EntryModeEvent & { capacity: number | null; walkInPlaces: number | null };

/**
 * The most confirmed online (not walk-in) registrations the event takes:
 * `capacity - walkInPlaces` for BOTH, else the capacity. Null is unlimited.
 */
export function onlinePlaceLimit(event: PlacesEvent): number | null {
  if (event.capacity == null) return null;
  if (effectiveEntryMode(event) === "BOTH" && event.walkInPlaces) return Math.max(0, event.capacity - event.walkInPlaces);
  return event.capacity;
}

/**
 * Whether an online registration must wait: the event is full, or for BOTH
 * the online registrations have used every place not held for the door.
 * `confirmed` counts every confirmed place; `confirmedOnline` excludes walk-ins.
 */
export function onlineRegistrationFull(event: PlacesEvent, counts: { confirmed: number; confirmedOnline: number }): boolean {
  if (event.capacity == null) return false;
  if (counts.confirmed >= event.capacity) return true;
  const limit = onlinePlaceLimit(event);
  return limit != null && counts.confirmedOnline >= limit;
}

/** Online places left for the public group page, or null when unlimited. */
export function onlinePlacesLeft(event: PlacesEvent, counts: { confirmed: number; confirmedOnline: number }): number | null {
  if (event.capacity == null) return null;
  const limit = onlinePlaceLimit(event)!;
  return Math.max(0, Math.min(event.capacity - counts.confirmed, limit - counts.confirmedOnline));
}

/** Walk-ins use any free place up to the capacity. */
export function walkInRoom(event: { capacity: number | null }, confirmed: number): boolean {
  return event.capacity == null || confirmed < event.capacity;
}

/** "18 of 20 places taken", or "18 in" when the event has no capacity. */
export function placesTakenLabel(taken: number, capacity: number | null): string {
  return capacity == null ? `${taken} in` : `${taken} of ${capacity} places taken`;
}

/** The "Full" answer for a walk-in scan, with the count. */
export function walkInFullMessage(taken: number, capacity: number | null): string {
  return `Full: ${placesTakenLabel(taken, capacity)}.`;
}
