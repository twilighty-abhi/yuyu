import { setAgendaStar } from "@/lib/core/agenda";
import { findOwnRegistration, loadMyAgenda } from "@/lib/mobile/agenda";
import { mobileActionError, mobileOk, notFound } from "@/lib/mobile/http";
import { authedMobileRoute } from "@/lib/mobile/route";

type Params = { rsvpId: string; sessionId: string };

/*
 * Star (PUT) or unstar (DELETE) one session in the caller's own agenda.
 * Both are idempotent and answer the updated agenda. Anyone else's RSVP, an
 * unknown session or one that isn't published is NOT_FOUND.
 */

function change(starred: boolean) {
  return authedMobileRoute<Params>(
    `${starred ? "PUT" : "DELETE"} /api/mobile/v1/me/registrations/:rsvpId/agenda/:sessionId`,
    async (_request, { rsvpId, sessionId }, { auth }) => {
      if (!(await findOwnRegistration(auth.userId, rsvpId))) return notFound();
      const result = await setAgendaStar({ kind: "user", userId: auth.userId }, { rsvpId, sessionId, starred });
      if (!result.ok) return mobileActionError(result);
      const agenda = await loadMyAgenda(auth.userId, rsvpId);
      return agenda ? mobileOk(agenda) : notFound();
    },
  );
}

export const PUT = change(true);
export const DELETE = change(false);
