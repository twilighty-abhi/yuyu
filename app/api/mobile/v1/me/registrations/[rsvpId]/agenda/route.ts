import { loadMyAgenda } from "@/lib/mobile/agenda";
import { mobileOk, notFound } from "@/lib/mobile/http";
import { authedMobileRoute } from "@/lib/mobile/route";

type Params = { rsvpId: string };

/** The caller's own registration's agenda: starred, published sessions at live times with clashes. Anyone else's RSVP is NOT_FOUND. */
export const GET = authedMobileRoute<Params>("GET /api/mobile/v1/me/registrations/:rsvpId/agenda", async (_request, { rsvpId }, { auth }) => {
  const agenda = await loadMyAgenda(auth.userId, rsvpId);
  return agenda ? mobileOk(agenda) : notFound();
});
