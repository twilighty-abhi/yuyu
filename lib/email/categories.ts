/*
 * Email categories (docs/EMAIL_PREFERENCES.md). Every outbox kind belongs to
 * exactly one category, and the category decides whether a recipient can opt
 * out of it. Pure and client-safe: the worker, the preferences page and the
 * tests share it. A unit test fails when a kind the outbox queues or delivers
 * is missing here, so a new email kind cannot ship without a category.
 *
 * - `essential`: mail the person needs or asked for (sign-in, password reset,
 *   verification, tickets, registration status, links they requested, tests
 *   an organiser sends to themselves). Never opt-out-able, never carries an
 *   unsubscribe link or header.
 * - `event_messages`: what an organiser sends to an event's audience
 *   (broadcasts, invitations, "are you still coming?", results). Opt-out per
 *   event or for the whole organisation.
 *   A broadcast the organiser marks as an essential notice (cancelled, or a
 *   new date, time or venue; `EventBroadcast.essentialNotice`) is delivered
 *   as essential mail instead; see lib/outbox.ts.
 * - `org_announcements`: news from an organisation someone follows (roadmap
 *   item 3.3, docs/FOLLOWERS.md): `follower-new-event`. Opt-out per
 *   organisation only, and opting out ends the follow.
 */

export const EMAIL_CATEGORIES = ["essential", "event_messages", "org_announcements"] as const;
export type EmailCategory = (typeof EMAIL_CATEGORIES)[number];

/** The categories a recipient can opt out of; the only values `EmailPreference.category` may hold. */
export const OPT_OUT_CATEGORIES = ["event_messages", "org_announcements"] as const;
export type OptOutCategory = (typeof OPT_OUT_CATEGORIES)[number];

/** Categories whose opt-outs apply to a whole organisation only (no per-event scope). */
export const ORGANISATION_WIDE_CATEGORIES: readonly OptOutCategory[] = ["org_announcements"];

/**
 * Every outbox kind and its category. Add a new kind here in the same change
 * that queues it (and to `BULK_OUTBOX_KINDS` / `OUTBOX_KINDS_ADDED_AFTER_1_1`
 * in lib/outbox.ts where they apply).
 */
export const OUTBOX_KIND_CATEGORIES = {
  // Registration and tickets: the person's own registration.
  "rsvp-confirmation": "essential",
  "rsvp-status": "essential",
  "registration-sign-in": "essential",
  "group-booking": "essential",
  "team-created": "essential",
  "team-member-added": "essential",
  // Receipts and links the person asked for.
  "submission-received": "essential",
  "submission-link": "essential",
  "proposal-received": "essential",
  // Call-for-speakers decisions (Send decisions): the answer to the person's own proposal.
  "proposal-accepted": "essential",
  "proposal-waitlisted": "essential",
  "proposal-rejected": "essential",
  "feedback-certificate": "essential",
  // The confirmation link for a follow the person asked for (double opt-in).
  "follower-confirm": "essential",
  // Account mail.
  "password-reset": "essential",
  "email-verification": "essential",
  "mfa-lockout-notice": "essential",
  "collaborator-invite": "essential",
  // Account deletion and email change (lib/accountLifecycleMail.ts).
  "account-deletion-scheduled": "essential",
  "email-change-verification": "essential",
  "email-changed-notice": "essential",
  // The one-hour link a guest without an account asked for at /my-data.
  "guest-data-link": "essential",
  // Told to an organisation's owners and admins when a crew member deletes their account.
  "crew-removed-notice": "essential",
  "member-access-notice": "essential",
  // Notices to an organisation's owners about their own organisation's data.
  "retention-notice": "essential",
  // Tests an organiser sends to their own address.
  "event-broadcast-test": "essential",
  "email-template-test": "essential",
  // Sponsor portal (docs/SPONSOR_PORTAL.md): business mail an organiser
  // presses for one sponsor's contacts, not an audience send. The invite
  // carries the contact's portal link.
  "sponsor-portal-invite": "essential",
  "sponsor-share-kit": "essential",
  // Speaker portal (docs/SPEAKER_PORTAL.md): business mail an organiser
  // presses for one programme speaker. The invite carries the portal link.
  "speaker-portal-invite": "essential",
  "speaker-share-kit": "essential",
  // Sent by an organiser to an event's audience.
  "event-broadcast": "event_messages",
  "event-invite": "event_messages",
  "attendance-check": "event_messages",
  "results-published": "event_messages",
  // Sent by an organiser to an organisation's followers (roadmap 3.3).
  "follower-new-event": "org_announcements",
  // Volunteer shift emails an organiser sends to an event's crew (docs/VOLUNTEER_SHIFTS.md).
  "crew-shift-schedule": "event_messages",
  "crew-shift-change": "event_messages",
} as const satisfies Record<string, EmailCategory>;

export type OutboxKind = keyof typeof OUTBOX_KIND_CATEGORIES;

export const OUTBOX_KINDS = Object.keys(OUTBOX_KIND_CATEGORIES) as OutboxKind[];

export function isOutboxKind(value: unknown): value is OutboxKind {
  return typeof value === "string" && Object.hasOwn(OUTBOX_KIND_CATEGORIES, value);
}

/** The category of an outbox kind, or null for a kind this release does not know. */
export function emailCategoryOf(kind: string): EmailCategory | null {
  return isOutboxKind(kind) ? OUTBOX_KIND_CATEGORIES[kind] : null;
}

export function isOptOutCategory(value: unknown): value is OptOutCategory {
  return typeof value === "string" && (OPT_OUT_CATEGORIES as readonly string[]).includes(value);
}

/** Whether a recipient can opt out of this kind (and so it carries unsubscribe links and headers). */
export function isOptOutKind(kind: string): boolean {
  return isOptOutCategory(emailCategoryOf(kind));
}
