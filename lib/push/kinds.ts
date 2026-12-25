import type { PushCategory } from "@/lib/push/categories";

/*
 * What Yuyu pushes (roadmap 5.4, "What is pushed"; docs/PUSH_NOTIFICATIONS.md).
 * Each kind has one category and a lifetime: a notification the worker could
 * not deliver in time is dropped, because a late "session moved" helps nobody.
 * Pure and client-safe.
 */

export const PUSH_KINDS = {
  /** The person's registration was approved or came off the waitlist. */
  "registration-approved": { category: "essential", ttlMs: 3 * 24 * 60 * 60_000 },
  /** An event the person registered for was cancelled. */
  "event-cancelled": { category: "essential", ttlMs: 2 * 24 * 60 * 60_000 },
  /** An event the person registered for changed its date, time or place. */
  "event-moved": { category: "essential", ttlMs: 2 * 24 * 60 * 60_000 },
  /** A session the person starred moved or is running late (personal agenda, 4.1). */
  "session-moved": { category: "essential", ttlMs: 3 * 60 * 60_000 },
  /** An organiser pressed "Send push" for an event's guests. */
  "event-message": { category: "event_messages", ttlMs: 24 * 60 * 60_000 },
  /** An organisation the person follows announced a new event (3.3). */
  "follower-new-event": { category: "org_announcements", ttlMs: 3 * 24 * 60 * 60_000 },
  /** For organisers: new sign-ups awaiting approval, as an hourly digest. */
  "approval-digest": { category: "organiser", ttlMs: 6 * 60 * 60_000 },
} as const satisfies Record<string, { category: PushCategory; ttlMs: number }>;

export type PushKind = keyof typeof PUSH_KINDS;

export const PUSH_TITLE_MAX = 120;
export const PUSH_BODY_MAX = 300;
/** What an organiser may write in "Send push". */
export const EVENT_PUSH_MESSAGE_MAX = 180;

/** Text cut to a length, on a character boundary, with an ellipsis when cut. */
export function clipPushText(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(text);
  if (characters.length <= max) return text;
  return `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

/**
 * True for a path on this site: one leading slash and no second one or
 * backslash after it, so never an absolute or protocol-relative URL. The
 * database (PushMessage_site_path) and the service worker check the same.
 */
export function isSitePath(value: string): boolean {
  return /^\/([^/\\]|$)/.test(value) && value.length <= 500 && !/[\s\u0000-\u001f]/.test(value);
}
