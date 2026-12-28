import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  sendAccountDeletionScheduledEmail,
  sendCrewRemovedNoticeEmail,
  sendEmailChangedNoticeEmail,
  sendEmailChangeVerificationEmail,
  sendGuestDataLinkEmail,
  sendMemberAccessNoticeEmail,
} from "@/lib/email/accountLifecycle";
import { guestDataIdentifier } from "@/lib/guestData/rules";

/*
 * Outbox kinds for account deletion and email change (docs/ACCOUNT_DELETION.md),
 * and the link a guest without an account asks for at /my-data, kept out of
 * lib/outbox.ts except for one delivery branch. Every payload is re-checked
 * at delivery against the current account or link, so an email the person
 * no longer needs (they kept their account, confirmed or cancelled a change,
 * stopped being an organiser, the link expired) is dropped rather than sent.
 */

// The inserts below spell each kind out: tests/unit/email-categories.test.ts reads them from the source.
export const ACCOUNT_DELETION_SCHEDULED_KIND = "account-deletion-scheduled";
export const EMAIL_CHANGE_VERIFICATION_KIND = "email-change-verification";
export const EMAIL_CHANGED_NOTICE_KIND = "email-changed-notice";
export const CREW_REMOVED_NOTICE_KIND = "crew-removed-notice";
export const GUEST_DATA_LINK_KIND = "guest-data-link";
export const MEMBER_ACCESS_NOTICE_KIND = "member-access-notice";

export const ACCOUNT_LIFECYCLE_OUTBOX_KINDS = [ACCOUNT_DELETION_SCHEDULED_KIND, EMAIL_CHANGE_VERIFICATION_KIND, EMAIL_CHANGED_NOTICE_KIND, CREW_REMOVED_NOTICE_KIND, GUEST_DATA_LINK_KIND, MEMBER_ACCESS_NOTICE_KIND] as const;

/** Kinds whose payload holds a private link: the row is removed once delivered (lib/outbox.ts `containsCapability`). */
export const ACCOUNT_LIFECYCLE_CAPABILITY_KINDS: readonly string[] = [ACCOUNT_DELETION_SCHEDULED_KIND, EMAIL_CHANGE_VERIFICATION_KIND, GUEST_DATA_LINK_KIND];

type OutboxClient = Prisma.TransactionClient | typeof prisma;

export type AccountDeletionScheduledPayload = { to: string; userId: string; keepUrl: string; deleteAt: string; startedBySupport: boolean };
export type EmailChangeVerificationPayload = { to: string; userId: string; confirmUrl: string; expiresAt: string };
export type EmailChangedNoticePayload = { to: string; maskedNewEmail: string };
export type CrewRemovedNoticePayload = { to: string; userId: string; organisationId: string; eventId: string; role: string };
/**
 * Counts only: what stopped or needs review after a member lost access
 * (lib/core/memberAccessCleanup.ts). Never who the member was.
 */
export type MemberAccessNoticePayload = {
  to: string;
  userId: string;
  organisationId: string;
  reason: "removed" | "left" | "role_changed" | "account_deleted";
  integrationsDisconnected: number;
  webhooksPaused: number;
  coOrganiserGrantsToReview: number;
  apiClientsKept: number;
};
/** `to` is the normalised address the link was made for; `linkUrl` holds the raw token (never logged). */
export type GuestDataLinkPayload = { to: string; linkUrl: string; expiresAt: string };

export function enqueueAccountDeletionScheduled(client: OutboxClient, payload: AccountDeletionScheduledPayload) {
  return client.outboxMessage.create({ data: { kind: "account-deletion-scheduled", payload: payload as Prisma.InputJsonValue } });
}

export function enqueueEmailChangeVerification(client: OutboxClient, payload: EmailChangeVerificationPayload) {
  return client.outboxMessage.create({ data: { kind: "email-change-verification", payload: payload as Prisma.InputJsonValue } });
}

export function enqueueEmailChangedNotice(client: OutboxClient, payload: EmailChangedNoticePayload) {
  return client.outboxMessage.create({ data: { kind: "email-changed-notice", payload: payload as Prisma.InputJsonValue } });
}

export function enqueueCrewRemovedNotices(client: OutboxClient, payloads: readonly CrewRemovedNoticePayload[]) {
  if (payloads.length === 0) return Promise.resolve({ count: 0 });
  return client.outboxMessage.createMany({
    data: payloads.map((payload) => ({ kind: "crew-removed-notice", payload: payload as Prisma.InputJsonValue, organisationId: payload.organisationId })),
  });
}

