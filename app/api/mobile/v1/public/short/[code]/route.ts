import { isActionRateLimited } from "@/lib/actionRateLimit";
import { mobileOk, notFound } from "@/lib/mobile/http";
import { mobileRoute } from "@/lib/mobile/route";
import { shortLinkDtoSchema } from "@/lib/mobile/schemas";
import { isShortCodeShape } from "@/lib/shortLink";
import { resolveShortLinkTarget } from "@/lib/shortLinkResolve";

/**
 * Same rule and per-IP limit as /:shortCode; unknown, unreleased and limited
 * codes are one NOT_FOUND. Only event codes resolve here: the DTO names an
 * event, so an event group's code is NOT_FOUND too (the app has no group page).
 */
export const GET = mobileRoute<{ code: string }>("GET /api/mobile/v1/public/short/:code", async (_request, { code }) => {
  if (!isShortCodeShape(code)) return notFound();
  if (await isActionRateLimited("shortLink")) return notFound();
  const target = await resolveShortLinkTarget(code);
  if (!target || target.kind !== "event") return notFound();
  return mobileOk(shortLinkDtoSchema.parse({ orgSlug: target.orgSlug, eventSlug: target.eventSlug }));
});
