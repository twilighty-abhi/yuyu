import { normalizeTrafficValue } from "@/lib/pageAnalytics/normalize";

/*
 * Campaign tags on an organiser broadcast's own links (docs/DECISIONS.md,
 * "Broadcast links carry utm tags; no tracking pixels"). Pure, so the link
 * rules can be unit-tested without Prisma.
 *
 * Only two links ever get tags: the event page and its programme. Both are
 * public pages anyone may open, and both are counted by page visits, so a
 * visit or sign-up that starts from the email shows up under its source
 * (`EventTrafficSource`). Ticket, pass, feedback, certificate, manage and
 * every other link stay exactly as they are: those carry a capability or
 * lead elsewhere, and analytics values must never travel with a capability.
 * Links the organiser typed into the message are never changed either. There
 * is no open pixel and no click redirect.
 */

export const BROADCAST_UTM_SOURCE = "yuyu";
export const BROADCAST_UTM_MEDIUM = "email";

/**
 * The `utm_campaign` of one broadcast: "b-" and its id, already in the form
 * page visits store it (lib/pageAnalytics/normalize.ts), so the Emails tab can
 * match a stored source row back to the broadcast exactly.
 */
export function broadcastCampaign(broadcastId: string): string {
  return normalizeTrafficValue(`b-${broadcastId}`);
}

/** `utm_source=yuyu&utm_medium=email&utm_campaign=b-<id>`. */
export function broadcastUtmQuery(broadcastId: string): string {
  return new URLSearchParams({
    utm_source: BROADCAST_UTM_SOURCE,
    utm_medium: BROADCAST_UTM_MEDIUM,
    utm_campaign: broadcastCampaign(broadcastId),
  }).toString();
}

/**
 * Appends the broadcast's tags to a link the caller built for the event page
 * or programme. Anything else is returned unchanged: a link that already has
 * a query or fragment (a feedback link with its ticket token, say) or a path
 * that reaches a capability page.
 */
export function withBroadcastUtm(url: string, broadcastId: string): string {
  if (!broadcastId || /[?#]/.test(url)) return url;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return url;
  }
  if (CAPABILITY_PATH.test(path)) return url;
  return `${url}?${broadcastUtmQuery(broadcastId)}`;
}

/** Pages opened with a secret in the path, or reached only from one. Never tagged. */
const CAPABILITY_PATH = /(^|\/)(ticket|pass|feedback|certificates?|manage|invite|join|reset-password|verify-email|confirm-email|keep-account|my-data|attendance|submission|api)(\/|$)/i;
