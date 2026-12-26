import "server-only";

import { IntegrationProvider } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { requireIntegrationAdmin, type IntegrationActor } from "@/lib/core/integrations";
import { saveIntegrationConnection } from "@/lib/integrations/connections";
import { loadGoogleSheetsConfig } from "@/lib/integrations/google/config";
import { createPkcePair, exchangeGoogleCode, GoogleConnectError, googleAccountLabel, googleAuthorizeUrl } from "@/lib/integrations/google/oauth";
import { isStateFresh, newOAuthState, openOAuthState, sealOAuthState, stateMatches } from "@/lib/integrations/google/state";
import { MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION } from "@/lib/integrations/providers";

/*
 * Connecting a Google account for Sheets sync (docs/INTEGRATIONS.md,
 * "Google Sheets"). The route handlers in app/api/integrations/google-sheets
 * only read the session and cookies and apply what these return.
 *
 * Start: an owner or admin (`integrations.manage`) with a sign-in in the last
 * ten minutes, on an instance where a super admin turned Sheets sync on, is
 * sent to Google's consent screen for the `drive.file` scope; the state and
 * PKCE verifier are sealed into a cookie bound to the member and organisation.
 *
 * Callback: the same member, the same state, within ten minutes, still holding
 * `integrations.manage`. The code is exchanged, the tokens are saved encrypted
 * by saveIntegrationConnection (which audits INTEGRATION_CONNECTED or
 * _RECONNECTED with the scope name only), and the member returns to
 * Settings → Integrations with a fixed result code. No token, code or Google
 * message ever reaches a URL, a log or the audit log.
 */

/** Result codes shown on Settings → Integrations (`?google=`). */
export const GOOGLE_CONNECT_RESULTS = [
  "connected",
  "reconnected",
  "cancelled",
  "expired",
  "failed",
  "scope",
  "reauth",
  "unavailable",
  "limit",
  "not-found",
  "denied",
] as const;
export type GoogleConnectResult = (typeof GOOGLE_CONNECT_RESULTS)[number];

export type GoogleConnectStep = {
  /** Where to send the browser: Google's consent screen or a same-origin path. */
  redirect: string;
  /** A sealed state to set as the cookie (start only). */
  state?: string;
};

const EXCHANGE_TIMEOUT_MS = 10_000;
const LABEL_TIMEOUT_MS = 5_000;

const startSchema = z
  .object({ organisation: z.string().trim().min(1).max(128), reconnect: z.string().trim().min(1).max(128).optional() })
  .strict();
const callbackSchema = z.object({
  state: z.string().max(200).optional(),
  code: z.string().min(1).max(2048).optional(),
  error: z.string().max(200).optional(),
});

export function integrationsSettingsPath(organisationSlug: string, result?: GoogleConnectResult) {
  const path = `/dashboard/${encodeURIComponent(organisationSlug)}/settings/integrations`;
  return result ? `${path}?google=${result}` : path;
}

export async function startGoogleSheetsConnect(actor: IntegrationActor, query: Record<string, string>): Promise<GoogleConnectStep> {
  const parsed = startSchema.safeParse(query);
  if (!parsed.success) return { redirect: "/dashboard" };
  const slug = parsed.data.organisation;
  if (!actor.userId) return { redirect: `/login?callbackUrl=${encodeURIComponent(integrationsSettingsPath(slug))}` };
  const access = await requireIntegrationAdmin(actor.userId, slug);
  if (!access.ok) return { redirect: integrationsSettingsPath(slug, "denied") };
  const settings = (result: GoogleConnectResult) => ({ redirect: integrationsSettingsPath(access.organisation.slug, result) });

  const config = await loadGoogleSheetsConfig();
  if (!config) return settings("unavailable");
  // Connecting decides where guests' details may be copied: ask for a recent sign-in first.
  if (!actor.recentSignIn) return settings("reauth");

  const reconnectId = parsed.data.reconnect ?? null;
  if (reconnectId) {
    const existing = await prisma.integrationConnection.findFirst({
      where: { id: reconnectId, organisationId: access.organisation.id, provider: IntegrationProvider.GOOGLE_SHEETS },
      select: { id: true },
    });
    if (!existing) return settings("not-found");
  } else {
    const count = await prisma.integrationConnection.count({ where: { organisationId: access.organisation.id } });
    if (count >= MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION) return settings("limit");
  }

  const state = newOAuthState();
  const pkce = createPkcePair();
  const sealed = sealOAuthState({
    v: 1,
    state,
    verifier: pkce.verifier,
    userId: access.userId,
    organisationId: access.organisation.id,
    reconnectId,
    issuedAt: Date.now(),
  });
  return { redirect: googleAuthorizeUrl(config, state, pkce.challenge), state: sealed };
}

export async function completeGoogleSheetsConnect(userId: string | null, sealedState: string | undefined, query: Record<string, string>): Promise<GoogleConnectStep> {
  const record = openOAuthState(sealedState);
  if (!record) return { redirect: "/dashboard" };
  const organisation = await prisma.organisation.findUnique({ where: { id: record.organisationId }, select: { slug: true } });
  if (!organisation) return { redirect: "/dashboard" };
  const settings = (result: GoogleConnectResult) => ({ redirect: integrationsSettingsPath(organisation.slug, result) });

  const parsed = callbackSchema.safeParse(query);
  if (!parsed.success) return settings("failed");
  // The same browser (the cookie), the same member and the same state, within ten minutes.
  if (!userId || userId !== record.userId) return settings("failed");
  if (!stateMatches(record.state, parsed.data.state)) return settings("failed");
  if (!isStateFresh(record)) return settings("expired");
  if (parsed.data.error) return settings(parsed.data.error === "access_denied" ? "cancelled" : "failed");
  if (!parsed.data.code) return settings("failed");

  const access = await requireIntegrationAdmin(userId, organisation.slug);
  if (!access.ok || access.organisation.id !== record.organisationId) return settings("denied");
  const config = await loadGoogleSheetsConfig();
  if (!config) return settings("unavailable");

  let exchange: Awaited<ReturnType<typeof exchangeGoogleCode>>;
  try {
    exchange = await exchangeGoogleCode(config, parsed.data.code, record.verifier, AbortSignal.timeout(EXCHANGE_TIMEOUT_MS));
  } catch (error) {
    // The reason only: never Google's text.
    console.warn("[integrations] a Google Sheets connection could not be completed", { reason: error instanceof GoogleConnectError ? error.reason : "unexpected" });
    return settings(error instanceof GoogleConnectError && error.reason === "scope_missing" ? "scope" : "failed");
  }

  const accountLabel = await googleAccountLabel(exchange.credentials.accessToken, AbortSignal.timeout(LABEL_TIMEOUT_MS));
  const saved = await saveIntegrationConnection({
    organisationId: record.organisationId,
    provider: IntegrationProvider.GOOGLE_SHEETS,
    accountLabel,
    credentials: exchange.credentials,
    scopes: exchange.scopes,
    connectedByUserId: userId,
    replaceConnectionId: record.reconnectId ?? undefined,
  }).catch(() => null);
  if (!saved?.ok) {
    // Nothing was stored. The grant is not revoked here: Google revokes a
    // grant per account and client, which would also cut off another
    // connection of the same Google account (another organisation's, or the
    // one being replaced).
    return settings(saved?.error === "limit" ? "limit" : saved?.error === "not-found" ? "not-found" : "failed");
  }
  return settings(saved.reconnected ? "reconnected" : "connected");
}
