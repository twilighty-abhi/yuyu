import type { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, RegistrationMode } from "@prisma/client";

/*
 * Event-group rules shared by the server (lib/core/eventGroups.ts,
 * app/actions/event.ts) and the organiser screens. Client-safe: no server
 * imports. See docs/EVENT_GROUPS.md.
 */

/** Limits enforced here and by CHECK constraints on "EventGroup". */
/** Legacy "Me and others" limit (no longer offered for new bookings). */
export const GROUP_MAX_PEOPLE_LIMIT = 20;
/** Children one parent may register with them (events and groups; CHECK constraints too). */
export const MAX_CHILDREN_LIMIT = 10;
export const DEFAULT_MAX_CHILDREN = 3;
export const GROUP_MINOR_AGE_MIN = 1;
export const GROUP_MINOR_AGE_MAX = 25;
/** Defaults for a new group: everything off, so a group behaves like a simple shared sign-up. */
export const GROUP_SETTING_DEFAULTS = {
  allowChildren: false,
  maxChildrenPerRegistration: 3,
  collectMinorDetails: false,
  minorAgeLimit: 18,
  activitiesNeedMainEntry: false,
} as const;
export const MAX_EVENTS_PER_GROUP = 200;
export const MAX_GROUP_QUESTIONS = 100;

export const GROUP_ROLE_LABELS: Record<EventGroupRole, string> = {
  MAIN_ENTRY: "Main entry",
  ACTIVITY: "Activity",
};

export const GROUP_ROLE_DESCRIPTIONS: Record<EventGroupRole, string> = {
  MAIN_ENTRY: "A day or gate that everyone enters through",
  ACTIVITY: "A workshop, talk, session or contest inside the group",
};

export const QUESTION_SCOPE_LABELS: Record<GroupQuestionScope, string> = {
  PERSON: "Each person",
  BOOKING: "Once per booking",
};

/** Only individual events that anyone with the link can register for may join a group. */
export function isGroupCompatible(event: { privacyType: EventPrivacyType; registrationMode: RegistrationMode }): boolean {
  return event.registrationMode === "INDIVIDUAL" && (event.privacyType === "PUBLIC" || event.privacyType === "HIDDEN_LINK");
}

export type GroupCandidate = {
  privacyType: EventPrivacyType;
  registrationMode: RegistrationMode;
  status: EventStatus;
  endDateTime: Date;
  eventGroupId: string | null;
  /** Registrations other than crew tickets (crew never use places). */
  registrations: number;
  /** Questions on the event's own registration form. */
  questions: number;
};

/**
 * Why an event can't join a group, as a message for organisers, or null when
 * it can. The server re-checks this under the Event row lock.
 */
export function groupIneligibility(event: GroupCandidate, now: Date = new Date()): string | null {
  if (event.eventGroupId) return "It is already in an event group.";
  if (event.status === "CANCELLED") return "It is cancelled.";
  if (event.endDateTime <= now) return "It has already ended.";
  if (event.registrationMode !== "INDIVIDUAL") return "It uses team registration.";
  if (event.privacyType === "INVITE_ONLY") return "It is invite-only.";
  if (event.privacyType === "APPROVAL_REQUIRED") return "It needs approval to register.";
  if (event.registrations > 0) return "People have already registered for it.";
  if (event.questions > 0) return "It has its own registration questions. Questions belong to the group.";
  return null;
}
