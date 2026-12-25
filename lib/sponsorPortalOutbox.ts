import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sendSponsorPortalInviteEmail, sendSponsorShareKitEmail } from "@/lib/email/sponsorPortal";
import { loadSponsorShareCard } from "@/lib/shareKitData";
import { formatDueOn, sponsorPortalClosesAt, sponsorPortalOpen, sponsorPortalPath, isSponsorPortalTokenShape } from "@/lib/sponsorPortal";
import { hashSponsorPortalToken } from "@/lib/sponsorPortalToken";
import { sharePostText, shareKitImagePath, shareKitLink } from "@/lib/shareKits";
import { takesOnlineRegistration } from "@/lib/walkInRules";

/*
 * Outbox kinds of the sponsor portal (docs/SPONSOR_PORTAL.md). Both are
 * queued only when an organiser presses a button, one message per contact,
 * and re-checked at delivery so a stale message is dropped instead of sent:
 *
 * - `sponsor-portal-invite` carries the raw portal token (a capability: the
 *   row is deleted after delivery and on a final failure, like every other
 *   capability kind). It is sent only while the contact still holds that
 *   exact link, at the same address, and the portal is still open.
 * - `sponsor-share-kit` carries no secret: the kit is read again at delivery
 *   and sent only while the sponsor's kit can still be served and the contact
 *   still belongs to the sponsor at the same address.
 */

export const SPONSOR_PORTAL_INVITE_KIND = "sponsor-portal-invite";
export const SPONSOR_SHARE_KIT_KIND = "sponsor-share-kit";
export const SPONSOR_PORTAL_OUTBOX_KINDS: readonly string[] = [SPONSOR_PORTAL_INVITE_KIND, SPONSOR_SHARE_KIT_KIND];

export type SponsorPortalInvitePayload = { to: string; contactId: string; token: string };
export type SponsorShareKitPayload = { to: string; contactId: string; sponsorId: string };

type OutboxClient = Prisma.TransactionClient | typeof prisma;

export function isSponsorPortalOutboxKind(kind: string): boolean {
  return SPONSOR_PORTAL_OUTBOX_KINDS.includes(kind);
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

export function asSponsorPortalInvitePayload(value: Prisma.JsonValue): SponsorPortalInvitePayload | null {
  const p = record(value);
  return p && isEmail(p.to) && isId(p.contactId) && isSponsorPortalTokenShape(p.token) ? { to: p.to, contactId: p.contactId, token: p.token } : null;
}

export function asSponsorShareKitPayload(value: Prisma.JsonValue): SponsorShareKitPayload | null {
  const p = record(value);
  return p && isEmail(p.to) && isId(p.contactId) && isId(p.sponsorId) ? { to: p.to, contactId: p.contactId, sponsorId: p.sponsorId } : null;
}

export async function enqueueSponsorPortalInvite(client: OutboxClient, organisationId: string, payload: SponsorPortalInvitePayload) {
  return client.outboxMessage.create({ data: { kind: SPONSOR_PORTAL_INVITE_KIND, payload: payload as Prisma.InputJsonValue, organisationId } });
}

export async function enqueueSponsorShareKits(client: OutboxClient, organisationId: string, payloads: SponsorShareKitPayload[]) {
  if (payloads.length === 0) return { count: 0 };
  return client.outboxMessage.createMany({ data: payloads.map((payload) => ({ kind: SPONSOR_SHARE_KIT_KIND, payload: payload as Prisma.InputJsonValue, organisationId })) });
}

function absoluteBase(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

export type SponsorDelivery = "sent" | "dropped" | "invalid";

/**
 * Deliver one sponsor portal message. "invalid" is a malformed payload (the
 * caller fails it permanently), "dropped" a message that no longer applies
 * (the caller deletes it), "sent" a delivered one. Send errors propagate so
 * the outbox retries them.
 */
export async function deliverSponsorPortalMessage(
  kind: string,
  payload: Prisma.JsonValue,
  options: { messageId: string; organisationId: string | null; now?: Date },
): Promise<SponsorDelivery> {
  const now = options.now ?? new Date();
  if (kind === SPONSOR_PORTAL_INVITE_KIND) {
    const invite = asSponsorPortalInvitePayload(payload);
    if (!invite) return "invalid";
    const contact = await prisma.eventSponsorContact.findUnique({
      where: { id: invite.contactId },
      select: { name: true, email: true, portalTokenHash: true, sponsor: { select: { name: true, event: { select: { title: true, endDateTime: true } } } } },
    });
    // Replaced by a newer invitation, access turned off, the contact removed
    // or re-addressed, or the portal closed: never send a stale link.
    if (!contact || contact.portalTokenHash !== hashSponsorPortalToken(invite.token) || contact.email !== invite.to || !sponsorPortalOpen(contact.sponsor.event.endDateTime, now)) return "dropped";
    await sendSponsorPortalInviteEmail({
      to: invite.to,
      recipientName: contact.name,
      eventTitle: contact.sponsor.event.title,
      sponsorName: contact.sponsor.name,
      portalPath: sponsorPortalPath(invite.token),
      portalClosesOn: formatDueOn(sponsorPortalClosesAt(contact.sponsor.event.endDateTime).toISOString().slice(0, 10)),
      messageId: options.messageId,
      organisationId: options.organisationId,
    });
    return "sent";
  }
  if (kind === SPONSOR_SHARE_KIT_KIND) {
    const kit = asSponsorShareKitPayload(payload);
    if (!kit) return "invalid";
    const [contact, card] = await Promise.all([
      prisma.eventSponsorContact.findUnique({ where: { id: kit.contactId }, select: { name: true, email: true, sponsorId: true } }),
      loadSponsorShareCard(kit.sponsorId),
    ]);
    if (!contact || contact.sponsorId !== kit.sponsorId || contact.email !== kit.to || !card) return "dropped";
    const event = await prisma.event.findUnique({ where: { id: card.eventId }, select: { eventGroupId: true, entryMode: true } });
    if (!event) return "dropped";
    const base = absoluteBase();
    const link = shareKitLink(base, card.orgSlug, card.eventSlug, "sponsor", kit.sponsorId);
    await sendSponsorShareKitEmail({
      to: kit.to,
      recipientName: contact.name,
      eventTitle: card.eventTitle,
      sponsorName: card.personName ?? "",
      kitLink: link,
      postText: sharePostText({ kind: "sponsor", eventTitle: card.eventTitle, dateLine: card.dateLine, link, takesRegistration: takesOnlineRegistration(event) }),
      images: {
        square: `${base}${shareKitImagePath("sponsor", kit.sponsorId, "square", true)}`,
        story: `${base}${shareKitImagePath("sponsor", kit.sponsorId, "story", true)}`,
        landscape: `${base}${shareKitImagePath("sponsor", kit.sponsorId, "landscape", true)}`,
      },
      messageId: options.messageId,
      organisationId: options.organisationId,
    });
    return "sent";
  }
  return "invalid";
}
