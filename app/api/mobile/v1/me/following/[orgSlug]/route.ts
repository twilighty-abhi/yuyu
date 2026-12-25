import crypto from "node:crypto";
import { followOrganisationForUser, unfollowOrganisationForUser } from "@/lib/core/followers";
import { checkRateLimitById } from "@/lib/rateLimit";
import { mobileActionError, mobileError, mobileOk, notFound } from "@/lib/mobile/http";
import { authedMobileRoute } from "@/lib/mobile/route";
import { followResultDtoSchema } from "@/lib/mobile/schemas";
import { startOutboxWorker } from "@/lib/outboxWorker";

/*
 * Follow and unfollow an organisation from the app (docs/FOLLOWERS.md),
 * through the same core as the website. A verified account follows at once;
 * otherwise a confirmation email goes to the account's address. Both are
 * idempotent. The organisation is named by its public slug.
 */

function validSlug(slug: string | undefined): slug is string {
  return Boolean(slug && slug.length <= 120);
}

/** The same per-user `follow` counter as the website's actions (isUserRateLimited). */
async function limited(userId: string) {
  const subject = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
  return !(await checkRateLimitById("follow", `user:${subject}`));
}

export const PUT = authedMobileRoute<{ orgSlug: string }>("PUT /api/mobile/v1/me/following/:orgSlug", async (_request, { orgSlug }, { auth }) => {
  if (!validSlug(orgSlug)) return notFound();
  if (await limited(auth.userId)) return mobileError("RATE_LIMITED");
  const result = await followOrganisationForUser(auth.userId, { organisationSlug: orgSlug, source: "mobile_app" });
  if (!result.ok) return mobileActionError(result);
  if (result.data?.status === "confirmation_sent") startOutboxWorker();
  return mobileOk(followResultDtoSchema.parse({ status: result.data?.status ?? "following" }));
});

export const DELETE = authedMobileRoute<{ orgSlug: string }>("DELETE /api/mobile/v1/me/following/:orgSlug", async (_request, { orgSlug }, { auth }) => {
  if (!validSlug(orgSlug)) return notFound();
  if (await limited(auth.userId)) return mobileError("RATE_LIMITED");
  const result = await unfollowOrganisationForUser(auth.userId, { organisationSlug: orgSlug });
  if (!result.ok) return mobileActionError(result);
  return mobileOk(null);
});
