import "server-only";

import { IntegrationProviderError } from "@/lib/integrations/adapter";

/*
 * Requests to Google for Sheets sync (docs/INTEGRATIONS.md, "Google Sheets").
 * Only the fixed hosts below are called, over HTTPS, with no redirects and no
 * caching. A response body is read only to classify an error and is never
 * logged, stored or put in a message.
 */

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
export const GOOGLE_DRIVE_ABOUT_URL = "https://www.googleapis.com/drive/v3/about";
/** The only scope Yuyu asks for: files Yuyu itself creates in the account's Drive. */
export const GOOGLE_DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

const ALLOWED_HOSTS = new Set(["oauth2.googleapis.com", "sheets.googleapis.com", "www.googleapis.com"]);

/** Most bytes of an error body read for classification. */
const ERROR_BODY_MAX = 16_384;

function assertGoogleUrl(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname) || parsed.username || parsed.password || parsed.port) {
    throw new Error("Refusing a request to a host other than Google's fixed API hosts.");
  }
}

function isAbort(error: unknown) {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/**
 * fetch to a pinned Google host. A network failure becomes a `transient`
 * error with a fixed message; an abort is rethrown unchanged so the worker can
 * tell a call cut off by its time budget from a provider failure.
 */
export async function googleFetch(url: string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  assertGoogleUrl(url);
  try {
    return await fetch(url, { ...init, redirect: "error", cache: "no-store" });
  } catch (error) {
    if (isAbort(error) || init.signal.aborted) throw error;
    throw new IntegrationProviderError("transient", "Google could not be reached; Yuyu will try again");
  }
}

export type GoogleErrorInfo = { status: number; code: string; reasons: string[]; message: string };

/** The error fields of a Google JSON error response, for classification only. */
export async function readGoogleError(response: Response): Promise<GoogleErrorInfo> {
  const info: GoogleErrorInfo = { status: response.status, code: "", reasons: [], message: "" };
  try {
    const text = (await response.text()).slice(0, ERROR_BODY_MAX);
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== "object") return info;
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") {
      // OAuth endpoints: { "error": "invalid_grant", "error_description": "…" }
      info.code = error;
      return info;
    }
    if (error && typeof error === "object") {
      const record = error as { status?: unknown; message?: unknown; errors?: unknown; details?: unknown };
      if (typeof record.status === "string") info.code = record.status;
      if (typeof record.message === "string") info.message = record.message.slice(0, 500);
      for (const list of [record.errors, record.details]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const reason = item && typeof item === "object" ? (item as { reason?: unknown }).reason : null;
          if (typeof reason === "string") info.reasons.push(reason);
        }
      }
    }
  } catch {
    // Not JSON: classify by status alone.
  }
  return info;
}

/** Retry-After in milliseconds (seconds or an HTTP date), when Google sent one. */
export function retryAfterMs(response: Response, now = Date.now()): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED", "quotaExceeded"]);
const API_DISABLED_REASONS = new Set(["SERVICE_DISABLED", "accessNotConfigured", "API_KEY_SERVICE_BLOCKED"]);

export const TARGET_MISSING_MESSAGE = "The spreadsheet was deleted or Yuyu lost access to it. Choose Resync to start a new spreadsheet.";
export const RECONNECT_MESSAGE = "Google refused Yuyu's access; connect the account again";
export const TOKEN_REJECTED_MESSAGE = "Google refused Yuyu's access token; Yuyu will renew it and try again";
export const CREATE_REFUSED_MESSAGE =
  "Google refused to create a spreadsheet in the connected account (its Drive may be full, or the account's administrator may block this app); Yuyu will try again";
export const API_DISABLED_MESSAGE = "The Google Sheets API is not enabled for this server's Google client; ask the server's administrator";

/**
 * Map a failed Sheets API response to the framework's error kinds, with a
 * UI-safe message. `creating` is set for the request that creates a new
 * spreadsheet: there is no existing file to have lost, so a refusal is not
 * `target_missing`.
 */
export async function sheetsApiError(response: Response, options: { creating?: boolean } = {}): Promise<IntegrationProviderError> {
  const info = await readGoogleError(response);
  const reasons = new Set(info.reasons);
  const has = (set: Set<string>) => [...reasons].some((reason) => set.has(reason)) || set.has(info.code);
  // Google can reject an access token before the expiry it stated (clock
  // skew, early invalidation) while the refresh token still works: the
  // worker renews it, and asks to reconnect only if renewing fails.
  if (info.status === 401) return new IntegrationProviderError("token_rejected", TOKEN_REJECTED_MESSAGE);
  if (info.status === 429 || (info.status === 403 && has(RATE_LIMIT_REASONS))) {
    return new IntegrationProviderError("rate_limited", "Google asked Yuyu to slow down; the sync continues shortly", retryAfterMs(response));
  }
  if (info.status === 403) {
    if (has(API_DISABLED_REASONS)) return new IntegrationProviderError("transient", API_DISABLED_MESSAGE);
    // The grant lacks drive.file (the scope was removed at Google).
    if (reasons.has("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) return new IntegrationProviderError("auth", RECONNECT_MESSAGE);
    // Creating a file: a full Drive or a Workspace policy, not a lost spreadsheet.
    if (options.creating) return new IntegrationProviderError("transient", CREATE_REFUSED_MESSAGE);
    // The file is no longer shared with this account, or it was removed from the app's files.
    return new IntegrationProviderError("target_missing", TARGET_MISSING_MESSAGE);
  }
  if (info.status === 404 && options.creating) return new IntegrationProviderError("transient", CREATE_REFUSED_MESSAGE);
  if (info.status === 404) return new IntegrationProviderError("target_missing", TARGET_MISSING_MESSAGE);
  if (info.status === 400 && /no grid with id/i.test(info.message)) {
    return new IntegrationProviderError("target_missing", "The Registrations tab was deleted. Choose Resync to start a new spreadsheet.");
  }
  if (info.status === 413) return new IntegrationProviderError("transient", "A batch of rows was too large for Google; Yuyu will try again");
  if (info.status >= 500 || info.status === 408) return new IntegrationProviderError("transient", "Google Sheets is unavailable right now; Yuyu will try again");
  return new IntegrationProviderError("transient", "Google Sheets refused the request; Yuyu will try again");
}
