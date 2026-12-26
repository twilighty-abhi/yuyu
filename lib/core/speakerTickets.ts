import "server-only";

import { Prisma, RsvpStatus } from "@prisma/client";
import { recordAuditEvent } from "@/lib/audit";
import { enqueueRsvpConfirmation } from "@/lib/outbox";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { speakerTicketAttendeeKey, speakerTicketsOpen } from "@/lib/speakerPortal";
import { rsvpWebhookSnapshotSelect } from "@/lib/teamUnits";

/*
 * Speaker tickets (docs/SPEAKER_PORTAL.md, "Speaker tickets"; roadmap 4.5,
 * open question 5: confirmed speakers get a ticket outside capacity, like
 * crew). A ticket is a CONFIRMED registration with `speakerId` and the key
 * `speaker:<speakerId>`: at most one per speaker (the unique (eventId,
 * attendeeKey) index), never counted against the event's capacity
 * (`takesCapacity`, lib/registrationKinds.ts) and never acted on by the
 * guest flows (`isIssuedTicket`). It goes to the speaker's private address
 * with the usual ticket email, worded for a speaker.
 *
 * Callers hold the EventSpeaker row lock (`lockSpeaker`), so a confirmation
 * and an organiser's "Send ticket" never both create one, and an organiser
 * changing the address waits for them.
 */

export async function lockSpeaker(tx: Prisma.TransactionClient, speakerId: string) {
  await tx.$queryRaw`SELECT "id" FROM "EventSpeaker" WHERE "id" = ${speakerId} FOR UPDATE`;
}

export type IssueTicketOutcome =
  | { kind: "issued"; snapshot: Prisma.RSVPGetPayload<{ select: typeof rsvpWebhookSnapshotSelect }> }
  | { kind: "exists" }
  | { kind: "no_email" }
  | { kind: "closed" };

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * Give the speaker their ticket, unless they already have one. Runs inside
 * the caller's transaction, under the speaker row lock. `actorUserId` is the
 * organiser who pressed "Send ticket", or null when the speaker confirmed a
 * session. Audit metadata holds ids only: never the address or the token.
 */
export async function issueSpeakerTicket(
  tx: Prisma.TransactionClient,
  input: { speakerId: string; organisationId: string; actorUserId: string | null; now: Date },
): Promise<IssueTicketOutcome> {
  const speaker = await tx.eventSpeaker.findUnique({
    where: { id: input.speakerId },
    select: { id: true, name: true, email: true, event: { select: { id: true, title: true, status: true, endDateTime: true } } },
  });
  if (!speaker) return { kind: "closed" };
  if (!speaker.email) return { kind: "no_email" };
  if (!speakerTicketsOpen(speaker.event, input.now)) return { kind: "closed" };
  const existing = await tx.rSVP.findFirst({ where: { speakerId: speaker.id }, select: { id: true } });
  if (existing) return { kind: "exists" };
  await setRsvpChangeReason(tx, "register");
  let rsvp: Prisma.RSVPGetPayload<{ select: typeof rsvpWebhookSnapshotSelect & { checkInToken: true } }>;
  try {
    // A savepoint, so a unique violation (an anonymised ticket can't hold the
    // key, so only a concurrent create) leaves the caller's transaction usable.
    await tx.$executeRaw`SAVEPOINT speaker_ticket`;
    rsvp = await tx.rSVP.create({
      data: {
        eventId: speaker.event.id,
        guestEmail: speaker.email,
        guestName: speaker.name,
        attendeeKey: speakerTicketAttendeeKey(speaker.id),
        status: RsvpStatus.CONFIRMED,
        speakerId: speaker.id,
      },
      select: { ...rsvpWebhookSnapshotSelect, checkInToken: true },
    });
    await tx.$executeRaw`RELEASE SAVEPOINT speaker_ticket`;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT speaker_ticket`;
    return { kind: "exists" };
  }
  await enqueueRsvpConfirmation(tx, { to: speaker.email, eventTitle: speaker.event.title, status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
  await recordAuditEvent({
    action: "SPEAKER_TICKET_ISSUED",
    actorUserId: input.actorUserId ?? undefined,
    organisationId: input.organisationId,
    targetType: "EventSpeaker",
    targetId: speaker.id,
    metadata: { byOrganiser: input.actorUserId !== null },
    client: tx,
  });
  const { checkInToken: _token, ...snapshot } = rsvp;
  void _token;
  return { kind: "issued", snapshot };
}
