import "server-only";

import { prisma } from "@/lib/db";
import { getGoogleSsoSettings, INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { configuredPublicOrigin } from "@/lib/sameOriginGuard";

/*
 * Instance configuration of Google Sheets sync (docs/INTEGRATIONS.md,
 * "Google Sheets"). Three things must hold, all read at request time so every
 * replica applies a change at once:
 *
 * 1. A super admin turned on "Google Sheets sync" (off by default).
 * 2. The instance Google OAuth client is configured (the same client as
 *    Google sign-in: Super admin → Settings, else AUTH_GOOGLE_ID/SECRET).
 * 3. The instance has a canonical public address (NEXT_PUBLIC_BASE_URL, else
 *    AUTH_URL), so the OAuth redirect URI is fixed and never taken from a
 *    request header.
 *
 * The operator also enables the Google Sheets API on that client's project
 * and registers the redirect URI below; Yuyu cannot check either until a
 * connection is attempted.
 */

export const GOOGLE_SHEETS_CALLBACK_PATH = "/api/integrations/google-sheets/callback";
export const GOOGLE_SHEETS_START_PATH = "/api/integrations/google-sheets/start";

export type GoogleSheetsConfig = { clientId: string; clientSecret: string; redirectUri: string };

/** The redirect URI to register on the Google client, or null without a canonical address. */
export function googleSheetsRedirectUri(): string | null {
  const origin = configuredPublicOrigin();
  return origin ? `${origin}${GOOGLE_SHEETS_CALLBACK_PATH}` : null;
}

/** The super admin's switch. */
export async function isGoogleSheetsSyncEnabled(): Promise<boolean> {
  const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { googleSheetsSyncEnabled: true } });
  return row?.googleSheetsSyncEnabled === true;
}

/**
 * Everything needed to talk to Google for Sheets sync, or null when the
 * instance is not set up for it. Never throws: an unreadable client secret
 * (another MFA_ENCRYPTION_KEY) makes Sheets sync unavailable, as it does
 * Google sign-in. The secret is returned for server-side token requests only.
 */
export async function loadGoogleSheetsConfig(): Promise<GoogleSheetsConfig | null> {
  try {
    if (!(await isGoogleSheetsSyncEnabled())) return null;
    const redirectUri = googleSheetsRedirectUri();
    if (!redirectUri) return null;
    const client = await getGoogleSsoSettings();
    if (!client) return null;
    return { clientId: client.clientId, clientSecret: client.clientSecret, redirectUri };
  } catch {
    return null;
  }
}