export function enqueueMemberAccessNotices(client: OutboxClient, payloads: readonly MemberAccessNoticePayload[]) {
  if (payloads.length === 0) return Promise.resolve({ count: 0 });
  return client.outboxMessage.createMany({
    data: payloads.map((payload) => ({ kind: "member-access-notice", payload: payload as Prisma.InputJsonValue, organisationId: payload.organisationId })),
  });
}

export function enqueueGuestDataLink(client: OutboxClient, payload: GuestDataLinkPayload) {
  return client.outboxMessage.create({ data: { kind: "guest-data-link", payload: payload as Prisma.InputJsonValue } });
}

/* ---------- Payload checks ---------- */

const record = (value: Prisma.JsonValue): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const bounded = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isEmail = (value: unknown): value is string => bounded(value, 320) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const isDate = (value: unknown): value is string => bounded(value, 64) && !Number.isNaN(Date.parse(value));

function isLink(value: unknown): value is string {
  if (!bounded(value, 2048)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (process.env.NODE_ENV !== "production" && url.protocol === "http:");
  } catch {
    return false;
  }
}

export function asAccountDeletionScheduledPayload(value: Prisma.JsonValue): AccountDeletionScheduledPayload | null {
  const payload = record(value);
  if (!payload || !isEmail(payload.to) || !bounded(payload.userId, 64) || !isLink(payload.keepUrl) || !isDate(payload.deleteAt) || typeof payload.startedBySupport !== "boolean") return null;
  return { to: payload.to, userId: payload.userId, keepUrl: payload.keepUrl, deleteAt: payload.deleteAt, startedBySupport: payload.startedBySupport };
}

export function asEmailChangeVerificationPayload(value: Prisma.JsonValue): EmailChangeVerificationPayload | null {
  const payload = record(value);
  if (!payload || !isEmail(payload.to) || !bounded(payload.userId, 64) || !isLink(payload.confirmUrl) || !isDate(payload.expiresAt)) return null;
  return { to: payload.to, userId: payload.userId, confirmUrl: payload.confirmUrl, expiresAt: payload.expiresAt };
}

export function asEmailChangedNoticePayload(value: Prisma.JsonValue): EmailChangedNoticePayload | null {
  const payload = record(value);
  if (!payload || !isEmail(payload.to) || !bounded(payload.maskedNewEmail, 330)) return null;
  return { to: payload.to, maskedNewEmail: payload.maskedNewEmail };
}

export function asCrewRemovedNoticePayload(value: Prisma.JsonValue): CrewRemovedNoticePayload | null {
  const payload = record(value);
  if (!payload || !isEmail(payload.to) || !bounded(payload.userId, 64) || !bounded(payload.organisationId, 64) || !bounded(payload.eventId, 64) || typeof payload.role !== "string" || payload.role.length > 200) return null;
  return { to: payload.to, userId: payload.userId, organisationId: payload.organisationId, eventId: payload.eventId, role: payload.role };
}

const MEMBER_ACCESS_REASONS: readonly string[] = ["removed", "left", "role_changed", "account_deleted"];
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100_000;

export function asMemberAccessNoticePayload(value: Prisma.JsonValue): MemberAccessNoticePayload | null {
  const payload = record(value);
  if (!payload || !isEmail(payload.to) || !bounded(payload.userId, 64) || !bounded(payload.organisationId, 64)) return null;
  if (typeof payload.reason !== "string" || !MEMBER_ACCESS_REASONS.includes(payload.reason)) return null;
  if (!isCount(payload.integrationsDisconnected) || !isCount(payload.webhooksPaused) || !isCount(payload.coOrganiserGrantsToReview) || !isCount(payload.apiClientsKept)) return null;
  return {
    to: payload.to,
    userId: payload.userId,
    organisationId: payload.organisationId,
    reason: payload.reason as MemberAccessNoticePayload["reason"],
    integrationsDisconnected: payload.integrationsDisconnected,
    webhooksPaused: payload.webhooksPaused,
    coOrganiserGrantsToReview: payload.coOrganiserGrantsToReview,
    apiClientsKept: payload.apiClientsKept,
  };
}

export function asGuestDataLinkPayload(value: Prisma.JsonValue): GuestDataLinkPayload | null {
  const payload = record(value);
  if (!payload || !isEmail(payload.to) || !isLink(payload.linkUrl) || !isDate(payload.expiresAt)) return null;
  return { to: payload.to, linkUrl: payload.linkUrl, expiresAt: payload.expiresAt };
}

