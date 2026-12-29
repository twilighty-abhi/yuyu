import "server-only";

import type { Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { getMembership, orgPermissionsFor } from "@/lib/permissions";
import { consumeMfaCode, consumeRecoveryCode, decryptMfaSecret } from "@/lib/mfa";
import { attemptSecondFactor, mfaLockedMessage } from "@/lib/mfaLockout";
import { loadMcpSettings } from "@/lib/mcp/settings";
import {
  MCP_TOKEN_ENDPOINT_AUTH_METHODS,
  isMcpResource,
  mcpResourceUrl,
  type McpTokenEndpointAuthMethod,
} from "@/lib/mcp/oauth/metadata";
import {
  MAX_REDIRECT_URIS,
  buildAuthorizationRedirect,
  redirectDestinationLabel,
  checkRedirectUri,
  checkRegisteredRedirectUris,
  matchRegisteredRedirectUri,
} from "@/lib/mcp/oauth/redirectUris";
import { recordRateLimitHit } from "@/lib/rateLimit";
import { reportOpsAlert } from "@/lib/opsAlerts";
import {
  MCP_OAUTH_BASE_SCOPE,
  mcpScopesAllowedBy,
  normaliseMcpOAuthScopes,
  parseRequestedMcpScopes,
  type McpOAuthScope,
} from "@/lib/mcp/oauth/scopes";
import {
  MCP_AUTHORIZATION_CODE_TTL_MS,
  MCP_GRANT_MAX_LIFETIME_MS,
  MCP_REFRESH_REUSE_GRACE_MS,
  PKCE_CHALLENGE_PATTERN,
  digestsMatch,
  generateMcpAuthorizationCode,
  generateMcpClientId,
  generateMcpClientSecret,
  generateMcpTokenPair,
  hashMcpOAuthValue,
  isMcpAccessTokenShape,
  isMcpAuthorizationCodeShape,
  isMcpClientIdShape,
  isMcpRefreshTokenShape,
  isMcpRefreshUsable,
  verifyPkce,
} from "@/lib/mcp/oauth/tokens";
import type { PresentedClient } from "@/lib/mcp/oauth/http";

/*
 * OAuth 2.1 for hosted AI assistants on the MCP server (roadmap 8.2 part C,
 * docs/MCP.md "OAuth for hosted assistants"). Every mutation of the
 * authorization server lives here; the routes, the consent page and its
 * Server Actions are thin.
 *
 * - Dynamic client registration (RFC 7591) with strict redirect URIs
 *   (lib/mcp/oauth/redirectUris.ts).
 * - Authorization code with PKCE, S256 only. Codes live five minutes, are
 *   stored as digests and are single use; presenting one again revokes the
 *   grant it produced.
 * - The member consents for exactly one organisation where MCP is on, with
 *   a fresh second factor when the account has one, else a recent sign-in.
 * - Short-lived access tokens and rotating refresh tokens, stored as
 *   digests; a reused refresh token revokes the grant.
 * - A grant acts as the member: lib/mcp/oauth/authenticate.ts intersects
 *   its scopes with the member's current permissions on every request.
 *
 * Token, code and secret values are never logged, audited or returned in
 * an error.
 */

/* ---------- Dynamic client registration (RFC 7591) ---------- */

const registrationSchema = z.object({
  // Counted again after duplicates are removed (checkRegisteredRedirectUris);
  // this bound only stops a huge array before that.
  redirect_uris: z.array(z.string()).min(1).max(MAX_REDIRECT_URIS * 4),
  token_endpoint_auth_method: z.string().max(64).optional(),
  grant_types: z.array(z.string().max(64)).max(10).optional(),
  response_types: z.array(z.string().max(64)).max(10).optional(),
  client_name: z.string().max(500).optional(),
  client_uri: z.string().max(2000).optional(),
  software_id: z.string().max(200).optional(),
  software_version: z.string().max(100).optional(),
});

export const MCP_CLIENT_NAME_MAX = 80;
const UNNAMED_CLIENT = "Unnamed assistant";

/**
 * A declared client name made safe to show: control, formatting and
 * bidirectional characters removed (so a name cannot reorder the text
 * around it), whitespace collapsed, at most MCP_CLIENT_NAME_MAX characters.
 */
export function cleanMcpClientName(value: string | undefined): string {
  const cleaned = (value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...cleaned].slice(0, MCP_CLIENT_NAME_MAX).join("").trim() || UNNAMED_CLIENT;
}

/** A declared client home page, kept only when it is a plain https URL. */
function cleanClientUri(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

function cleanShortText(value: string | undefined, max: number): string | null {
  const cleaned = value?.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

export type RegistrationResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string }
  /** Too many registrations nobody has used yet, instance-wide: try again later. */
  | { ok: false; error: "temporarily_unavailable"; description: string };

/**
 * Registrations nobody has used yet (no consent or token exchange), counted
 * across the whole instance. Above this, registration answers
 * `temporarily_unavailable` until the hourly clean-up removes stale ones
 * (lib/mcp/oauth/cleanup.ts), and the operators are told once a day. Real
 * assistants consent within minutes of registering, so the ceiling is far
 * above what people connecting can reach.
 */
export const MCP_OAUTH_UNUSED_CLIENT_CEILING = 2_000;
export const MCP_OAUTH_REGISTRATION_PAUSED = "Registration is paused for a while. Try again later.";

/** Tells the operators once a day (across replicas, through the rate limiter) that registration hit its ceiling. Never throws. */
async function reportRegistrationCeiling() {
  try {
    const hit = await recordRateLimitHit("mcpOAuthRegisterCeilingAlert", "instance");
    if (hit?.count !== 1) return;
    reportOpsAlert({
      level: "warning",
      source: "mcp",
      title: "AI assistant registration paused: too many unused client registrations",
      context: { ceiling: MCP_OAUTH_UNUSED_CLIENT_CEILING },
    });
  } catch {
    // Alerting is best effort.
  }
}

/**
 * Registers a client. Unknown metadata is ignored, as RFC 7591 allows;
 * `logo_uri`, `contacts` and the policy links are not stored, so the
 * consent screen never loads another site's image. Without a
 * `token_endpoint_auth_method` the RFC default, `client_secret_basic`,
 * applies and a secret is issued (shown once, stored as a digest).
 */
export async function registerMcpOAuthClient(input: unknown, now = new Date()): Promise<RegistrationResult> {
  const parsed = registrationSchema.safeParse(input);
  if (!parsed.success) {
    const redirectIssue = parsed.error.issues.some((issue) => issue.path[0] === "redirect_uris");
    return redirectIssue
      ? { ok: false, error: "invalid_redirect_uri", description: `Send between 1 and ${MAX_REDIRECT_URIS} redirect URIs.` }
      : { ok: false, error: "invalid_client_metadata", description: "The client metadata is invalid." };
  }
  const data = parsed.data;
  const redirectUris = [...new Set(data.redirect_uris)];
  const uriCheck = checkRegisteredRedirectUris(redirectUris);
  if (!uriCheck.ok) return { ok: false, error: "invalid_redirect_uri", description: uriCheck.reason };
  const method = (data.token_endpoint_auth_method ?? "client_secret_basic") as McpTokenEndpointAuthMethod;
  if (!(MCP_TOKEN_ENDPOINT_AUTH_METHODS as readonly string[]).includes(method)) {
    return { ok: false, error: "invalid_client_metadata", description: "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic." };
  }
  if (data.grant_types && data.grant_types.some((type) => type !== "authorization_code" && type !== "refresh_token")) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the authorization_code and refresh_token grant types are supported." };
  }
  if (data.grant_types && !data.grant_types.includes("authorization_code")) {
    return { ok: false, error: "invalid_client_metadata", description: "The authorization_code grant type is required." };
  }
  if (data.response_types && data.response_types.some((type) => type !== "code")) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the code response type is supported." };
  }

  // Checked after the metadata, so a malformed request costs no count.
  const unused = await prisma.mcpOAuthClient.count({ where: { lastUsedAt: null } });
  if (unused >= MCP_OAUTH_UNUSED_CLIENT_CEILING) {
    await reportRegistrationCeiling();
    return { ok: false, error: "temporarily_unavailable", description: MCP_OAUTH_REGISTRATION_PAUSED };
  }

  const clientId = generateMcpClientId();
  const secret = method === "none" ? null : generateMcpClientSecret();
  const clientName = cleanMcpClientName(data.client_name);
  const clientUri = cleanClientUri(data.client_uri);
  const softwareId = cleanShortText(data.software_id, 200);
  const softwareVersion = cleanShortText(data.software_version, 100);
  await prisma.mcpOAuthClient.create({
    data: {
      clientId,
      clientSecretHash: secret?.secretHash ?? null,
      tokenEndpointAuthMethod: method,
      clientName,
      clientUri,
      redirectUris,
      softwareId,
      softwareVersion,
      createdAt: now,
    },
  });
  return {
    ok: true,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      ...(secret ? { client_secret: secret.secret, client_secret_expires_at: 0 } : {}),
      client_name: clientName,
      ...(clientUri ? { client_uri: clientUri } : {}),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      ...(softwareId ? { software_id: softwareId } : {}),
      ...(softwareVersion ? { software_version: softwareVersion } : {}),
    },
  };
}

