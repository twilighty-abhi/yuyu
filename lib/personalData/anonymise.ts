import "server-only";

import { Prisma, RegistrationFieldType } from "@prisma/client";
import { SQL_UTC_NOW, sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { ANONYMISED_EMAIL_DOMAIN, ANONYMISED_NAME, isAnonymisedEmail } from "@/lib/personalData/placeholder";
import type { AnonymiseHandler } from "@/lib/personalData/types";

/**
 * Anonymise handlers: keep the row so event counts, attendance and analytics
 * stay correct, and drop the person. Used by account deletion (roadmap 2.2)
 * and organisation retention (roadmap 2.3) through the runners in
 * lib/personalData/run.ts, and by a guest's "Remove my details" at /my-data.
 *
 * Every handler takes the ids to anonymise, is idempotent (running it again
 * writes the same values), and runs inside the caller's transaction.
 */

export { ANONYMISED_EMAIL_DOMAIN, ANONYMISED_NAME, anonymisedEmail, isAnonymisedEmail } from "@/lib/personalData/placeholder";

const ids = (list: readonly string[]) => [...new Set(list)];

/* ---------- Registrations (RSVP ids) ---------- */

/**
 * The registration itself: name, email and account link go, and a dedupe key
 * built from the account or email (`user:…`, `guest:…`) becomes
 * `removed:<id>`. Pass (`pass:<passId>`) and child (`child:<parentRsvpId>:<n>`)
 * keys hold only ids and are kept, as CHECK constraints require. A child's
 * recorded parent name and email are replaced too; the consent time and
 * wording version stay (a CHECK requires them on child registrations).
 * Status, check-in, crew and walk-in flags, team and pass links stay.
 */
export const anonymiseRsvps: AnonymiseHandler = async (client, rsvpIds) => {
  const list = ids(rsvpIds);
  if (list.length === 0) return 0;
  return client.$executeRaw`
    UPDATE "RSVP" SET
      "userId" = NULL,
      "guestName" = ${ANONYMISED_NAME},
      "guestEmail" = 'removed+' || "id" || ${`@${ANONYMISED_EMAIL_DOMAIN}`},
      "attendeeKey" = CASE WHEN "attendeeKey" LIKE 'pass:%' OR "attendeeKey" LIKE 'child:%' THEN "attendeeKey" ELSE 'removed:' || "id" END,
      "guardianName" = CASE WHEN "guardianName" IS NULL THEN NULL ELSE ${ANONYMISED_NAME} END,
      "guardianEmail" = CASE WHEN "guardianEmail" IS NULL THEN NULL ELSE 'removed+' || "id" || ${`@${ANONYMISED_EMAIL_DOMAIN}`} END
    WHERE "id" = ANY(${list}::text[])
  `;
};

/** Registration answers are deleted. */
export const deleteRsvpAnswers: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.rsvpAnswer.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/** Personal agenda stars are deleted (the sessions' star counts drop with them). */
export const deleteAgendaItems: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.agendaItem.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/** Shares with sponsors (docs/SPONSOR_PORTAL.md, "Leads") are deleted: the sponsor stops seeing the person. */
export const deleteSponsorLeads: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.sponsorLead.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;
/** Ticket-page push devices (docs/PUSH_NOTIFICATIONS.md) are deleted, with their queued notifications. */
export const deletePushSubscriptions: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.pushSubscription.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/** "Are you still coming?" replies and notes are deleted. */
export const deleteAttendanceChecks: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.attendanceCheck.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/**
 * Live wallet passes (docs/WALLET_PASSES.md) of the registrations, and of the
 * event-group passes those registrations belong to, are deleted with their
 * authentication-token digests and device registrations: Yuyu stops updating
 * the copy on the guest's phone.
 */
export const deleteWalletPasses: AnonymiseHandler = async (client, rsvpIds) => {
  const list = ids(rsvpIds);
  const passIds = (await client.rSVP.findMany({ where: { id: { in: list }, passId: { not: null } }, select: { passId: true } }))
    .map((row) => row.passId)
    .filter((value): value is string => Boolean(value));
  return (await client.walletPass.deleteMany({ where: { OR: [{ rsvpId: { in: list } }, ...(passIds.length > 0 ? [{ passId: { in: ids(passIds) } }] : [])] } })).count;
};

/** "Looking for a team" listings (headline and skills) are deleted. */
export const deleteSeekerProfiles: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.teamSeekerProfile.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/** Team invitations and requests are deleted. */
export const deleteTeamJoinRequests: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.teamJoinRequest.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/** The emailed submission link is retired. */
export const deleteSubmissionLinks: AnonymiseHandler = async (client, rsvpIds) =>
  (await client.submissionLink.deleteMany({ where: { rsvpId: { in: ids(rsvpIds) } } })).count;

/**
 * Feedback answers whose question type asks for contact details. An email
 * address or phone number would still name the person after the response is
 * detached, so these answers are deleted. Other answers, free text included,
 * stay with the anonymous response; whether free text is removed later is
 * the organisation retention setting's job (roadmap 2.3).
 */
export const FEEDBACK_CONTACT_FIELD_TYPES = [RegistrationFieldType.EMAIL, RegistrationFieldType.PHONE] as const;

/**
 * Feedback is detached from the registration, so it stays in the event's
 * feedback counts but no longer points at anyone. Its email and phone answers
 * are deleted first (they are matched through the registration link that the
 * detach clears). The certificate stops working: its token and the
 * name-bearing template snapshot are cleared.
 */
export const detachFeedbackResponses: AnonymiseHandler = async (client, rsvpIds) => {
  const list = ids(rsvpIds);
  if (list.length === 0) return 0;
  await client.eventFeedbackAnswer.deleteMany({
    where: { response: { rsvpId: { in: list } }, fieldType: { in: [...FEEDBACK_CONTACT_FIELD_TYPES] } },
  });
  return (await client.eventFeedbackResponse.updateMany({
    where: { rsvpId: { in: list } },
    data: { rsvpId: null, certificateToken: null, certificateTemplate: Prisma.DbNull },
  })).count;
};

/**
 * A crew member keeps their place in the crew count and their public role;
 * name, email, food preference, bio, photo and profile link go, and the card
 * is hidden from the event page.
 */
export const anonymiseCrewMembers: AnonymiseHandler = async (client, rsvpIds) => {
  const list = ids(rsvpIds);
  if (list.length === 0) return 0;
  return client.$executeRaw`
    UPDATE "EventCrewMember" SET
      "name" = ${ANONYMISED_NAME},
      "email" = 'removed+' || "id" || ${`@${ANONYMISED_EMAIL_DOMAIN}`},
      "foodPreference" = '',
      "bio" = '',
      "photoUrl" = NULL,
      "linkedinUrl" = NULL,
      "showOnPage" = false,
      "updatedAt" = ${SQL_UTC_NOW}
    WHERE "rsvpId" = ANY(${list}::text[])
  `;
};

/**
 * Outbox kinds a guest receives about one of their registrations, the only
 * ones deleteOutboxMessagesForRegistrations looks at. Staff mail the same
 * account may get about the event (a test broadcast, a crew removal notice)
 * is not about the registration and is left. Checked against the outbox's
 * kinds in tests/unit/personal-data-registry.test.ts.
 */
export const OUTBOX_KINDS_ABOUT_REGISTRATIONS = [
  "event-broadcast",
  "rsvp-confirmation",
  "rsvp-status",
  "team-member-added",
  "team-created",
  "submission-link",
  "submission-received",
  "results-published",
  "attendance-check",
  "feedback-certificate",
  "crew-shift-schedule",
  "crew-shift-change",
  "group-booking",
  "event-invite",
] as const;

/**
 * Queued and logged email about the registrations (OutboxMessage, keyed by
 * its payload, not a foreign key), among the kinds above and the
 * registrations' organisations (or rows without one): every message that
 * names a registration (`rsvpId`), its ticket (`checkInToken`, or among a
 * parent's `children`) or its crew card (`crewMemberId`); an anonymised
 * booking's booking email; and messages to the person's address about the
 * registration's event, team or submission. Pending ones are never sent;
 * sent and failed ones do not wait for the outbox clean-up. A message a
 * worker holds right now (PROCESSING) is left to finish, as account deletion
 * does, and goes with that clean-up. Reads the addresses, so it runs before
 * the registration rows are anonymised (`matchedBy` in the registry).
 */
export const deleteOutboxMessagesForRegistrations: AnonymiseHandler = async (client, rsvpIds) => {
  const list = ids(rsvpIds);
  if (list.length === 0) return 0;
  const rows = await client.rSVP.findMany({
    where: { id: { in: list } },
    select: {
      eventId: true,
      teamId: true,
      checkInToken: true,
      guestEmail: true,
      guardianEmail: true,
      user: { select: { email: true } },
      event: { select: { organisationId: true } },
      eventInstance: { select: { series: { select: { organisationId: true } } } },
      crewMember: { select: { id: true } },
      submission: { select: { id: true } },
      team: { select: { submission: { select: { id: true } } } },
      pass: { select: { booking: { select: { id: true, dataRemovedAt: true, eventGroup: { select: { organisationId: true } } } } } },
    },
  });
  if (rows.length === 0) return 0;
  const present = (values: Array<string | null | undefined>) => [...new Set(values.filter((value): value is string => Boolean(value)))];
  // Narrows the scan through the organisation index; enqueue helpers set it, older rows may not.
  const organisationIds = present(rows.flatMap((row) => [row.event?.organisationId, row.eventInstance?.series.organisationId, row.pass?.booking.eventGroup.organisationId]));
  const tokens = present(rows.map((row) => row.checkInToken));
  const crewIds = present(rows.map((row) => row.crewMember?.id));
  const addresses = present(rows.flatMap((row) => [row.guestEmail, row.guardianEmail, row.user?.email].map((email) => email?.trim().toLowerCase())))
    .filter((email) => !isAnonymisedEmail(email));
  const eventIds = present(rows.map((row) => row.eventId));
  const teamIds = present(rows.map((row) => row.teamId));
  const submissionIds = present(rows.flatMap((row) => [row.submission?.id, row.team?.submission?.id]));
  // A booking email holds the booking's manage link: it goes only once the booking itself is anonymised.
  const removedBookingIds = present(rows.map((row) => (row.pass?.booking.dataRemovedAt ? row.pass.booking.id : null)));
  return client.$executeRaw`
    DELETE FROM "OutboxMessage"
    WHERE "status" <> 'PROCESSING'
      AND "kind" = ANY(${[...OUTBOX_KINDS_ABOUT_REGISTRATIONS]}::text[])
      AND ("organisationId" = ANY(${organisationIds}::text[]) OR "organisationId" IS NULL)
      AND (
        "payload"->>'rsvpId' = ANY(${list}::text[])
        OR "payload"->>'checkInToken' = ANY(${tokens}::text[])
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof("payload"->'children') = 'array' THEN "payload"->'children' ELSE '[]'::jsonb END) AS "child"("token")
          WHERE "child"."token" = ANY(${tokens}::text[])
        )
        OR "payload"->>'crewMemberId' = ANY(${crewIds}::text[])
        OR ("kind" = 'group-booking' AND "payload"->>'bookingId' = ANY(${removedBookingIds}::text[]))
        OR (lower("payload"->>'to') = ANY(${addresses}::text[]) AND (
          "payload"->>'eventId' = ANY(${eventIds}::text[])
          OR "payload"->>'teamId' = ANY(${teamIds}::text[])
          OR "payload"->>'submissionId' = ANY(${submissionIds}::text[])
        ))
      )
  `;
};

/* ---------- Event-group bookings (PassBooking ids) ---------- */

/**
 * The booking's contact name and email, account link and guardian consent
 * go; the booking is marked `dataRemovedAt` (kept if already set) so it reads
 * as removed rather than blank. The manage token digest stays: it only ever
 * opens this, now anonymous, booking.
 */
export const anonymisePassBookings: AnonymiseHandler = async (client, bookingIds, now) => {
  const list = ids(bookingIds);
  if (list.length === 0) return 0;
  return client.$executeRaw`
    UPDATE "PassBooking" SET
      "contactName" = ${ANONYMISED_NAME},
      "contactEmail" = 'removed+' || "id" || ${`@${ANONYMISED_EMAIL_DOMAIN}`},
      "userId" = NULL,
      "guardianConsentAt" = NULL,
      "consentTextVersion" = NULL,
      "dataRemovedAt" = COALESCE("dataRemovedAt", ${sqlUtcTimestamp(now)}),
      "updatedAt" = ${SQL_UTC_NOW}
    WHERE "id" = ANY(${list}::text[])
  `;
};

/** Each person's name, minor flag, age and guardian details go; the pass and its registrations stay. */
export const anonymisePasses: AnonymiseHandler = async (client, bookingIds) =>
  (await client.pass.updateMany({
    where: { bookingId: { in: ids(bookingIds) } },
    data: { name: ANONYMISED_NAME, isMinor: false, age: null, guardianName: null, guardianPhone: null },
  })).count;

/** Answers to the group's questions are deleted. */
export const deletePassAnswers: AnonymiseHandler = async (client, bookingIds) =>
  (await client.passAnswer.deleteMany({ where: { bookingId: { in: ids(bookingIds) } } })).count;
