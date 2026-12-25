import type { EventEntryMode } from "@prisma/client";

/**
 * Walk-in entry rules (docs/EVENT_GROUPS.md, "Walk-in entry", and
 * docs/FEATURES.md, "On-the-spot registration"). Pure and client-safe: the
 * server applies them under the Event row lock; the UI uses them only to
 * show labels early.
 *
 * Grouped events admit walk-ins by scanning a pass. Individual events outside
 * a group admit them at the desk (**Add walk-in**) and through the door
 * registration link. Team events always stay REGISTRATION_ONLY: the settings
 * refuse another mode, switching an event to team registration is refused
 * while it has one, and an event leaving a group goes back to the defaults,
 * so the stored mode is the mode that applies.
 */

export const ENTRY_MODES = ["REGISTRATION_ONLY", "WALK_IN", "BOTH"] as const satisfies readonly EventEntryMode[];

export const ENTRY_MODE_LABELS: Record<EventEntryMode, string> = {
  REGISTRATION_ONLY: "Registration only",
  WALK_IN: "Walk-in only",
  BOTH: "Registration and walk-in",
};

export const MAX_WALK_IN_PLACES = 1_000_000;

export type EntryModeEvent = { eventGroupId: string | null; entryMode: EventEntryMode };

/** The mode that applies (the settings keep it REGISTRATION_ONLY where walk-ins aren't possible). */
export function effectiveEntryMode(event: EntryModeEvent): EventEntryMode {
  return event.entryMode;
}

/** Whether the door may add people who have no registration here (a pass scan in a group; Add walk-in or the door link outside one). */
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

/* ---------- On-the-spot registration outside a group (docs/FEATURES.md) ---------- */

export const WALK_INS_NOT_FOR_TEAMS = "Walk-ins aren't available for team registration. Use individual registration to add people at the door.";

/**
 * Why an event can't take walk-ins, or null when it can. Grouped events can
 * (by pass scan); outside a group only individual (not team) events can.
 */
export function walkInSettingRefusal(event: { eventGroupId: string | null; registrationMode: "INDIVIDUAL" | "TEAM" }): string | null {
  if (event.eventGroupId) return null;
  return event.registrationMode === "TEAM" ? WALK_INS_NOT_FOR_TEAMS : null;
}

/** Add walk-in at the desk and the door registration link: individual events outside a group that take walk-ins. */
export function takesStandaloneWalkIns(event: EntryModeEvent & { registrationMode: "INDIVIDUAL" | "TEAM" }): boolean {
  return !event.eventGroupId && event.registrationMode === "INDIVIDUAL" && allowsWalkIns(event);
}

export const DEFAULT_DOOR_OPENS_MINUTES = 60;
export const MAX_DOOR_OPENS_MINUTES = 1440;

/** The door registration link works from `opensMinutesBefore` before the start until the end. */
export function doorRegistrationWindow(event: { startDateTime: Date; endDateTime: Date }, opensMinutesBefore: number): { opensAt: Date; closesAt: Date } {
  return { opensAt: new Date(event.startDateTime.getTime() - opensMinutesBefore * 60_000), closesAt: event.endDateTime };
}

export type DoorWindowState = "not-yet" | "open" | "ended";

export function doorRegistrationState(event: { startDateTime: Date; endDateTime: Date }, opensMinutesBefore: number, now: Date): DoorWindowState {
  const { opensAt, closesAt } = doorRegistrationWindow(event, opensMinutesBefore);
  if (now.getTime() >= closesAt.getTime()) return "ended";
  return now.getTime() < opensAt.getTime() ? "not-yet" : "open";
}

/** "1 hour", "90 minutes", "the start": how long before the start the link opens. */
export function doorOpensLabel(minutes: number): string {
  if (minutes <= 0) return "at the start";
  if (minutes % 60 === 0) return `${minutes / 60} ${minutes === 60 ? "hour" : "hours"} before the start`;
  return `${minutes} minutes before the start`;
}

/** A question the organiser marked **Ask at the door** (`settings.askAtDoor`). */
export function asksAtDoor(field: { settings?: unknown }): boolean {
  const settings = field.settings;
  return typeof settings === "object" && settings !== null && (settings as { askAtDoor?: unknown }).askAtDoor === true;
}

/** The downloaded door QR's file name, made from the event slug: letters, digits and dashes only. */
export function doorQrFileName(eventSlug: string): string {
  const safe = eventSlug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "event";
  return `${safe}-door-registration-qr.png`;
}
