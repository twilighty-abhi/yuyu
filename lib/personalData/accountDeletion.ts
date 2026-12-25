import "server-only";

import { OutboxStatus, type Prisma } from "@prisma/client";
import type { DeleteForUserHandler } from "@/lib/personalData/types";

/**
 * Account deletion handlers for rows no foreign key ties to the `User` row:
 * they are keyed by the account's email or carry the user id inside a text
 * column. Rows linked by a foreign key go with the `User` row (cascade) or
 * keep their row with the link cleared (set null); the registry says which.
 * Used by account deletion (roadmap 2.2) through lib/personalData/run.ts;
 * nothing calls them from a user action yet.
 */

const emailMatch = (email: string) => ({ equals: email, mode: "insensitive" as const });

/**
 * Pending second-factor setups (`mfa:<userId>`), email verification links
 * (`email-verification:<userId>`) and password reset links (`reset:<email>`).
 * The anonymous one-minute MFA replay markers are keyed by a digest, not by
 * the person, and expire on their own.
 */
export const deleteVerificationTokens: DeleteForUserHandler = async (client, { userId, email }) => {
  const identifiers = [`mfa:${userId}`, `email-verification:${userId}`, ...(email ? [`reset:${email}`, `reset:${email.toLowerCase()}`] : [])];
  return (await client.verificationToken.deleteMany({ where: { identifier: { in: [...new Set(identifiers)] } } })).count;
};

/** Co-organiser invitations addressed to the account's email, used or not. */
export const deleteCollaboratorInvitesToEmail: DeleteForUserHandler = async (client, { email }) => {
  if (!email) return 0;
  return (await client.eventCollaboratorInvite.deleteMany({ where: { email: emailMatch(email) } })).count;
};

/** Guest-list invitations to private events addressed to the account's email. */
export const deleteEventInvitesToEmail: DeleteForUserHandler = async (client, { email }) => {
  if (!email) return 0;
  return (await client.eventInvite.deleteMany({ where: { email: emailMatch(email) } })).count;
};

/** Guest-list invitations to private series addressed to the account's email. */
export const deleteSeriesInvitesToEmail: DeleteForUserHandler = async (client, { email }) => {
  if (!email) return 0;
  return (await client.seriesInvite.deleteMany({ where: { email: emailMatch(email) } })).count;
};

/**
 * Queued and logged email to the account's address (the payload's `to`).
 * A message a worker holds right now (PROCESSING) is left to finish; the
 * outbox retention clean-up removes it later with every other sent row.
 */
export const deleteOutboxMessagesToEmail: DeleteForUserHandler = async (client, { email }) => {
  if (!email) return 0;
  const addresses = [...new Set([email, email.toLowerCase()])];
  const where: Prisma.OutboxMessageWhereInput = {
    status: { not: OutboxStatus.PROCESSING },
    OR: addresses.map((address) => ({ payload: { path: ["to"], equals: address } })),
  };
  return (await client.outboxMessage.deleteMany({ where })).count;
};

/**
 * Call-for-speakers proposals sent while signed in to the account
 * (docs/SPEAKER_CALL.md): the person's own writing, deleted with its
 * co-speakers, answers and reviews. A programme speaker or session an
 * organiser created from a proposal is organiser content and stays.
 * Proposals sent signed out are matched by user id only, never by the
 * account's address, which may be unverified: those stay until the event is
 * deleted, and their manage link can withdraw them.
 */
export const deleteSpeakerProposalsOfAccount: DeleteForUserHandler = async (client, { userId }) => {
  return (await client.speakerProposal.deleteMany({ where: { userId } })).count;
};
