import type { ProviderWebhookConfig } from "@/lib/email/providerWebhookSettings";
import { parseBrevo, verifyBrevo } from "./brevo";
import { parseMailgun, verifyMailgun } from "./mailgun";
import { parsePostmark, verifyPostmark } from "./postmark";
import { parseSendgrid, SENDGRID_SIGNATURE_HEADER, SENDGRID_TIMESTAMP_HEADER, verifySendgrid } from "./sendgrid";
import { parseSesNotification, parseSnsMessage, signingCertUrl, subscribeUrl, verifySnsSignature } from "./ses";
import type { ProviderReport } from "./shared";

/*
 * One email-provider webhook request, checked and parsed
 * (docs/EMAIL_BOUNCES.md, "Provider webhooks"). The route handler
 * (app/api/email-events/[provider]/route.ts) loads the provider's saved
 * configuration and records the reports; this decides whether the request is
 * genuine and what it reports. Outbound fetches (only SNS: its signing
 * certificate and a subscription confirmation) go through `fetcher`, so tests
 * need no network.
 */

export type ProviderRequestResult =
  | { outcome: "reports"; reports: ProviderReport[] }
  /** A verified SNS subscription confirmation, to be confirmed by fetching this URL. */
  | { outcome: "confirm"; url: string }
  | { outcome: "unauthorised" }
  | { outcome: "invalid" };

export type Fetcher = (url: string) => Promise<{ ok: boolean; text: string }>;

export type ProviderRequest = { headers: Headers; rawBody: string; now?: Date; fetcher?: Fetcher };

const CERTIFICATE_MAX_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const CERTIFICATE_CACHE_MS = 24 * 60 * 60 * 1000;
const CERTIFICATE_CACHE_SIZE = 16;

/** Fetches an SNS URL already checked by `signingCertUrl` or `subscribeUrl`: verified TLS, no redirects, capped size and time. */
export const defaultFetcher: Fetcher = async (url) => {
  const response = await fetch(url, { method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const text = await response.text();
  return { ok: response.ok, text: text.slice(0, CERTIFICATE_MAX_BYTES + 1) };
};

type CachedCertificate = { pem: string; fetchedAt: number };

const CACHE_KEY = Symbol.for("yuyu.snsCertificateCache");

/** Shared across Next.js bundles (AGENTS.md). */
function certificateCache(): Map<string, CachedCertificate> {
  const store = globalThis as typeof globalThis & { [CACHE_KEY]?: Map<string, CachedCertificate> };
  store[CACHE_KEY] ??= new Map();
  return store[CACHE_KEY]!;
}

async function signingCertificate(url: string, fetcher: Fetcher, now: Date): Promise<string | null> {
  const cache = certificateCache();
  const cached = cache.get(url);
  if (cached && now.getTime() - cached.fetchedAt < CERTIFICATE_CACHE_MS) return cached.pem;
  const response = await fetcher(url).catch(() => null);
  if (!response?.ok || response.text.length > CERTIFICATE_MAX_BYTES || !response.text.includes("-----BEGIN CERTIFICATE-----")) return null;
  if (cache.size >= CERTIFICATE_CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(url, { pem: response.text, fetchedAt: now.getTime() });
  return response.text;
}

function parseJson(rawBody: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(rawBody) };
  } catch {
    return null;
  }
}

/** Checks one request against the provider's saved configuration and returns what it reports. */
export async function handleProviderRequest(config: ProviderWebhookConfig, request: ProviderRequest): Promise<ProviderRequestResult> {
  const now = request.now ?? new Date();
  const authorization = request.headers.get("authorization");
  switch (config.provider) {
    case "POSTMARK": {
      if (!verifyPostmark(authorization, config.secret)) return { outcome: "unauthorised" };
      const body = parseJson(request.rawBody);
      return body ? { outcome: "reports", reports: parsePostmark(body.value) } : { outcome: "invalid" };
    }
    case "BREVO": {
      if (!verifyBrevo(authorization, config.secret)) return { outcome: "unauthorised" };
      const body = parseJson(request.rawBody);
      return body ? { outcome: "reports", reports: parseBrevo(body.value) } : { outcome: "invalid" };
    }
    case "SENDGRID": {
      const signed = verifySendgrid({ signature: request.headers.get(SENDGRID_SIGNATURE_HEADER), timestamp: request.headers.get(SENDGRID_TIMESTAMP_HEADER), rawBody: request.rawBody }, config.publicKey, now);
      if (!signed) return { outcome: "unauthorised" };
      const body = parseJson(request.rawBody);
      return body ? { outcome: "reports", reports: parseSendgrid(body.value) } : { outcome: "invalid" };
    }
    case "MAILGUN": {
      // The signature is inside the body, so it is parsed (bounded by the route) before the check.
      const body = parseJson(request.rawBody);
      if (!body || !verifyMailgun(body.value, config.secret, now)) return { outcome: "unauthorised" };
      return { outcome: "reports", reports: parseMailgun(body.value) };
    }
    case "SES": {
      const body = parseJson(request.rawBody);
      const message = body ? parseSnsMessage(body.value) : null;
      if (!message || message.TopicArn !== config.topicArn) return { outcome: "unauthorised" };
      const certificateUrl = signingCertUrl(message);
      if (!certificateUrl) return { outcome: "unauthorised" };
      const pem = await signingCertificate(certificateUrl, request.fetcher ?? defaultFetcher, now);
      if (!pem || !verifySnsSignature(message, config.topicArn, pem, now)) return { outcome: "unauthorised" };
      if (message.Type === "SubscriptionConfirmation") {
        const url = subscribeUrl(message);
        return url ? { outcome: "confirm", url } : { outcome: "invalid" };
      }
      if (message.Type === "UnsubscribeConfirmation") return { outcome: "reports", reports: [] };
      const notification = parseJson(message.Message);
      return notification ? { outcome: "reports", reports: parseSesNotification(notification.value) } : { outcome: "invalid" };
    }
  }
}
