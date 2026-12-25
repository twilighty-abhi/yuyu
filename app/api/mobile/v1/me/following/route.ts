import { listFollowedOrganisations } from "@/lib/core/followers";
import { absoluteUrl } from "@/lib/mobile/dto";
import { mobileOk } from "@/lib/mobile/http";
import { authedMobileRoute } from "@/lib/mobile/route";
import { followingDtoSchema } from "@/lib/mobile/schemas";

/** The organisations the caller follows (docs/FOLLOWERS.md): names and logos only. */
export const GET = authedMobileRoute("GET /api/mobile/v1/me/following", async (_request, _params, { auth, baseUrl }) => {
  const organisations = await listFollowedOrganisations(auth.userId);
  return mobileOk(followingDtoSchema.parse({
    organisations: organisations.map((row) => ({
      slug: row.slug,
      name: row.name,
      logoUrl: absoluteUrl(row.logoUrl, baseUrl),
      followingSince: row.followingSince.toISOString(),
    })),
  }));
});
