import type { ProviderWebhookConfig } from "@/lib/email/providerWebhookSettings";
import { parseBrevo, verifyBrevo } from "./brevo";
import { mailgunReplayKey, parseMailgun, verifyMailgun } from "./mailgun";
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
  | { outcome: "invalid" }
  /** The check could not finish (the replay store failed); the provider should retry. */
  | { outcome: "unavailable" };

export type Fetcher = (url: string) => Promise<{ ok: boolean; text: string }>;

/**
 * Claims a provider's one-time signature token (lib/core/emailProviderEvents.ts,
 * `claimProviderToken`). True when the token is new, or was claimed before by
 * the same payload (a provider retry); false when another payload already
 * used it. `expires` is when the signature stops being accepted anyway.
 */
export type ClaimToken = (claim: { provider: "MAILGUN"; token: string; payloadDigest: string; expires: Date }) => Promise<boolean>;

export type ProviderRequest = { headers: Headers; rawBody: string; now?: Date; fetcher?: Fetcher; claimToken?: ClaimToken };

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

/*
 * SNS signing certificates. A request can name any certificate URL on its
 * topic's regional SNS host before its signature can be checked, so:
 *
 * - Only a certificate that has verified a signature joins the day-long
 *   cache (16 entries). Unknown URLs can never push the genuine one out.
 * - A certificate fetched but not yet used for a verified signature, and a
 *   failed fetch, wait in a separate short-lived cache (64 entries, 10
 *   minutes), so repeating a request does not repeat its fetch.
 * - Concurrent requests for the same URL share one fetch.
 */
type CachedCertificate = { pem: string; fetchedAt: number };
type PendingCertificate = { pem: string | null; fetchedAt: number };
type CertificateCaches = {
  verified: Map<string, CachedCertificate>;
  pending: Map<string, PendingCertificate>;
  inflight: Map<string, Promise<string | null>>;
};

const PENDING_CACHE_MS = 10 * 60 * 1000;
const PENDING_CACHE_SIZE = 64;

const CACHE_KEY = Symbol.for("yuyu.snsCertificateCaches");

/** Shared across Next.js bundles (AGENTS.md). */
function certificateCaches(): CertificateCaches {
  const store = globalThis as typeof globalThis & { [CACHE_KEY]?: CertificateCaches };
  store[CACHE_KEY] ??= { verified: new Map(), pending: new Map(), inflight: new Map() };
  return store[CACHE_KEY]!;
}

/** Empties the certificate caches (tests). */
export function resetSnsCertificateCaches(): void {
  const caches = certificateCaches();
  caches.verified.clear();
  caches.pending.clear();
  caches.inflight.clear();
}

function remember<T>(cache: Map<string, T>, size: number, url: string, value: T) {
  cache.delete(url);
  if (cache.size >= size) cache.delete(cache.keys().next().value!);
  cache.set(url, value);
}

async function fetchCertificate(url: string, fetcher: Fetcher): Promise<string | null> {
  const response = await fetcher(url).catch(() => null);
  if (!response?.ok || response.text.length > CERTIFICATE_MAX_BYTES || !response.text.includes("-----BEGIN CERTIFICATE-----")) return null;
  return response.text;
}

async function signingCertificate(url: string, fetcher: Fetcher, now: Date): Promise<{ pem: string; verified: boolean } | null> {
  const caches = certificateCaches();
  const verified = caches.verified.get(url);
  if (verified && now.getTime() - verified.fetchedAt < CERTIFICATE_CACHE_MS) return { pem: verified.pem, verified: true };
  const pending = caches.pending.get(url);
  if (pending && now.getTime() - pending.fetchedAt < PENDING_CACHE_MS) return pending.pem ? { pem: pending.pem, verified: false } : null;
  let fetching = caches.inflight.get(url);
  if (!fetching) {
    fetching = fetchCertificate(url, fetcher).finally(() => caches.inflight.delete(url));
    caches.inflight.set(url, fetching);
  }
  const pem = await fetching;
  remember(caches.pending, PENDING_CACHE_SIZE, url, { pem, fetchedAt: now.getTime() });
  return pem ? { pem, verified: false } : null;
}

/** A certificate that has just verified a signature: kept for a day. */
function rememberVerifiedCertificate(url: string, pem: string, now: Date) {
  const caches = certificateCaches();
  caches.pending.delete(url);
  remember(caches.verified, CERTIFICATE_CACHE_SIZE, url, { pem, fetchedAt: now.getTime() });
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
      // Mailgun's HMAC covers only timestamp and token, not the event, so a
      // seen signature must not carry another event: each token is good for
      // one payload (its retries included) while its timestamp is accepted.
      const replay = mailgunReplayKey(body.value);
      if (!replay || !request.claimToken) return { outcome: "unauthorised" };
      let claimed: boolean;
      try {
        claimed = await request.claimToken({ provider: "MAILGUN", ...replay });
      } catch {
        return { outcome: "unavailable" };
      }
      if (!claimed) return { outcome: "unauthorised" };
      return { outcome: "reports", reports: parseMailgun(body.value) };
    }
    case "SES": {
      const body = parseJson(request.rawBody);
      const message = body ? parseSnsMessage(body.value) : null;
      if (!message || message.TopicArn !== config.topicArn) return { outcome: "unauthorised" };
      const certificateUrl = signingCertUrl(message);
      if (!certificateUrl) return { outcome: "unauthorised" };
      const certificate = await signingCertificate(certificateUrl, request.fetcher ?? defaultFetcher, now);
      if (!certificate || !verifySnsSignature(message, config.topicArn, certificate.pem, now)) return { outcome: "unauthorised" };
      if (!certificate.verified) rememberVerifiedCertificate(certificateUrl, certificate.pem, now);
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
