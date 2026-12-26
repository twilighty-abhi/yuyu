import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sendSpeakerPortalInviteEmail, sendSpeakerShareKitEmail } from "@/lib/email/speakerPortal";
import { loadSpeakerShareCard } from "@/lib/shareKitData";
import { sharePostText, shareKitImagePath, shareKitLink } from "@/lib/shareKits";
import { formatDueOn } from "@/lib/sponsorPortal";
import { isSpeakerPortalTokenShape, speakerPortalClosesAt, speakerPortalOpen, speakerPortalPath } from "@/lib/speakerPortal";
import { hashSpeakerPortalToken } from "@/lib/speakerPortalToken";
import { takesOnlineRegistration } from "@/lib/walkInRules";

/*
 * Outbox kinds of the speaker portal (docs/SPEAKER_PORTAL.md). Both are
 * queued only when an organiser presses a button, one message per speaker,
 * and re-checked at delivery so a stale message is dropped instead of sent:
 *
 * - `speaker-portal-invite` carries the raw portal token (a capability: the
 *   row is deleted after delivery and on a final failure, like every other
 *   capability kind). It is sent only while the speaker still holds that
 *   exact link, at the same address, and the portal is still open.
 * - `speaker-share-kit` carries no secret: the kit is read again at delivery
 *   and sent only while the speaker's kit can still be served and the
 *   speaker's private address is still the one it was queued for.
 */

export const SPEAKER_PORTAL_INVITE_KIND = "speaker-portal-invite";
export const SPEAKER_SHARE_KIT_KIND = "speaker-share-kit";
export const SPEAKER_PORTAL_OUTBOX_KINDS: readonly string[] = [SPEAKER_PORTAL_INVITE_KIND, SPEAKER_SHARE_KIT_KIND];

export type SpeakerPortalInvitePayload = { to: string; speakerId: string; token: string };
export type SpeakerShareKitPayload = { to: string; speakerId: string };

type OutboxClient = Prisma.TransactionClient | typeof prisma;

export function isSpeakerPortalOutboxKind(kind: string): boolean {
  return SPEAKER_PORTAL_OUTBOX_KINDS.includes(kind);
}

function record(value: Prisma.JsonValue): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function isEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

export function asSpeakerPortalInvitePayload(value: Prisma.JsonValue): SpeakerPortalInvitePayload | null {
  const p = record(value);
  return p && isEmail(p.to) && isId(p.speakerId) && isSpeakerPortalTokenShape(p.token) ? { to: p.to, speakerId: p.speakerId, token: p.token } : null;
}

export function asSpeakerShareKitPayload(value: Prisma.JsonValue): SpeakerShareKitPayload | null {
  const p = record(value);
  return p && isEmail(p.to) && isId(p.speakerId) ? { to: p.to, speakerId: p.speakerId } : null;
}

export async function enqueueSpeakerPortalInvite(client: OutboxClient, organisationId: string, payload: SpeakerPortalInvitePayload) {
  return client.outboxMessage.create({ data: { kind: SPEAKER_PORTAL_INVITE_KIND, payload: payload as Prisma.InputJsonValue, organisationId } });
}

export async function enqueueSpeakerShareKit(client: OutboxClient, organisationId: string, payload: SpeakerShareKitPayload) {
  return client.outboxMessage.create({ data: { kind: SPEAKER_SHARE_KIT_KIND, payload: payload as Prisma.InputJsonValue, organisationId } });
}

function absoluteBase(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

export type SpeakerDelivery = "sent" | "dropped" | "invalid";

/**
 * Deliver one speaker portal message. "invalid" is a malformed payload (the
 * caller fails it permanently), "dropped" a message that no longer applies
 * (the caller deletes it), "sent" a delivered one. Send errors propagate so
 * the outbox retries them.
 */
export async function deliverSpeakerPortalMessage(
  kind: string,
  payload: Prisma.JsonValue,
  options: { messageId: string; organisationId: string | null; now?: Date },
): Promise<SpeakerDelivery> {
  const now = options.now ?? new Date();
  if (kind === SPEAKER_PORTAL_INVITE_KIND) {
    const invite = asSpeakerPortalInvitePayload(payload);
    if (!invite) return "invalid";
    const speaker = await prisma.eventSpeaker.findUnique({
      where: { id: invite.speakerId },
      select: { name: true, email: true, portalTokenHash: true, event: { select: { title: true, endDateTime: true } } },
    });
    // Replaced by a newer invitation, access turned off, the speaker removed
    // or re-addressed, or the portal closed: never send a stale link.
    if (!speaker || speaker.portalTokenHash !== hashSpeakerPortalToken(invite.token) || speaker.email !== invite.to || !speakerPortalOpen(speaker.event.endDateTime, now)) return "dropped";
    await sendSpeakerPortalInviteEmail({
      to: invite.to,
      recipientName: speaker.name,
      eventTitle: speaker.event.title,
      portalPath: speakerPortalPath(invite.token),
      portalClosesOn: formatDueOn(speakerPortalClosesAt(speaker.event.endDateTime).toISOString().slice(0, 10)),
      messageId: options.messageId,
      organisationId: options.organisationId,
    });
    return "sent";
  }
  if (kind === SPEAKER_SHARE_KIT_KIND) {
    const kit = asSpeakerShareKitPayload(payload);
    if (!kit) return "invalid";
    const [speaker, card] = await Promise.all([
      prisma.eventSpeaker.findUnique({ where: { id: kit.speakerId }, select: { name: true, email: true } }),
      loadSpeakerShareCard(kit.speakerId),
    ]);
    if (!speaker || speaker.email !== kit.to || !card) return "dropped";
    const event = await prisma.event.findUnique({ where: { id: card.eventId }, select: { eventGroupId: true, entryMode: true } });
    if (!event) return "dropped";
    const base = absoluteBase();
    const link = shareKitLink(base, card.orgSlug, card.eventSlug, "speaker", kit.speakerId);
    await sendSpeakerShareKitEmail({
      to: kit.to,
      recipientName: speaker.name,
      eventTitle: card.eventTitle,
      kitLink: link,
      postText: sharePostText({ kind: "speaker", eventTitle: card.eventTitle, dateLine: card.dateLine, link, sessionTitle: card.sessionTitle ?? null, takesRegistration: takesOnlineRegistration(event) }),
      images: {
        square: `${base}${shareKitImagePath("speaker", kit.speakerId, "square", true)}`,
        story: `${base}${shareKitImagePath("speaker", kit.speakerId, "story", true)}`,
        landscape: `${base}${shareKitImagePath("speaker", kit.speakerId, "landscape", true)}`,
      },
      messageId: options.messageId,
      organisationId: options.organisationId,
    });
    return "sent";
  }
  return "invalid";
}
