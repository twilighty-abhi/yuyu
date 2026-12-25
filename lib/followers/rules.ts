import crypto from "node:crypto";
import { EventStatus, type EventPrivacyType } from "@prisma/client";
import { isListedAudience } from "@/lib/eventVisibility";

/*
 * Pure rules for following an organisation (roadmap 3.3, docs/FOLLOWERS.md),
 * shared by the core, the outbox worker, the dashboard and the tests.
 */

/** Where a follow started. Stored as text; a CHECK in the migration keeps it to these. */
export const FOLLOW_SOURCES = ["organisation_page", "event_page", "registration", "mobile_app"] as const;
export type FollowSource = (typeof FOLLOW_SOURCES)[number];

export function isFollowSource(value: unknown): value is FollowSource {
  return typeof value === "string" && (FOLLOW_SOURCES as readonly string[]).includes(value);
}

/** How long a confirmation link works; the unconfirmed row is deleted after it. */
export const FOLLOW_CONFIRM_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * A repeated request for the same unconfirmed address within this time
 * sends no new email (the earlier link still works), so the form cannot be
 * used to fill someone's inbox.
 */
export const FOLLOW_CONFIRM_RESEND_MS = 10 * 60_000;

const FOLLOW_TOKEN_BYTES = 32;

/** Hex SHA-256 of a raw confirmation token, as stored in `OrganisationFollower.confirmTokenHash`. */
export function hashFollowToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh confirmation token (256 random bits) and the digest to store. Never store or log `raw`. */
export function generateFollowToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(FOLLOW_TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashFollowToken(raw) };
}

/** Shape check before any lookup, so malformed values never reach the database. */
export function isFollowTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Site-relative confirmation page. */
export function followConfirmPath(rawToken: string): string {
  return `/follow/confirm/${encodeURIComponent(rawToken)}`;
}

export type AnnouncementEvent = {
  status: EventStatus;
  privacyType: EventPrivacyType;
  listedPublicly: boolean;
  /** `EventPage.isPublished`; null when the event has no page row. */
  pageReleased: boolean | null;
  endDateTime: Date;
  followersNotifiedAt: Date | null;
};

export type AnnouncementBlock = "not-live" | "not-listed" | "ended" | "already-sent";

/**
 * Why followers can't be told about this event, or null when they can. Only a
 * live, released event with a listed audience (Everyone, or approval with
 * "list it publicly") that has not ended, and only once per event.
 * Invite-only, unlisted approval and hidden-link events never notify.
 */
export function announcementBlock(event: AnnouncementEvent, now = new Date()): AnnouncementBlock | null {
  if (event.followersNotifiedAt) return "already-sent";
  if (event.status !== EventStatus.PUBLISHED || event.pageReleased !== true) return "not-live";
  if (!isListedAudience(event.privacyType, event.listedPublicly)) return "not-listed";
  if (event.endDateTime <= now) return "ended";
  return null;
}

/** Whether a follower email queued earlier may still be delivered: the same rule, ignoring the once-only marker. */
export function announcementStillDeliverable(event: Omit<AnnouncementEvent, "followersNotifiedAt">, now = new Date()): boolean {
  return announcementBlock({ ...event, followersNotifiedAt: null }, now) === null;
}

export const ANNOUNCEMENT_BLOCK_MESSAGES: Record<AnnouncementBlock, string> = {
  "not-live": "Followers can only be told about a live event.",
  "not-listed": "Followers are only told about events listed publicly: invite-only, unlisted and hidden-link events never notify them.",
  ended: "This event has ended.",
  "already-sent": "Followers have already been told about this event.",
};
