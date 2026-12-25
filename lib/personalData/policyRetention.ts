import "server-only";

import { Prisma, RegistrationFieldType } from "@prisma/client";
import { ANONYMISED_EMAIL_DOMAIN } from "@/lib/personalData/placeholder";
import { anonymiseBookings, anonymiseRegistrations } from "@/lib/personalData/run";
import type { PolicyRetentionHandler } from "@/lib/personalData/types";

/**
 * The `policy` retention handlers: what an organisation retention policy
 * removes from one event, event group or series date (docs/RETENTION.md,
 * roadmap 2.3). Each removes at most `limit` rows per call, so the daily job
 * works in short transactions, and returns 0 once nothing is left. The job
 * holds the target's row lock, checks the policy and audits counts.
 *
 * The `guests` stage anonymises registrations and bookings through the
 * registry's anonymise rules (lib/personalData/run.ts), so every model with
 * a `registration` or `booking` handler is covered without being listed
 * here. A row counts as done once it carries its own placeholder address.
 */

const placeholderSuffix = `@${ANONYMISED_EMAIL_DOMAIN}`;

/** Feedback question types whose answers are free text or name the person. */
export const FEEDBACK_TEXT_FIELD_TYPES = [RegistrationFieldType.TEXT, RegistrationFieldType.TEXTAREA, RegistrationFieldType.EMAIL, RegistrationFieldType.PHONE] as const;
/** Feedback question types that name the person: removed with the guests even when free text is kept. */
export const FEEDBACK_CONTACT_TYPES = [RegistrationFieldType.EMAIL, RegistrationFieldType.PHONE] as const;

/* ---------- guests: registrations and bookings ---------- */

/** Registrations of one event not anonymised yet (children included), anonymised through the registry. */
export const eventRegistrationsRetention: PolicyRetentionHandler = {
  target: "event",
  stage: "guests",
  run: async (client, eventId, limit, now) => {
    const rows = await client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "RSVP"
      WHERE "eventId" = ${eventId}
        AND ("guestEmail" IS NULL OR "guestEmail" <> 'removed+' || "id" || ${placeholderSuffix})
      ORDER BY "id"
      LIMIT ${limit}
    `;
    if (rows.length === 0) return 0;
    await anonymiseRegistrations(client, rows.map((row) => row.id), now);
    return rows.length;
  },
};

/** Registrations of one series date not anonymised yet. */
export const occurrenceRegistrationsRetention: PolicyRetentionHandler = {
  target: "occurrence",
  stage: "guests",
  run: async (client, instanceId, limit, now) => {
    const rows = await client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "RSVP"
      WHERE "eventInstanceId" = ${instanceId}
        AND ("guestEmail" IS NULL OR "guestEmail" <> 'removed+' || "id" || ${placeholderSuffix})
      ORDER BY "id"
      LIMIT ${limit}
    `;
    if (rows.length === 0) return 0;
    await anonymiseRegistrations(client, rows.map((row) => row.id), now);
    return rows.length;
  },
};

/** Bookings of one event group not anonymised yet, with their passes, answers and pass registrations. */
export const groupBookingsRetention: PolicyRetentionHandler = {
  target: "eventGroup",
  stage: "guests",
  run: async (client, groupId, limit, now) => {
    const rows = await client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PassBooking"
      WHERE "eventGroupId" = ${groupId}
        AND "contactEmail" <> 'removed+' || "id" || ${placeholderSuffix}
      ORDER BY "id"
      LIMIT ${limit}
    `;
    if (rows.length === 0) return 0;
    await anonymiseBookings(client, rows.map((row) => row.id), now);
    return rows.length;
  },
};

/** A private event's guest list (email addresses) is deleted. */
export const eventInviteRetention: PolicyRetentionHandler = {
  target: "event",
  stage: "guests",
  run: (client, eventId, limit) => client.$executeRaw`
    DELETE FROM "EventInvite" WHERE "id" IN (
      SELECT "id" FROM "EventInvite" WHERE "eventId" = ${eventId} LIMIT ${limit}
    )
  `,
};

/**
 * Email and phone answers to feedback, including responses no registration
 * points at, since they would still name the person. Other answers stay
 * with their anonymous responses unless the feedback text period removes them.
 */
export const feedbackContactRetention: PolicyRetentionHandler = {
  target: "event",
  stage: "guests",
  run: (client, eventId, limit) => client.$executeRaw`
    DELETE FROM "EventFeedbackAnswer" WHERE "id" IN (
      SELECT a."id" FROM "EventFeedbackAnswer" a
      JOIN "EventFeedbackResponse" r ON r."id" = a."responseId"
      JOIN "EventFeedbackForm" f ON f."id" = r."formId"
      WHERE f."eventId" = ${eventId} AND a."fieldType"::text IN (${Prisma.join([...FEEDBACK_CONTACT_TYPES])})
      LIMIT ${limit}
    )
  `,
};

/* ---------- answers ---------- */

/** Answers to an event's registration questions are deleted. */
export const eventAnswersRetention: PolicyRetentionHandler = {
  target: "event",
  stage: "answers",
  run: (client, eventId, limit) => client.$executeRaw`
    DELETE FROM "RsvpAnswer" WHERE "id" IN (
      SELECT a."id" FROM "RsvpAnswer" a
      JOIN "RSVP" r ON r."id" = a."rsvpId"
      WHERE r."eventId" = ${eventId}
      LIMIT ${limit}
    )
  `,
};

/** Answers to an event group's questions are deleted. */
export const groupAnswersRetention: PolicyRetentionHandler = {
  target: "eventGroup",
  stage: "answers",
  run: (client, groupId, limit) => client.$executeRaw`
    DELETE FROM "PassAnswer" WHERE "id" IN (
      SELECT a."id" FROM "PassAnswer" a
      JOIN "PassBooking" b ON b."id" = a."bookingId"
      WHERE b."eventGroupId" = ${groupId}
      LIMIT ${limit}
    )
  `,
};

/* ---------- feedback text ---------- */

/** Free-text, email and phone answers to an event's feedback are deleted; ratings and choices stay. */
export const feedbackTextRetention: PolicyRetentionHandler = {
  target: "event",
  stage: "feedbackText",
  run: (client, eventId, limit) => client.$executeRaw`
    DELETE FROM "EventFeedbackAnswer" WHERE "id" IN (
      SELECT a."id" FROM "EventFeedbackAnswer" a
      JOIN "EventFeedbackResponse" r ON r."id" = a."responseId"
      JOIN "EventFeedbackForm" f ON f."id" = r."formId"
      WHERE f."eventId" = ${eventId} AND a."fieldType"::text IN (${Prisma.join([...FEEDBACK_TEXT_FIELD_TYPES])})
      LIMIT ${limit}
    )
  `,
};
