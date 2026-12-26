import "server-only";

import { Prisma, RegistrationFieldType } from "@prisma/client";
import { SQL_UTC_NOW, sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { ANONYMISED_EMAIL_DOMAIN, ANONYMISED_NAME } from "@/lib/personalData/placeholder";
import type { AnonymiseHandler } from "@/lib/personalData/types";

/**
 * Anonymise handlers: keep the row so event counts, attendance and analytics
 * stay correct, and drop the person. Used by account deletion (roadmap 2.2)
 * and organisation retention (roadmap 2.3) through the runners in
 * lib/personalData/run.ts; nothing calls them from a user action yet.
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
