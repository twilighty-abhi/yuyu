import "server-only";

import crypto from "node:crypto";
import { z } from "@/lib/zod";
import { NOTION_API_ORIGIN, notionRequest } from "@/lib/integrations/notion/api";
import { NOTION_CALLBACK_PATH } from "@/lib/integrations/notion/settings";

/*
 * Notion OAuth for a public integration (the instance's Notion app) and the
 * short-lived state that ties a callback to the member who started it
 * (docs/INTEGRATIONS.md, "Notion"). The state is a random 256-bit value in
 * the authorize URL and, with who started it, for which organisation and
 * which page, in an HttpOnly cookie signed with AUTH_SECRET and scoped to the
 * callback path. It lasts 10 minutes and is used once.
 */

export const NOTION_OAUTH_COOKIE = "yuyu.notion-oauth.v1";
export const NOTION_OAUTH_COOKIE_PATH = NOTION_CALLBACK_PATH;
export const NOTION_OAUTH_MAX_AGE_SECONDS = 10 * 60;

export type NotionOAuthState = {
  nonce: string;
  userId: string;
  /** When the session that started connecting signed in: the callback must come from the same sign-in. */
  authenticatedAt: number;
  organisationId: string;
  parentPageId: string;
  reconnectId: string | null;
  expiresAt: number;
};

const stateSchema = z
  .object({
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    userId: z.string().min(1).max(128),
    authenticatedAt: z.number().int().nonnegative(),
    organisationId: z.string().min(1).max(128),
    parentPageId: z.string().regex(/^[0-9a-f]{32}$/),
    reconnectId: z.string().min(1).max(128).nullable(),
    expiresAt: z.number().int().positive(),
  })
  .strict();

function signingKey() {
  const secret = process.env.AUTH_SECRET ?? "";
  if (secret.length < 32) throw new Error("AUTH_SECRET must be configured before connecting Notion.");
  return secret;
}

function signature(payload: string) {
  return crypto.createHmac("sha256", signingKey()).update(`notion-oauth-state:${payload}`).digest("base64url");
}

/** A new state: the random value for the authorize URL and the signed cookie value. */
export function createNotionOAuthState(input: Omit<NotionOAuthState, "nonce" | "expiresAt">, now = Date.now()) {
  const state: NotionOAuthState = { ...input, nonce: crypto.randomBytes(32).toString("base64url"), expiresAt: now + NOTION_OAUTH_MAX_AGE_SECONDS * 1000 };
  const payload = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  return { nonce: state.nonce, cookie: `${payload}.${signature(payload)}` };
}

/** The state in the cookie when it is genuine, unexpired and matches the `state` Notion sent back; otherwise null. */
export function readNotionOAuthState(cookie: string | undefined, returnedState: string | null, now = Date.now()): NotionOAuthState | null {
  if (!cookie || !returnedState || cookie.length > 4096) return null;
  const [payload, provided, ...extra] = cookie.split(".");
  if (!payload || !provided || extra.length > 0) return null;
  const expected = Buffer.from(signature(payload));
  const given = Buffer.from(provided);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  let state: NotionOAuthState;
  try {
    const parsed = stateSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    if (!parsed.success) return null;
    state = parsed.data;
  } catch {
    return null;
  }
  if (state.expiresAt <= now) return null;
  const a = Buffer.from(state.nonce);
  const b = Buffer.from(returnedState);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return state;
}

/** Where the member is sent to choose the pages Yuyu may use. */
export function notionAuthorizeUrl(clientId: string, redirectUri: string, state: string) {
  const url = new URL("/v1/oauth/authorize", NOTION_API_ORIGIN);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("owner", "user");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

const tokenResponse = z
  .object({
    access_token: z.string().min(1).max(8192),
    refresh_token: z.string().min(1).max(8192).optional().nullable(),
    expires_in: z.number().int().positive().optional().nullable(),
    workspace_id: z.string().max(128).optional().nullable(),
    workspace_name: z.string().max(500).optional().nullable(),
    bot_id: z.string().max(128).optional().nullable(),
  })
  .passthrough();

export type NotionTokenGrant = { accessToken: string; refreshToken?: string; expiresAt?: string; workspaceName: string | null; workspaceId: string | null };

function toGrant(body: unknown, previousRefreshToken?: string): NotionTokenGrant {
  const parsed = tokenResponse.safeParse(body);
  if (!parsed.success) throw new Error("Notion sent an unexpected token response.");
  const { access_token, refresh_token, expires_in, workspace_name, workspace_id } = parsed.data;
  return {
    accessToken: access_token,
    refreshToken: refresh_token ?? previousRefreshToken,
    // Notion tokens have not expired so far; if a response says when one does, refresh before then.
    expiresAt: expires_in ? new Date(Date.now() + expires_in * 1000).toISOString() : undefined,
    workspaceName: workspace_name?.trim() || null,
    workspaceId: workspace_id ?? null,
  };
}

export async function exchangeNotionCode(input: { code: string; redirectUri: string; app: { clientId: string; clientSecret: string }; signal: AbortSignal }) {
  const body = await notionRequest({
    method: "POST",
    path: "/v1/oauth/token",
    auth: { basic: input.app },
    body: { grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri },
    signal: input.signal,
  });
  return toGrant(body);
}

export async function refreshNotionToken(input: { refreshToken: string; app: { clientId: string; clientSecret: string }; signal: AbortSignal }) {
  const body = await notionRequest({
    method: "POST",
    path: "/v1/oauth/token",
    auth: { basic: input.app },
    body: { grant_type: "refresh_token", refresh_token: input.refreshToken },
    signal: input.signal,
  });
  return toGrant(body, input.refreshToken);
}

/** Revoke an OAuth access token at Notion. Throws when Notion does not confirm it. */
export async function revokeNotionToken(input: { token: string; app: { clientId: string; clientSecret: string }; signal: AbortSignal }) {
  await notionRequest({ method: "POST", path: "/v1/oauth/revoke", auth: { basic: input.app }, body: { token: input.token }, signal: input.signal });
}
