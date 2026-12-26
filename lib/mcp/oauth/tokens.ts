import crypto from "node:crypto";

/*
 * Pure helpers for the MCP OAuth bearer values (docs/MCP.md, "OAuth for
 * hosted assistants"). Every value is 32 random bytes (256 bits),
 * base64url encoded, behind a short type prefix, so an access token can
 * never be accepted as a refresh token, a code, a client secret, a mobile
 * session token or a machine API credential. Only the SHA-256 digest of a
 * secret value is ever persisted; the client id is public.
 */

export const MCP_CLIENT_ID_PREFIX = "ymcc_";
export const MCP_CLIENT_SECRET_PREFIX = "ymcs_";
export const MCP_AUTHORIZATION_CODE_PREFIX = "ymco_";
export const MCP_ACCESS_TOKEN_PREFIX = "ymca_";
export const MCP_REFRESH_TOKEN_PREFIX = "ymcr_";

/** An authorization code lives five minutes and is used once. */
export const MCP_AUTHORIZATION_CODE_TTL_MS = 5 * 60_000;
/** Access tokens are short-lived; every request also re-checks the grant and the membership. */
export const MCP_ACCESS_TOKEN_TTL_MS = 60 * 60_000;
/** A refresh token unused for this long stops working. Each refresh issues a new one. */
export const MCP_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
/** A grant ends this long after consent, however often it is refreshed: the member connects again. */
export const MCP_GRANT_MAX_LIFETIME_MS = 180 * 24 * 60 * 60_000;
/**
 * A refresh retried with the token the latest rotation replaced, within this
 * window, is refused without revoking (a lost response, or two processes of
 * the same assistant refreshing together). Any other replay revokes the grant.
 */
export const MCP_REFRESH_REUSE_GRACE_MS = 30_000;

const VALUE = "[A-Za-z0-9_-]{43}";
const CLIENT_ID_PATTERN = new RegExp(`^${MCP_CLIENT_ID_PREFIX}${VALUE}$`);
const CLIENT_SECRET_PATTERN = new RegExp(`^${MCP_CLIENT_SECRET_PREFIX}${VALUE}$`);
const CODE_PATTERN = new RegExp(`^${MCP_AUTHORIZATION_CODE_PREFIX}${VALUE}$`);
const ACCESS_PATTERN = new RegExp(`^${MCP_ACCESS_TOKEN_PREFIX}${VALUE}$`);
const REFRESH_PATTERN = new RegExp(`^${MCP_REFRESH_TOKEN_PREFIX}${VALUE}$`);

function randomValue(prefix: string) {
  return `${prefix}${crypto.randomBytes(32).toString("base64url")}`;
}

/** Hex SHA-256: the only form in which a secret value is stored. */
export function hashMcpOAuthValue(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function generateMcpClientId() {
  return randomValue(MCP_CLIENT_ID_PREFIX);
}

export function generateMcpClientSecret() {
  const secret = randomValue(MCP_CLIENT_SECRET_PREFIX);
  return { secret, secretHash: hashMcpOAuthValue(secret) };
}

export function generateMcpAuthorizationCode() {
  const code = randomValue(MCP_AUTHORIZATION_CODE_PREFIX);
  return { code, codeHash: hashMcpOAuthValue(code) };
}

/**
 * A new access and refresh token pair. Both expiries are capped at the
 * grant's end, so a rotation never outlives it.
 */
export function generateMcpTokenPair(now: Date, grantEndsAt: Date) {
  const accessToken = randomValue(MCP_ACCESS_TOKEN_PREFIX);
  const refreshToken = randomValue(MCP_REFRESH_TOKEN_PREFIX);
  const capped = (ttlMs: number) => new Date(Math.min(now.getTime() + ttlMs, grantEndsAt.getTime()));
  return {
    accessToken,
    refreshToken,
    accessTokenHash: hashMcpOAuthValue(accessToken),
    refreshTokenHash: hashMcpOAuthValue(refreshToken),
    accessExpiresAt: capped(MCP_ACCESS_TOKEN_TTL_MS),
    refreshExpiresAt: capped(MCP_REFRESH_TOKEN_TTL_MS),
  };
}

export const isMcpClientIdShape = (value: unknown): value is string => typeof value === "string" && CLIENT_ID_PATTERN.test(value);
export const isMcpClientSecretShape = (value: unknown): value is string => typeof value === "string" && CLIENT_SECRET_PATTERN.test(value);
export const isMcpAuthorizationCodeShape = (value: unknown): value is string => typeof value === "string" && CODE_PATTERN.test(value);
export const isMcpAccessTokenShape = (value: unknown): value is string => typeof value === "string" && ACCESS_PATTERN.test(value);
export const isMcpRefreshTokenShape = (value: unknown): value is string => typeof value === "string" && REFRESH_PATTERN.test(value);

/** Reads `Authorization: Bearer <MCP access token>`; anything else is null. */
export function parseMcpAccessToken(header: string | null): string | null {
  const match = header?.trim().match(/^Bearer[ \t]+([^ \t]+)$/i);
  const token = match?.[1];
  return token && isMcpAccessTokenShape(token) ? token : null;
}

/** Constant-time comparison of two digests of equal, known length. */
export function digestsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/* ---------- PKCE (RFC 7636), S256 only ---------- */

/** A code challenge: base64url SHA-256, always 43 characters. */
export const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** A code verifier: 43 to 128 unreserved characters (RFC 7636 section 4.1). */
export const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

export function pkceChallengeFor(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Whether a verifier answers a stored S256 challenge. A malformed verifier never does. */
export function verifyPkce(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== "string" || !PKCE_VERIFIER_PATTERN.test(verifier)) return false;
  if (!PKCE_CHALLENGE_PATTERN.test(challenge)) return false;
  return digestsMatch(pkceChallengeFor(verifier), challenge);
}

/* ---------- Grant state ---------- */

export type McpGrantState = {
  revokedAt: Date | null;
  endsAt: Date;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  sessionVersion: number;
};

/** Whether a stored grant may authenticate an access token right now. */
export function isMcpAccessUsable(grant: McpGrantState, userSessionVersion: number, now = new Date()) {
  return !grant.revokedAt
    && grant.accessExpiresAt > now
    && grant.endsAt > now
    && grant.sessionVersion === userSessionVersion;
}

/** Whether a stored grant may be refreshed right now. */
export function isMcpRefreshUsable(grant: McpGrantState, userSessionVersion: number, now = new Date()) {
  return !grant.revokedAt
    && grant.refreshExpiresAt > now
    && grant.endsAt > now
    && grant.sessionVersion === userSessionVersion;
}
