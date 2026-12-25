import { EmailSuppressionSource } from "@prisma/client";
import { readBoundedText } from "@/lib/boundedBody";
import { claimProviderToken, recordReportedFeedback } from "@/lib/core/emailProviderEvents";
import { emailKeysConfigured } from "@/lib/email/emailKey";
import { defaultFetcher, handleProviderRequest } from "@/lib/email/providerEvents";
import { loadProviderWebhook, providerFromPath } from "@/lib/email/providerWebhookSettings";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
 * Signed email-provider event webhooks (docs/EMAIL_BOUNCES.md, "Provider
 * webhooks"; roadmap 1.3, source 3): SES through SNS, Postmark, SendGrid,
 * Mailgun and Brevo report bounces and spam complaints here, and Yuyu records
 * them through lib/core/emailProviderEvents.ts.
 *
 * - The provider's own servers call it: no session, cookie or same-origin
 *   check. Each request is checked the provider's way (lib/email/providerEvents)
 *   against the value a super-admin saved; failure is one generic 401.
 * - A provider that is unknown or not turned on answers one plain 404,
 *   checked before anything else, so the endpoint does not reveal which
 *   providers are turned on.
 * - Bodies are capped; the global API limit per address applies (proxy.ts).
 *   Providers retry anything but a 2xx, and every report is idempotent, so a
 *   database error answers 500 and the retry records it.
 * - Nothing about a request (addresses, references, secrets, bodies) is
 *   logged; responses carry no detail.
 */

const MAX_BODY_BYTES = 2 * 1024 * 1024;

const NO_STORE = { "Cache-Control": "no-store" } as const;

function json(body: Record<string, unknown>, status: number) {
  return Response.json(body, { status, headers: NO_STORE });
}

const notFound = () => json({ error: "Not found." }, 404);

export async function POST(request: Request, context: RouteContext<"/api/email-events/[provider]">) {
  const { provider: segment } = await context.params;
  const provider = providerFromPath(segment);
  if (!provider) return notFound();

  let config;
  try {
    config = await loadProviderWebhook(provider);
  } catch {
    return json({ error: "Temporarily unavailable." }, 503);
  }
  if (!config) return notFound();
  // Production always has MFA_ENCRYPTION_KEY; without it nothing can be keyed.
  if (!emailKeysConfigured()) return json({ error: "Temporarily unavailable." }, 503);

  const read = await readBoundedText(request, MAX_BODY_BYTES);
  if ("tooLarge" in read) return json({ error: "Request too large." }, 413);
  if (!("text" in read)) return json({ error: "Invalid request." }, 400);

  const result = await handleProviderRequest(config, { headers: request.headers, rawBody: read.text, claimToken: claimProviderToken });
  if (result.outcome === "unauthorised") return json({ error: "Unauthorized." }, 401);
  if (result.outcome === "unavailable") return json({ error: "Temporarily unavailable." }, 503);
  if (result.outcome === "invalid") return json({ error: "Invalid request." }, 400);
  if (result.outcome === "confirm") {
    // A verified SNS subscription confirmation for the saved topic.
    const confirmed = await defaultFetcher(result.url).then((response) => response.ok).catch(() => false);
    return confirmed ? json({ ok: true }, 200) : json({ error: "Could not confirm the subscription." }, 502);
  }

  try {
    await recordReportedFeedback(result.reports, EmailSuppressionSource.PROVIDER_WEBHOOK);
  } catch {
    console.error(`[email-events] ${segment} reports could not be recorded; the provider will retry`);
    return json({ error: "Could not record the events." }, 500);
  }
  return json({ ok: true }, 200);
}