/* ---------- Authorization requests ---------- */

/** The authorization request's parameters as they arrived (query string or the consent form). */
export const authorizationRequestSchema = z.object({
  response_type: z.string().max(64).optional(),
  client_id: z.string().max(200).optional(),
  redirect_uri: z.string().max(2000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(32).optional(),
  state: z.string().max(1000).optional(),
  scope: z.string().max(1000).optional(),
  resource: z.string().max(2000).optional(),
}).strict();

export type AuthorizationRequestParams = z.infer<typeof authorizationRequestSchema>;

/** Reads the parameters from a URL query; a parameter sent twice makes the request invalid. */
export function authorizationParamsFrom(search: Record<string, string | string[] | undefined>): AuthorizationRequestParams | null {
  const picked: Record<string, string> = {};
  for (const key of Object.keys(authorizationRequestSchema.shape)) {
    const value = search[key];
    if (Array.isArray(value)) return null;
    if (typeof value === "string" && value !== "") picked[key] = value;
  }
  const parsed = authorizationRequestSchema.safeParse(picked);
  return parsed.success ? parsed.data : null;
}

export type McpClientSummary = {
  id: string;
  clientId: string;
  clientName: string;
  clientUri: string | null;
};

export type ValidAuthorizationRequest = {
  client: McpClientSummary;
  /** The redirect URI exactly as the request sent it. */
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
  /** What the client asked for, known scopes only, always with mcp:use. */
  scopes: McpOAuthScope[];
  resource: string;
};

export type AuthorizationCheck =
  /** Shown on Yuyu's page: the client or redirect URI cannot be trusted, so nothing is sent back. */
  | { kind: "invalid"; message: string }
  /**
   * Belongs back at the client's redirect URI (RFC 6749 section 4.1.2.1).
   * The page decides whether to send it (authorizationErrorDisposition),
   * from whether the signed-in member has a working grant for this client
   * (`memberHasLiveMcpGrant` with `clientRecordId`); `destination` labels
   * the redirect URI for a manual link.
   */
  | { kind: "redirect"; redirectTo: string; destination: string; clientRecordId: string }
  | { kind: "ok"; request: ValidAuthorizationRequest };

const STATE_PATTERN = /^[\x20-\x7e]+$/;

function errorRedirect(redirectUri: string, origin: string, error: string, description: string, state: string | undefined, clientRecordId: string): AuthorizationCheck {
  return {
    kind: "redirect",
    redirectTo: buildAuthorizationRedirect(redirectUri, { error, error_description: description, state, iss: origin }),
    destination: redirectDestinationLabel(redirectUri),
    clientRecordId,
  };
}

/**
 * Checks an authorization request. The client and its redirect URI come
 * first: until both are known, errors are shown on Yuyu's page and never
 * sent to an address the request named (RFC 6749 section 4.1.2.1). A
 * registered URI that today's rules refuse (a client registered under the
 * older, looser scheme rule) counts as unregistered.
 */
export async function checkAuthorizationRequest(params: AuthorizationRequestParams | null, origin: string): Promise<AuthorizationCheck> {
  if (!params) return { kind: "invalid", message: "This sign-in link is not valid. Start connecting again from your assistant." };
  if (!isMcpClientIdShape(params.client_id)) return { kind: "invalid", message: "This assistant is not registered with Yuyu. Start connecting again from your assistant." };
  const client = await prisma.mcpOAuthClient.findUnique({
    where: { clientId: params.client_id },
    select: { id: true, clientId: true, clientName: true, clientUri: true, redirectUris: true },
  });
  if (!client) return { kind: "invalid", message: "This assistant is not registered with Yuyu, or its registration has expired. Start connecting again from your assistant." };
  const registered = params.redirect_uri ? matchRegisteredRedirectUri(client.redirectUris, params.redirect_uri) : null;
  if (!params.redirect_uri || !registered) {
    return { kind: "invalid", message: "This sign-in link sends you to an address the assistant did not register. Nothing was shared." };
  }
  if (!checkRedirectUri(registered).ok) {
    return { kind: "invalid", message: "This assistant's return address is no longer accepted by Yuyu. Nothing was shared." };
  }
  const redirectUri = params.redirect_uri;
  const state = params.state && STATE_PATTERN.test(params.state) ? params.state : undefined;
  if (params.state && !state) return errorRedirect(redirectUri, origin, "invalid_request", "The state parameter is invalid.", undefined, client.id);
  if (params.response_type !== "code") return errorRedirect(redirectUri, origin, "unsupported_response_type", "Only the code response type is supported.", state, client.id);
  if (!params.code_challenge || params.code_challenge_method !== "S256" || !PKCE_CHALLENGE_PATTERN.test(params.code_challenge)) {
    return errorRedirect(redirectUri, origin, "invalid_request", "PKCE with code_challenge_method S256 is required.", state, client.id);
  }
  if (!isMcpResource(params.resource, origin)) return errorRedirect(redirectUri, origin, "invalid_target", "The resource must be this server's MCP endpoint.", state, client.id);
  const scopes = parseRequestedMcpScopes(params.scope);
  if (!scopes) return errorRedirect(redirectUri, origin, "invalid_scope", "The scope parameter is invalid.", state, client.id);
  return {
    kind: "ok",
    request: {
      client: { id: client.id, clientId: client.clientId, clientName: client.clientName, clientUri: client.clientUri },
      redirectUri,
      codeChallenge: params.code_challenge,
      state,
      scopes,
      resource: mcpResourceUrl(origin),
    },
  };
}

/**
 * Whether this member has a working grant for the client: one they
 * consented to themselves, not revoked, still refreshable and bound to the
 * account's current sessionVersion. Only then may a request error be sent
 * back to the client's address without asking (authorizationErrorDisposition):
 * that some other account once consented says nothing about the client.
 */
export async function memberHasLiveMcpGrant(clientRecordId: string, userId: string, now = new Date()): Promise<boolean> {
  const grants = await prisma.mcpOAuthGrant.findMany({
    where: { clientId: clientRecordId, userId, revokedAt: null, endsAt: { gt: now }, refreshExpiresAt: { gt: now } },
    select: { sessionVersion: true, user: { select: { sessionVersion: true } } },
    take: 20,
  });
  return grants.some((grant) => grant.sessionVersion === grant.user.sessionVersion);
}

/** An organisation the member may connect an assistant to: MCP is on, and what their role allows there. */
export type ConnectableOrganisation = {
  id: string;
  name: string;
  slug: string;
  allowedScopes: McpOAuthScope[];
  toolGroups: string[];
};

/** The member's organisations where MCP is on, with the scopes their current permissions allow. */
export async function loadConnectableOrganisations(userId: string): Promise<ConnectableOrganisation[]> {
  const memberships = await prisma.membership.findMany({
    where: { userId, organisation: { mcpSettings: { is: { enabled: true } } } },
    orderBy: { organisation: { name: "asc" } },
    take: 200,
    select: {
      role: true,
      organisationId: true,
      customRole: { select: { organisationId: true, permissions: true, archivedAt: true } },
      organisation: { select: { id: true, name: true, slug: true, mcpSettings: { select: { toolGroups: true } } } },
    },
  });
  return memberships.flatMap((membership) => {
    const allowedScopes = mcpScopesAllowedBy(orgPermissionsFor(membership));
    if (!allowedScopes.includes(MCP_OAUTH_BASE_SCOPE)) return [];
    return [{
      id: membership.organisation.id,
      name: membership.organisation.name,
      slug: membership.organisation.slug,
      allowedScopes,
      toolGroups: membership.organisation.mcpSettings?.toolGroups ?? [],
    }];
  });
}

/* ---------- Consent ---------- */

export const consentInputSchema = z.object({
  request: authorizationRequestSchema,
  organisationId: z.string().min(1).max(64),
  scopes: z.array(z.string().max(64)).max(32),
  code: z.string().trim().max(64).optional(),
}).strict();

export type ConsentContext = {
  userId: string;
  /** Whether the session signed in within the sensitive-action window (lib/reauth.ts). */
  recentAuthentication: boolean;
  origin: string;
  now?: Date;
};

export type ConsentResult =
  | { ok: true; redirectTo: string }
  | { ok: false; error: string; reauthRequired?: boolean; mfaRequired?: boolean };

export const CONSENT_REFUSAL = "AI assistants are not available for you in this organisation.";
export const CONSENT_REAUTH = "For security, sign in again before connecting an assistant.";
export const CONSENT_MFA = "Enter the code from your authenticator app, or a recovery code.";

/**
 * The member allows the assistant for one organisation. Re-checks the whole
 * request, the membership and the organisation's switch, then asks for a
 * second factor (accounts with two-step verification) or a recent sign-in
 * (accounts without), and only then issues a single-use code.
 */
export async function approveMcpAuthorization(ctx: ConsentContext, input: unknown): Promise<ConsentResult> {
  const now = ctx.now ?? new Date();
  const parsed = consentInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose an organisation and what the assistant may read." };
  const check = await checkAuthorizationRequest(parsed.data.request, ctx.origin);
  if (check.kind !== "ok") return { ok: false, error: check.kind === "invalid" ? check.message : "This sign-in link is not valid. Start connecting again from your assistant." };
  const request = check.request;

  const membership = await getMembership(ctx.userId, parsed.data.organisationId);
  const allowed = new Set(mcpScopesAllowedBy(orgPermissionsFor(membership)));
  if (!membership || !allowed.has(MCP_OAUTH_BASE_SCOPE)) return { ok: false, error: CONSENT_REFUSAL };
  const settings = await loadMcpSettings(parsed.data.organisationId);
  if (!settings.enabled) return { ok: false, error: CONSENT_REFUSAL };

  // Only scopes the client asked for and the member's role allows now; the
  // member may untick any but mcp:use. Each still counts on a request only
  // while the role allows it (lib/mcp/oauth/authenticate.ts).
  const requested = new Set<string>(request.scopes);
  const scopes = normaliseMcpOAuthScopes(parsed.data.scopes.filter((scope) => requested.has(scope) && allowed.has(scope as McpOAuthScope)));

  const user = await prisma.user.findUnique({
    where: { id: ctx.userId },
    select: { email: true, mfaSecretEncrypted: true, mfaEnabledAt: true, sessionVersion: true },
  });
  if (!user) return { ok: false, error: CONSENT_REFUSAL };
  if (user.mfaEnabledAt && user.mfaSecretEncrypted) {
    const code = parsed.data.code ?? "";
    if (!code || !user.email) return { ok: false, error: CONSENT_MFA, mfaRequired: true };
    const email = user.email;
    const seed = user.mfaSecretEncrypted;
    const userId = ctx.userId;
    // Counted with the account's other second-factor attempts (lib/mfaLockout.ts).
    const attempt = await attemptSecondFactor(userId, "connect_assistant", async () => {
      if (await consumeMfaCode(decryptMfaSecret(seed, { userId, purpose: "seed" }), email, code)) return true;
      return prisma.$transaction(async (tx) => {
        if (!(await consumeRecoveryCode(userId, code, tx))) return false;
        await tx.auditEvent.create({ data: { action: "MFA_RECOVERY_CODE_USED", actorUserId: userId, targetType: "User", targetId: userId, metadata: { context: "connect_assistant" } } });
        return true;
      });
    });
    if (attempt.status === "locked") return { ok: false, error: mfaLockedMessage(attempt.retryAfterSeconds), mfaRequired: true };
    if (attempt.status !== "ok") return { ok: false, error: "Invalid authenticator or recovery code.", mfaRequired: true };
  } else if (!ctx.recentAuthentication) {
    return { ok: false, error: CONSENT_REAUTH, reauthRequired: true };
  }

  const { code, codeHash } = generateMcpAuthorizationCode();
  await prisma.$transaction(async (tx) => {
    await tx.mcpOAuthAuthorizationCode.create({
      data: {
        codeHash,
        clientId: request.client.id,
        userId: ctx.userId,
        organisationId: parsed.data.organisationId,
        scopes,
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
        resource: request.resource,
        sessionVersion: user.sessionVersion,
        expiresAt: new Date(now.getTime() + MCP_AUTHORIZATION_CODE_TTL_MS),
        createdAt: now,
      },
    });
    await tx.mcpOAuthClient.update({ where: { id: request.client.id }, data: { lastUsedAt: now } });
    await recordAuditEvent({
      action: "MCP_CONNECTOR_AUTHORIZED",
      actorUserId: ctx.userId,
      organisationId: parsed.data.organisationId,
      targetType: "McpOAuthClient",
      targetId: request.client.id,
      metadata: { scopes: scopes.join(" ") },
      client: tx,
    });
  });
  return { ok: true, redirectTo: buildAuthorizationRedirect(request.redirectUri, { code, state: request.state, iss: ctx.origin }) };
}

/**
 * The member declines: the client is told `access_denied`. Nothing is
 * stored. A request with another error goes back to the client only under
 * the consent page's rule (a working grant of this member).
 */
export async function denyMcpAuthorization(input: unknown, origin: string, userId: string): Promise<ConsentResult> {
  const parsed = authorizationRequestSchema.safeParse(input);
  const check = await checkAuthorizationRequest(parsed.success ? parsed.data : null, origin);
  if (check.kind === "invalid") return { ok: false, error: check.message };
  if (check.kind === "redirect") {
    return (await memberHasLiveMcpGrant(check.clientRecordId, userId))
      ? { ok: true, redirectTo: check.redirectTo }
      : { ok: false, error: "This sign-in link is not valid. Start connecting again from your assistant." };
  }
  return {
    ok: true,
    redirectTo: buildAuthorizationRedirect(check.request.redirectUri, { error: "access_denied", error_description: "The person declined the request.", state: check.request.state, iss: origin }),
  };
}

/* ---------- Token endpoint ---------- */

export type TokenResponseBody = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export type TokenResult =
  | { ok: true; body: TokenResponseBody }
  | { ok: false; error: "invalid_client" | "invalid_grant" | "invalid_request" | "invalid_scope" | "invalid_target" | "unauthorized_client"; description: string; basicChallenge?: boolean };

const INVALID_GRANT: TokenResult = { ok: false, error: "invalid_grant", description: "The grant is invalid, expired or revoked." };

type AuthenticatedClient = { id: string; tokenEndpointAuthMethod: string; redirectUris: string[] };

/**
 * The registered client a token or revocation request comes from, when its
 * authentication matches how it registered: a public client sends only its
 * id; a confidential one its secret by the registered method.
 */
export async function authenticateMcpClient(presented: PresentedClient): Promise<AuthenticatedClient | null> {
  if (!presented.ok || !isMcpClientIdShape(presented.clientId)) return null;
  const client = await prisma.mcpOAuthClient.findUnique({
    where: { clientId: presented.clientId },
    select: { id: true, tokenEndpointAuthMethod: true, clientSecretHash: true, redirectUris: true },
  });
  if (!client) return null;
  if (client.tokenEndpointAuthMethod === "none") return presented.method === "none" ? client : null;
  if (presented.method !== client.tokenEndpointAuthMethod || !presented.secret || !client.clientSecretHash) return null;
  return digestsMatch(hashMcpOAuthValue(presented.secret), client.clientSecretHash) ? client : null;
}

function invalidClient(presented: PresentedClient): TokenResult {
  return { ok: false, error: "invalid_client", description: "Client authentication failed.", basicChallenge: presented.ok && presented.method === "client_secret_basic" };
}

function tokenBody(tokens: ReturnType<typeof generateMcpTokenPair>, scopes: readonly string[], now: Date): TokenResponseBody {
  return {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: Math.max(1, Math.floor((tokens.accessExpiresAt.getTime() - now.getTime()) / 1000)),
    refresh_token: tokens.refreshToken,
    scope: scopes.join(" "),
  };
}

async function revokeGrantForReuse(tx: Prisma.TransactionClient, grantId: string, now: Date, source: "code" | "refresh_token") {
  const grant = await tx.mcpOAuthGrant.findUnique({ where: { id: grantId }, select: { id: true, userId: true, organisationId: true, revokedAt: true } });
  if (!grant || grant.revokedAt) return;
  const revoked = await tx.mcpOAuthGrant.updateMany({ where: { id: grantId, revokedAt: null }, data: { revokedAt: now, revokedReason: "reuse" } });
  if (revoked.count !== 1) return;
  await recordAuditEvent({
    action: "MCP_CONNECTOR_TOKEN_REUSED",
    actorUserId: grant.userId,
    organisationId: grant.organisationId,
    targetType: "McpOAuthGrant",
    targetId: grant.id,
    metadata: { source },
    client: tx,
  });
}

/** `grant_type=authorization_code` (RFC 6749 section 4.1.3, RFC 7636 section 4.6). */
export async function exchangeMcpAuthorizationCode(presented: PresentedClient, params: URLSearchParams, origin: string, now = new Date()): Promise<TokenResult> {
  const client = await authenticateMcpClient(presented);
  if (!client) return invalidClient(presented);
  const code = params.get("code");
  const redirectUri = params.get("redirect_uri");
  const verifier = params.get("code_verifier");
  if (!code || !redirectUri || !verifier) return { ok: false, error: "invalid_request", description: "code, redirect_uri and code_verifier are required." };
  if (!isMcpResource(params.get("resource"), origin)) return { ok: false, error: "invalid_target", description: "The resource must be this server's MCP endpoint." };
  if (!isMcpAuthorizationCodeShape(code)) return INVALID_GRANT;
  const codeHash = hashMcpOAuthValue(code);

  const row = await prisma.mcpOAuthAuthorizationCode.findUnique({
    where: { codeHash },
    select: {
      id: true, clientId: true, userId: true, organisationId: true, scopes: true, redirectUri: true,
      codeChallenge: true, resource: true, sessionVersion: true, expiresAt: true, usedAt: true, grantId: true,
    },
  });
  if (!row || row.clientId !== client.id) return INVALID_GRANT;
  if (row.usedAt) {
    // RFC 6749 section 4.1.2: a code used twice revokes what it produced.
    const grantId = row.grantId;
    if (grantId) await prisma.$transaction((tx) => revokeGrantForReuse(tx, grantId, now, "code"));
    return INVALID_GRANT;
  }
  // Claim the code before looking at the verifier: one request wins, and a wrong verifier burns it.
  const claimed = await prisma.mcpOAuthAuthorizationCode.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count !== 1) return INVALID_GRANT;
  if (row.expiresAt <= now) return INVALID_GRANT;
  if (redirectUri !== row.redirectUri) return INVALID_GRANT;
  if (!verifyPkce(verifier, row.codeChallenge)) return INVALID_GRANT;

  const endsAt = new Date(now.getTime() + MCP_GRANT_MAX_LIFETIME_MS);
  const tokens = generateMcpTokenPair(now, endsAt);
  const issued = await prisma.$transaction(async (tx) => {
    // The account and the membership as they are now: a sign-out everywhere
    // or a removal since consent makes the code worthless.
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${row.userId} FOR SHARE`;
    const user = await tx.user.findUnique({ where: { id: row.userId }, select: { sessionVersion: true } });
    if (!user || user.sessionVersion !== row.sessionVersion) return null;
    const member = await tx.membership.findUnique({ where: { userId_organisationId: { userId: row.userId, organisationId: row.organisationId } }, select: { id: true } });
    if (!member) return null;
    // Connecting the same assistant again replaces its earlier grant here.
    await tx.mcpOAuthGrant.updateMany({
      where: { clientId: client.id, userId: row.userId, organisationId: row.organisationId, revokedAt: null },
      data: { revokedAt: now, revokedReason: "replaced" },
    });
    const grant = await tx.mcpOAuthGrant.create({
      data: {
        clientId: client.id,
        userId: row.userId,
        organisationId: row.organisationId,
        scopes: row.scopes,
        resource: row.resource,
        sessionVersion: row.sessionVersion,
        accessTokenHash: tokens.accessTokenHash,
        accessExpiresAt: tokens.accessExpiresAt,
        refreshTokenHash: tokens.refreshTokenHash,
        refreshExpiresAt: tokens.refreshExpiresAt,
        endsAt,
        createdAt: now,
        lastUsedAt: now,
      },
      select: { id: true },
    });
    await tx.mcpOAuthAuthorizationCode.update({ where: { id: row.id }, data: { grantId: grant.id } });
    await tx.mcpOAuthClient.update({ where: { id: client.id }, data: { lastUsedAt: now } });
    return grant;
  });
  if (!issued) return INVALID_GRANT;
  return { ok: true, body: tokenBody(tokens, row.scopes, now) };
}

/** `grant_type=refresh_token` (RFC 6749 section 6) with rotation and reuse detection. */
export async function refreshMcpAccessToken(presented: PresentedClient, params: URLSearchParams, origin: string, now = new Date()): Promise<TokenResult> {
  const client = await authenticateMcpClient(presented);
  if (!client) return invalidClient(presented);
  const refreshToken = params.get("refresh_token");
  if (!refreshToken) return { ok: false, error: "invalid_request", description: "refresh_token is required." };
  if (!isMcpResource(params.get("resource"), origin)) return { ok: false, error: "invalid_target", description: "The resource must be this server's MCP endpoint." };
  if (!isMcpRefreshTokenShape(refreshToken)) return INVALID_GRANT;
  const presentedHash = hashMcpOAuthValue(refreshToken);

  const grant = await prisma.mcpOAuthGrant.findUnique({
    where: { refreshTokenHash: presentedHash },
    select: {
      id: true, clientId: true, scopes: true, revokedAt: true, endsAt: true, accessExpiresAt: true, refreshExpiresAt: true,
      sessionVersion: true, previousRefreshTokenHash: true, rotatedAt: true, user: { select: { sessionVersion: true } },
    },
  });

  if (!grant) {
    // A refresh token this grant has already rotated away.
    const history = await prisma.mcpOAuthRefreshTokenHistory.findUnique({ where: { tokenHash: presentedHash }, select: { grantId: true } });
    const replayed = history
      ? await prisma.mcpOAuthGrant.findUnique({ where: { id: history.grantId }, select: { id: true, clientId: true, revokedAt: true, previousRefreshTokenHash: true, rotatedAt: true } })
      : await prisma.mcpOAuthGrant.findUnique({ where: { previousRefreshTokenHash: presentedHash }, select: { id: true, clientId: true, revokedAt: true, previousRefreshTokenHash: true, rotatedAt: true } });
    if (!replayed || replayed.revokedAt || replayed.clientId !== client.id) return INVALID_GRANT;
    const retry = replayed.previousRefreshTokenHash === presentedHash
      && replayed.rotatedAt !== null
      && now.getTime() - replayed.rotatedAt.getTime() <= MCP_REFRESH_REUSE_GRACE_MS;
    if (!retry) await prisma.$transaction((tx) => revokeGrantForReuse(tx, replayed.id, now, "refresh_token"));
    return INVALID_GRANT;
  }
  if (grant.clientId !== client.id) return INVALID_GRANT;
  if (!isMcpRefreshUsable(grant, grant.user.sessionVersion, now)) return INVALID_GRANT;
  // A client registered under the older scheme rule whose every return
  // address today's rule refuses cannot be authorized again, so it is not
  // kept going by refreshing either (the grant ends with its access token).
  if (!client.redirectUris.some((uri) => checkRedirectUri(uri).ok)) return INVALID_GRANT;

  // A narrower scope may be asked for; it stays narrower. A wider one is refused.
  let scopes = normaliseMcpOAuthScopes(grant.scopes);
  const requestedScope = params.get("scope");
  if (requestedScope !== null) {
    const requested = parseRequestedMcpScopes(requestedScope);
    if (!requested || requested.some((scope) => !scopes.includes(scope))) return { ok: false, error: "invalid_scope", description: "The scope must not exceed what was granted." };
    scopes = requested;
  }

  const tokens = generateMcpTokenPair(now, grant.endsAt);
  const rotated = await prisma.$transaction(async (tx) => {
    // The refresh-token digest in the predicate makes rotation single-winner when two requests race.
    const updated = await tx.mcpOAuthGrant.updateMany({
      where: { id: grant.id, refreshTokenHash: presentedHash, revokedAt: null, sessionVersion: grant.user.sessionVersion },
      data: {
        accessTokenHash: tokens.accessTokenHash,
        accessExpiresAt: tokens.accessExpiresAt,
        refreshTokenHash: tokens.refreshTokenHash,
        refreshExpiresAt: tokens.refreshExpiresAt,
        previousRefreshTokenHash: presentedHash,
        rotatedAt: now,
        scopes,
        lastUsedAt: now,
      },
    });
    if (updated.count !== 1) return false;
    // The token the previous rotation replaced joins the history.
    if (grant.previousRefreshTokenHash) {
      await tx.mcpOAuthRefreshTokenHistory.createMany({
        data: [{ tokenHash: grant.previousRefreshTokenHash, grantId: grant.id, rotatedAt: grant.rotatedAt ?? now }],
        skipDuplicates: true,
      });
    }
    await tx.mcpOAuthClient.update({ where: { id: client.id }, data: { lastUsedAt: now } });
    return true;
  });
  if (!rotated) return INVALID_GRANT;
  return { ok: true, body: tokenBody(tokens, scopes, now) };
}

/**
 * Token revocation (RFC 7009). The grant behind an access or refresh token
 * of this client is revoked. Unknown tokens, and other clients' tokens, are
 * answered the same way (success), so the endpoint reveals nothing.
 */
export async function revokeMcpToken(presented: PresentedClient, params: URLSearchParams, now = new Date()): Promise<{ ok: true } | { ok: false; error: "invalid_client" | "invalid_request"; basicChallenge?: boolean }> {
  const client = await authenticateMcpClient(presented);
  if (!client) return { ok: false, error: "invalid_client", basicChallenge: presented.ok && presented.method === "client_secret_basic" };
  const token = params.get("token");
  if (!token) return { ok: false, error: "invalid_request" };
  if (!isMcpAccessTokenShape(token) && !isMcpRefreshTokenShape(token)) return { ok: true };
  const hash = hashMcpOAuthValue(token);
  const grant = await prisma.mcpOAuthGrant.findFirst({
    where: { clientId: client.id, revokedAt: null, OR: [{ accessTokenHash: hash }, { refreshTokenHash: hash }] },
    select: { id: true, userId: true, organisationId: true },
  });
  if (!grant) return { ok: true };
  await prisma.$transaction(async (tx) => {
    const revoked = await tx.mcpOAuthGrant.updateMany({ where: { id: grant.id, revokedAt: null }, data: { revokedAt: now, revokedReason: "client" } });
    if (revoked.count !== 1) return;
    await recordAuditEvent({
      action: "MCP_CONNECTOR_REVOKED",
      actorUserId: grant.userId,
      organisationId: grant.organisationId,
      targetType: "McpOAuthGrant",
      targetId: grant.id,
      metadata: { by: "client" },
      client: tx,
    });
  });
  return { ok: true };
}