function appBaseUrl() {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

const sameAddress = (a: string | null | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * Deliver one account lifecycle message. "invalid" is a malformed payload
 * (a permanent failure), "drop" an email nobody needs any more.
 */
export async function deliverAccountLifecycleMessage(kind: string, value: Prisma.JsonValue, messageId: string): Promise<"invalid" | "drop" | "sent"> {
  if (kind === ACCOUNT_DELETION_SCHEDULED_KIND) {
    const payload = asAccountDeletionScheduledPayload(value);
    if (!payload) return "invalid";
    // Only while that same deletion is still pending, to the account's own address.
    const user = await prisma.user.findUnique({ where: { id: payload.userId }, select: { email: true, deleteScheduledAt: true } });
    if (!user?.deleteScheduledAt || user.deleteScheduledAt.toISOString() !== new Date(payload.deleteAt).toISOString() || !sameAddress(user.email, payload.to)) return "drop";
    await sendAccountDeletionScheduledEmail({ to: payload.to, keepUrl: payload.keepUrl, deleteAt: user.deleteScheduledAt, startedBySupport: payload.startedBySupport, messageId });
    return "sent";
  }
  if (kind === EMAIL_CHANGE_VERIFICATION_KIND) {
    const payload = asEmailChangeVerificationPayload(value);
    if (!payload) return "invalid";
    if (new Date(payload.expiresAt) <= new Date()) return "drop";
    // A cancelled or replaced change is not sent.
    const user = await prisma.user.findUnique({ where: { id: payload.userId }, select: { pendingEmail: true, deleteScheduledAt: true } });
    if (!user || user.deleteScheduledAt || !sameAddress(user.pendingEmail, payload.to)) return "drop";
    await sendEmailChangeVerificationEmail({ to: payload.to, confirmUrl: payload.confirmUrl, messageId });
    return "sent";
  }
  if (kind === EMAIL_CHANGED_NOTICE_KIND) {
    const payload = asEmailChangedNoticePayload(value);
    if (!payload) return "invalid";
    await sendEmailChangedNoticeEmail({ to: payload.to, maskedNewEmail: payload.maskedNewEmail, messageId });
    return "sent";
  }
  if (kind === CREW_REMOVED_NOTICE_KIND) {
    const payload = asCrewRemovedNoticePayload(value);
    if (!payload) return "invalid";
    // Only to someone who still runs the organisation, at their current address.
    const [membership, event] = await Promise.all([
      prisma.membership.findFirst({
        where: { organisationId: payload.organisationId, userId: payload.userId, role: { in: ["OWNER", "ADMIN"] } },
        select: { user: { select: { email: true } }, organisation: { select: { slug: true } } },
      }),
      prisma.event.findFirst({ where: { id: payload.eventId, organisationId: payload.organisationId }, select: { title: true } }),
    ]);
    if (!membership || !event || !sameAddress(membership.user.email, payload.to)) return "drop";
    const crewUrl = `${appBaseUrl()}/dashboard/${encodeURIComponent(membership.organisation.slug)}/event/${encodeURIComponent(payload.eventId)}?tab=guests&sub=crew`;
    await sendCrewRemovedNoticeEmail({ to: payload.to, eventTitle: event.title, role: payload.role, crewUrl, messageId });
    return "sent";
  }
  if (kind === MEMBER_ACCESS_NOTICE_KIND) {
    const payload = asMemberAccessNoticePayload(value);
    if (!payload) return "invalid";
    // Only to someone who still owns the organisation, at their current address.
    const membership = await prisma.membership.findFirst({
      where: { organisationId: payload.organisationId, userId: payload.userId, role: "OWNER" },
      select: { user: { select: { email: true } }, organisation: { select: { slug: true, name: true } } },
    });
    if (!membership || !sameAddress(membership.user.email, payload.to)) return "drop";
    const dashboardUrl = `${appBaseUrl()}/dashboard/${encodeURIComponent(membership.organisation.slug)}`;
    await sendMemberAccessNoticeEmail({
      to: payload.to,
      organisationName: membership.organisation.name,
      reason: payload.reason,
      integrationsDisconnected: payload.integrationsDisconnected,
      webhooksPaused: payload.webhooksPaused,
      coOrganiserGrantsToReview: payload.coOrganiserGrantsToReview,
      apiClientsKept: payload.apiClientsKept,
      dashboardUrl,
      messageId,
    });
    return "sent";
  }
  if (kind === GUEST_DATA_LINK_KIND) {
    const payload = asGuestDataLinkPayload(value);
    if (!payload) return "invalid";
    const expiresAt = new Date(payload.expiresAt);
    if (expiresAt <= new Date()) return "drop";
    // Only while that exact link still exists (not purged or removed with an account).
    const link = await prisma.verificationToken.findFirst({ where: { identifier: guestDataIdentifier(payload.to), expires: expiresAt }, select: { expires: true } });
    if (!link) return "drop";
    await sendGuestDataLinkEmail({ to: payload.to, linkUrl: payload.linkUrl, expiresAt, messageId });
    return "sent";
  }
  return "invalid";
}
