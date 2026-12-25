import "server-only";

import type { Prisma } from "@prisma/client";
import type { RetentionHandler, RetentionScope } from "@/lib/personalData/types";

/**
 * The `eventGroup` retention handlers: what an organiser's "Remove personal
 * details" removes once an event group has ended (lib/core/groupPersonalData.ts,
 * docs/EVENT_GROUPS.md#removing-personal-details). Each pass's minor flag,
 * age and guardian name and phone; each booking's guardian consent time and
 * wording version; every answer to the group's questions. Names, bookings,
 * registrations and check-ins stay, so counts and reports are unchanged.
 * The caller holds the group row lock and checks the group has ended.
 */

const passGuardianWhere = (groupId: string): Prisma.PassWhereInput => ({
  eventGroupId: groupId,
  OR: [{ isMinor: true }, { guardianName: { not: null } }, { guardianPhone: { not: null } }, { age: { not: null } }],
});

const bookingConsentWhere = (groupId: string): Prisma.PassBookingWhereInput => ({
  eventGroupId: groupId,
  OR: [{ guardianConsentAt: { not: null } }, { consentTextVersion: { not: null } }],
});

const groupAnswerWhere = (groupId: string): Prisma.PassAnswerWhereInput => ({ booking: { eventGroupId: groupId } });

export const passGuardianRetention: RetentionHandler = {
  counter: "guardianDetails",
  count: (client, scope: RetentionScope) => client.pass.count({ where: passGuardianWhere(scope.groupId) }),
  run: async (client, scope: RetentionScope) =>
    (await client.pass.updateMany({ where: passGuardianWhere(scope.groupId), data: { isMinor: false, guardianName: null, guardianPhone: null, age: null } })).count,
};

export const bookingConsentRetention: RetentionHandler = {
  counter: "consents",
  count: (client, scope: RetentionScope) => client.passBooking.count({ where: bookingConsentWhere(scope.groupId) }),
  run: async (client, scope: RetentionScope) =>
    (await client.passBooking.updateMany({ where: bookingConsentWhere(scope.groupId), data: { guardianConsentAt: null, consentTextVersion: null } })).count,
};

export const groupAnswerRetention: RetentionHandler = {
  counter: "answers",
  count: (client, scope: RetentionScope) => client.passAnswer.count({ where: groupAnswerWhere(scope.groupId) }),
  run: async (client, scope: RetentionScope) => (await client.passAnswer.deleteMany({ where: groupAnswerWhere(scope.groupId) })).count,
};
