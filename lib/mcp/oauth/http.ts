import { readBoundedText } from "@/lib/boundedBody";

/*
 * Shared HTTP shapes for the MCP OAuth endpoints (register, token, revoke):
 * JSON answers that are never cached, RFC 6749 error bodies with fixed
 * descriptions (never an exception's text), bounded form bodies and client
 * authentication from the body or HTTP Basic.
 */

/** Token and revocation requests carry a few short parameters. */
export const MCP_OAUTH_FORM_MAX_BYTES = 16 * 1024;
/** Registration documents are small JSON objects. */
export const MCP_OAUTH_REGISTRATION_MAX_BYTES = 32 * 1024;

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

export function oauthJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...headers } });
}

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_scope"
  | "invalid_target"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "unsupported_token_type"
  | "temporarily_unavailable"
  | "server_error";

export function oauthError(error: OAuthErrorCode, description: string, status = 400, headers: Record<string, string> = {}) {
  return oauthJson({ error, error_description: description }, status, headers);
}

export function oauthTooManyRequests() {
  return oauthError("temporarily_unavailable", "Too many requests. Try again later.", 429, { "Retry-After": "60" });
}

/** The answer for an unexpected failure: a fixed message, logged by the caller without details. */
export function oauthServerError() {
  return oauthError("server_error", "The request could not be completed.", 500);
}

/** The answer when the instance's public address is not configured in production. */
export function oauthNotConfigured() {
  return oauthError("temporarily_unavailable", "OAuth is not available until the instance's public address is configured.", 503);
}

export type FormResult = { ok: true; params: URLSearchParams } | { ok: false; response: Response };

/**
 * Reads an `application/x-www-form-urlencoded` body of at most
 * MCP_OAUTH_FORM_MAX_BYTES. A parameter sent twice is refused (RFC 6749
 * section 3.2: "Request and response parameters MUST NOT be included more
 * than once").
 */
export async function readOAuthForm(request: Request): Promise<FormResult> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return { ok: false, response: oauthError("invalid_request", "Send the request as application/x-www-form-urlencoded.") };
  }
  const body = await readBoundedText(request, MCP_OAUTH_FORM_MAX_BYTES);
  if ("tooLarge" in body) return { ok: false, response: oauthError("invalid_request", "The request body is too large.", 413) };
  if ("unreadable" in body) return { ok: false, response: oauthError("invalid_request", "The request body could not be read.") };
  if (body.text.includes("\u0000") || /%00/i.test(body.text)) return { ok: false, response: oauthError("invalid_request", "The request is invalid.") };
  const params = new URLSearchParams(body.text);
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (seen.has(key)) return { ok: false, response: oauthError("invalid_request", "A parameter was sent more than once.") };
    seen.add(key);
  }
  return { ok: true, params };
}

/** One form parameter, or undefined when absent or empty. */
export function formValue(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name);
  return value === null || value === "" ? undefined : value;
}

export type PresentedClient =
  | { ok: true; clientId: string; secret: string | null; method: "none" | "client_secret_post" | "client_secret_basic" }
  | { ok: false };

/**
 * How the client authenticated (RFC 6749 section 2.3): HTTP Basic, a
 * `client_secret` in the body, or only a `client_id` (a public client).
 * Using two methods at once, or a Basic `client_id` that differs from the
 * body's, is refused.
 */
export function presentedClient(request: Request, params: URLSearchParams): PresentedClient {
  const authorization = request.headers.get("authorization");
  const bodyClientId = formValue(params, "client_id");
  const bodySecret = formValue(params, "client_secret");
  if (authorization) {
    const match = authorization.trim().match(/^Basic[ \t]+([A-Za-z0-9+/=]+)$/i);
    if (!match || bodySecret) return { ok: false };
    let decoded: string;
    try {
      decoded = Buffer.from(match[1]!, "base64").toString("utf8");
    } catch {
      return { ok: false };
    }
    const separator = decoded.indexOf(":");
    if (separator <= 0) return { ok: false };
    let clientId: string;
    let secret: string;
    try {
      // RFC 6749 section 2.3.1: both parts are form-urlencoded before encoding.
      clientId = decodeURIComponent(decoded.slice(0, separator).replace(/\+/g, " "));
      secret = decodeURIComponent(decoded.slice(separator + 1).replace(/\+/g, " "));
    } catch {
      return { ok: false };
    }
    if (bodyClientId && bodyClientId !== clientId) return { ok: false };
    return { ok: true, clientId, secret, method: "client_secret_basic" };
  }
  if (!bodyClientId) return { ok: false };
  if (bodySecret) return { ok: true, clientId: bodyClientId, secret: bodySecret, method: "client_secret_post" };
  return { ok: true, clientId: bodyClientId, secret: null, method: "none" };
}
