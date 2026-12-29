import "server-only";

import { OutboxStatus, type Prisma } from "@prisma/client";
import type { DeleteForUserHandler } from "@/lib/personalData/types";
import { guestDataIdentifier } from "@/lib/guestData/rules";

/**
 * Account deletion handlers for rows no foreign key ties to the `User` row:
 * they are keyed by the account's email or carry the user id inside a text
 * column. Rows linked by a foreign key go with the `User` row (cascade) or
 * keep their row with the link cleared (set null); the registry says which.
 * Used by account deletion (roadmap 2.2, lib/core/accountDeletion.ts)
 * through lib/personalData/run.ts.
 */

const emailMatch = (email: string) => ({ equals: email, mode: "insensitive" as const });

/**
 * Pending second-factor setups (`mfa:<userId>`), email verification links
 * (`email-verification:<userId>`), email change links (`email-change:<userId>`),
 * the "Keep my account" link of a pending deletion (`keep-account:<userId>`),
 * password reset links (`reset:<email>`) and guests' data request links for
 * the same address (`guest-data:<email>`, lib/guestData/rules.ts). The anonymous one-minute MFA
 * replay markers are keyed by a digest, not by the person, and expire on
 * their own.
 */
export const deleteVerificationTokens: DeleteForUserHandler = async (client, { userId, email }) => {
  const identifiers = [`mfa:${userId}`, `email-verification:${userId}`, `email-change:${userId}`, `keep-account:${userId}`, ...(email ? [`reset:${email}`, `reset:${email.toLowerCase()}`, guestDataIdentifier(email)] : [])];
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
 * Follows of organisations (docs/FOLLOWERS.md) made with the account's
 * address, confirmed or not, including those made before signing in. Rows
 * tied to the account by `userId` also go by the database cascade.
 */
export const deleteOrganisationFollowsForAccount: DeleteForUserHandler = async (client, { userId, email }) => {
  const where: Prisma.OrganisationFollowerWhereInput = email ? { OR: [{ userId }, { email: emailMatch(email) }] } : { userId };
  return (await client.organisationFollower.deleteMany({ where })).count;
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
 * Call-for-speakers proposals that are the person's own (docs/SPEAKER_CALL.md):
 * those sent while signed in to the account, and those sent signed out to the
 * account's address once it is verified, the same proof the export and the
 * "Your proposals" list use. They are deleted with their co-speakers, answers
 * and reviews. A programme speaker or session an organiser created from a
 * proposal is organiser content and stays. While the address is unverified
 * only the account's own proposals are matched, and a proposal another
 * account sent is never matched by its address.
 */
export const deleteSpeakerProposalsOfAccount: DeleteForUserHandler = async (client, { userId }) => {
  const user = await client.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true } });
  // Proposal emails are stored lower-cased (lib/speakerCall.ts).
  const verified = user?.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  const where: Prisma.SpeakerProposalWhereInput = verified ? { OR: [{ userId }, { userId: null, submitterEmail: verified }] } : { userId };
  return (await client.speakerProposal.deleteMany({ where })).count;
};
