import "server-only";

import type { Organisation } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkRateLimitById, recordRateLimitHit, releaseRateLimitHit, type Bucket } from "@/lib/rateLimit";
import { isActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import type { ApiWriteScope } from "@/lib/api/v1/scopes";
import type { ActionResult } from "@/app/actions/org";

/*
 * Who performs a core mutation (roadmap 7.1, docs/DECISIONS.md).
 *
 * - A `user` actor is a signed-in person. Its checks are exactly the ones
 *   the mutations have always made: membership by organisation slug, event
 *   collaborator grants, the per-account (and per-address) rate limits.
 * - An `apiClient` actor is a machine API client bound to one organisation
 *   by its credential (lib/api/v1/credentials.ts). It is authorised by that
 *   organisation plus one explicit write scope, never by a membership; it
 *   is rate limited per client and audited as `actorApiClientId`.
 *
 * The existing `...ForUser(actorUserId, input)` functions stay as wrappers
 * that refuse a missing user and call the `...ForActor` version with a user
 * actor, so the web, the dashboard and the mobile API behave as before.
 */

export type UserActor = { kind: "user"; userId: string };

export type ApiClientActor = {
  kind: "apiClient";
  apiClientId: string;
  /** The tenant, resolved solely from the credential. */
  organisationId: string;
  /** Every scope the client holds; a core mutation checks the one it needs. */
  scopes: ReadonlySet<string>;
};

export type CoreActor = UserActor | ApiClientActor;

export const SIGNED_IN_REQUIRED = "You must be signed in.";
export const INSUFFICIENT_SCOPE_MESSAGE = "This API client does not have the scope this change needs.";
export const ORGANISATION_NOT_FOUND = "Organisation not found.";
export const CONFIRMATION_EMAIL_LIMIT_MESSAGE = "This API client has sent as many registration emails as it may today. Register without notify, or try again tomorrow.";

export function userActor(userId: string): UserActor {
  return { kind: "user", userId };
}

/** An API-client actor from an authenticated machine API request (`ApiAuthContext`). */
export function apiClientActor(context: { apiClientId: string; organisationId: string; scopes: ReadonlySet<string> }): ApiClientActor {
  return { kind: "apiClient", apiClientId: context.apiClientId, organisationId: context.organisationId, scopes: new Set(context.scopes) };
}

/**
 * The `...ForUser` wrapper shape: no signed-in user is refused exactly as
 * before; otherwise the mutation runs for a user actor.
 */
export async function forSignedInUser<T>(
  actorUserId: string | null,
  run: (actor: UserActor) => Promise<ActionResult<T>>,
): Promise<ActionResult<T>> {
  if (!actorUserId) return { ok: false, error: SIGNED_IN_REQUIRED };
  return run(userActor(actorUserId));
}

/** The audit columns for an actor; exactly one is set. */
export function actorAuditFields(actor: CoreActor): { actorUserId: string | null; actorApiClientId: string | null } {
  return actor.kind === "user"
    ? { actorUserId: actor.userId, actorApiClientId: null }
    : { actorUserId: null, actorApiClientId: actor.apiClientId };
}

/** The acting account, or null for an API client (whose rows carry `actorApiClientId` instead). */
export function actorUserIdOf(actor: CoreActor): string | null {
  return actor.kind === "user" ? actor.userId : null;
}

/** An API client actor without `scope` is refused before anything is read. */
export function missingScope(actor: CoreActor, scope: ApiWriteScope): { ok: false; error: string; code: "INSUFFICIENT_SCOPE" } | null {
  if (actor.kind !== "apiClient" || actor.scopes.has(scope)) return null;
  return { ok: false, error: INSUFFICIENT_SCOPE_MESSAGE, code: "INSUFFICIENT_SCOPE" };
}

/**
 * The organisation a mutation names by slug. A user actor gets it by slug,
 * as before (membership is checked by the caller). An API client only ever
 * sees its own organisation: another organisation's slug answers exactly
 * like an unknown one, so a client cannot probe other tenants.
 */
export async function resolveActorOrganisation(actor: CoreActor, organisationSlug: string): Promise<Organisation | null> {
  if (actor.kind === "user") return prisma.organisation.findUnique({ where: { slug: organisationSlug } });
  return prisma.organisation.findFirst({ where: { slug: organisationSlug, id: actor.organisationId } });
}

/**
 * Authorise an actor for one organisation: a user through `userCheck` (the
 * membership or grant check the mutation has always made), an API client
 * through its bound organisation and `scope`. The caller has already
 * resolved the organisation with `resolveActorOrganisation`.
 */
export async function actorMayAct(
  actor: CoreActor,
  organisationId: string,
  scope: ApiWriteScope,
  userCheck: (userId: string) => Promise<boolean>,
): Promise<boolean> {
  if (actor.kind === "user") return userCheck(actor.userId);
  return actor.organisationId === organisationId && actor.scopes.has(scope);
}

/**
 * Whether the actor is over its rate limit for this mutation. A user keeps
 * the limit the mutation has always used: `per: "action"` is the per-account
 * plus per-address Server Action limit, `per: "user"` the per-account-only
 * limit used at check-in desks. An API client counts every core mutation
 * against its own `apiMutation` bucket, with no address key (integrations
 * call from one server).
 */
export async function isActorRateLimited(
  actor: CoreActor,
  userBucket: Bucket,
  per: "action" | "user" = "action",
  userSubject?: string,
): Promise<boolean> {
  if (actor.kind === "apiClient") return !(await checkRateLimitById("apiMutation", apiClientRateLimitKey(actor.apiClientId)));
  const subject = userSubject ?? actor.userId;
  return per === "user" ? isUserRateLimited(userBucket, subject) : isActionRateLimited(userBucket, subject);
}

/** Options for a core mutation that may email the guest. */
export type ActorNotifyOptions = {
  /**
   * API-client actors only: queue the email the change normally sends the
   * guest (a confirmation with the ticket link, a waitlist notice or a
   * decline). Off unless asked for, and capped per client and day
   * (docs/DECISIONS.md). A user's change always sends it, as before.
   */
  notify?: boolean;
};

export type ActorNotification =
  | { ok: true; notify: boolean; release: () => Promise<void> }
  | { ok: false; error: string; code: "CONFIRMATION_EMAIL_LIMIT" };

const noRelease = async () => {};

/**
 * Decide whether a mutation emails the guest. A user actor always does. An
 * API client does only with `notify: true`, and then one email is reserved
 * from its daily `apiConfirmationEmail` allowance before anything changes,
 * so concurrent requests cannot overshoot the cap. Call `release()` when the
 * change sent nothing (refused, duplicate, raced, no address) to give the
 * reservation back; it is a no-op when nothing was reserved.
 */
export async function reserveActorNotification(actor: CoreActor, options: ActorNotifyOptions = {}): Promise<ActorNotification> {
  if (actor.kind === "user") return { ok: true, notify: true, release: noRelease };
  if (options.notify !== true) return { ok: true, notify: false, release: noRelease };
  const key = apiClientRateLimitKey(actor.apiClientId);
  const hit = await recordRateLimitHit("apiConfirmationEmail", key);
  if (!hit) return { ok: false, error: CONFIRMATION_EMAIL_LIMIT_MESSAGE, code: "CONFIRMATION_EMAIL_LIMIT" };
  if (hit.count > hit.max) {
    await releaseRateLimitHit("apiConfirmationEmail", key);
    return { ok: false, error: CONFIRMATION_EMAIL_LIMIT_MESSAGE, code: "CONFIRMATION_EMAIL_LIMIT" };
  }
  let released = false;
  return {
    ok: true,
    notify: true,
    release: async () => {
      if (released) return;
      released = true;
      await releaseRateLimitHit("apiConfirmationEmail", key);
    },
  };
}
