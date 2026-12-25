import { EventPermission } from "@prisma/client";

/*
 * Pure judging permission rules (docs/HACKATHON.md), shared by the event
 * dashboard context, the judging resolvers, and unit tests.
 *
 * JUDGE is deliberately isolated: it opens the judging workspace and nothing
 * else. No other permission check in the app ever treats JUDGE as one of its
 * grants, and a collaborator whose only grant is JUDGE is a "judge-only"
 * viewer who must see no guests, answers, emails, check-in, or editing.
 *
 * REVIEW_PROPOSALS (call for speakers review, docs/SPEAKER_CALL.md) is
 * isolated in the same way: it never counts as an organiser grant. It is
 * reserved and cannot be assigned yet (RESERVED_EVENT_GRANTS).
 */

/** Grants that open one isolated workspace and satisfy no other check. */
export const ISOLATED_EVENT_GRANTS: readonly EventPermission[] = [EventPermission.JUDGE, EventPermission.REVIEW_PROPOSALS];

const isIsolated = (permission: EventPermission) => ISOLATED_EVENT_GRANTS.includes(permission);

export type JudgingPermissions = {
  /** Org owner/admin, or an event collaborator with the JUDGE grant. */
  canJudge: boolean;
  /** Rubric, settings, assignments, awards, results: org owner/admin only (same check as RSVP actions). */
  canManageJudging: boolean;
  /** A collaborator whose grants are exactly [JUDGE] and who is not an organisation member. */
  isJudgeOnly: boolean;
};

/**
 * @param isAdmin organisation OWNER/ADMIN
 * @param isMember any organisation membership (MEMBER, ADMIN, or OWNER)
 * @param grant the caller's collaborator permissions on this one event ([] when none)
 */
export function judgingPermissionsFor(isAdmin: boolean, isMember: boolean, grant: readonly EventPermission[]): JudgingPermissions {
  const hasJudge = grant.includes(EventPermission.JUDGE);
  return {
    canJudge: isAdmin || hasJudge,
    canManageJudging: isAdmin,
    // Another isolated grant beside JUDGE opens nothing more on the dashboard.
    isJudgeOnly: !isAdmin && !isMember && hasJudge && grant.every(isIsolated),
  };
}

/** Whether a grant carries anything besides the isolated grants (organiser surfaces outside the judging workspace). */
export function hasNonJudgePermission(grant: readonly EventPermission[]): boolean {
  return grant.some((permission) => !isIsolated(permission));
}
