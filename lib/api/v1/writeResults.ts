import { apiErrorBody, type ApiErrorCode } from "@/lib/api/v1/errors";
import type { WriteOutcome } from "@/lib/api/v1/idempotencyKey";
import { RETRYABLE_REFUSAL_MESSAGES } from "@/lib/transactionBusy";

/*
 * Pure helpers for the machine API writes (lib/api/v1/writes.ts): turning a
 * core refusal (`ActionResult` failure, UI-safe message) into an API error,
 * and the event description into page HTML. No database, no secrets.
 */

/** Status for each error code a write can answer with. */
export const WRITE_ERROR_STATUS: Record<ApiErrorCode, number> = {
  INVALID_REQUEST: 400,
  INVALID_CREDENTIAL: 401,
  INSUFFICIENT_SCOPE: 403,
  RESOURCE_NOT_FOUND: 404,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_KEY_IN_USE: 409,
  CONFLICT: 409,
  ALREADY_REGISTERED: 409,
  PASS_REQUIRED: 409,
  NEEDS_FORCE: 409,
  HAS_CHILDREN: 409,
  TEAM_MEMBER: 409,
  DRAFT_ONLY: 409,
  CONFIRMATION_EMAIL_LIMIT: 429,
  // Retryable: a 5xx is never stored, so the same key runs again.
  BUSY: 503,
};

/** Seconds a client should wait before retrying a `503 BUSY`. */
export const BUSY_RETRY_AFTER_SECONDS = 1;

/** Core codes passed through unchanged; any other core code is classified from the message. */
const PASS_THROUGH: ReadonlySet<string> = new Set<ApiErrorCode>([
  "PASS_REQUIRED",
  "HAS_CHILDREN",
  "TEAM_MEMBER",
  "DRAFT_ONLY",
  "CONFIRMATION_EMAIL_LIMIT",
  "INSUFFICIENT_SCOPE",
  "ALREADY_REGISTERED",
]);

export type CoreFailure = { ok: false; error: string; fieldErrors?: Record<string, string[]>; needsForce?: boolean; code?: string };

/** Which kind of write failed: a few messages mean different things per kind. */
export type WriteKind = "registration" | "registrationChange" | "checkIn" | "event";

/** Messages that are about the request itself, not the state of the data. */
const INVALID_INPUT_MESSAGES = [
  /^Invalid/i,
  /is required\.?$/i,
  /^Start time must|^End must be after start/i,
  /^Choose an uploaded|^Choose one registration cutoff|^Registration must close/i,
  /^Pick a day of this event/i,
  /^Enter a valid name/i,
];

/** Core field names that the API names differently. */
const FIELD_NAMES: Record<string, string> = {
  guestEmail: "email",
  aboutHtml: "description",
  pageAboutHtml: "description",
  rsvpId: "registrationId",
};

export function apiFieldErrors(fieldErrors: Record<string, string[]> | undefined): Record<string, string[]> | undefined {
  if (!fieldErrors) return undefined;
  const out: Record<string, string[]> = {};
  for (const [field, messages] of Object.entries(fieldErrors)) {
    // The organisation is never a request field: the credential names it.
    if (field === "organisationSlug" || field === "eventSlug") continue;
    const name = FIELD_NAMES[field] ?? field;
    (out[name] ??= []).push(...messages);
  }
  return out;
}

export function writeError(code: ApiErrorCode, options: { message?: string; fieldErrors?: Record<string, string[]> } = {}): WriteOutcome {
  return { status: WRITE_ERROR_STATUS[code], body: apiErrorBody(code, options) };
}

/**
 * Classify a core refusal. The core's message is UI-safe and passed on,
 * except for "not found", which always answers the generic 404 so another
 * organisation's id looks exactly like a missing one.
 */
export function classifyCoreFailure(result: CoreFailure, kind: WriteKind): WriteOutcome {
  const message = result.error;
  if (result.code && PASS_THROUGH.has(result.code)) {
    const code = result.code as ApiErrorCode;
    // The default text for a scope refusal and an email cap is the API's own.
    return writeError(code, code === "INSUFFICIENT_SCOPE" ? {} : { message });
  }
  // A race (busy capacity lock, check-in settings changed, registration
  // changed by someone else): nothing was saved and the same request may
  // succeed, so it must not be stored as the key's final answer.
  if (RETRYABLE_REFUSAL_MESSAGES.has(message)) return writeError("BUSY", { message });
  if (result.needsForce) return writeError("NEEDS_FORCE", { message });
  if (/not found\.?$|no longer exists/i.test(message)) return writeError("RESOURCE_NOT_FOUND");
  if (/^Too many/i.test(message)) return writeError("RATE_LIMITED");
  if (kind === "registration" && /is already registered for this event/i.test(message)) return writeError("ALREADY_REGISTERED");
  const fieldErrors = apiFieldErrors(result.fieldErrors);
  if (fieldErrors && Object.keys(fieldErrors).length > 0) return writeError("INVALID_REQUEST", { message: message === "Invalid input." ? undefined : message, fieldErrors });
  if (/permission/i.test(message)) return writeError("INSUFFICIENT_SCOPE");
  if (/^Could not (save|update|create|generate|restore|queue)/i.test(message)) return writeError("INTERNAL_ERROR");
  if (INVALID_INPUT_MESSAGES.some((pattern) => pattern.test(message))) return writeError("INVALID_REQUEST", { message });
  // A registration's answers are checked against the event's questions in
  // the core; what is left for a new registration is about the request.
  if (kind === "registration") return writeError("INVALID_REQUEST", { message });
  return writeError("CONFLICT", { message });
}

/**
 * Which `Retry-After` a write outcome needs: `busy` for a `503 BUSY`, the
 * per-client bucket whose window decides a 429 (the daily email cap or the
 * core mutation limit), or null for an outcome that is not retryable.
 */
export function writeRetryAfterSource(outcome: WriteOutcome): "busy" | "apiConfirmationEmail" | "apiMutation" | null {
  if (outcome.status === 503) return "busy";
  if (outcome.status !== 429) return null;
  const code = (outcome.body as { error?: { code?: unknown } } | null)?.error?.code;
  return code === "CONFIRMATION_EMAIL_LIMIT" ? "apiConfirmationEmail" : "apiMutation";
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * The event page's About HTML from the API's plain-text description: each
 * blank-line-separated paragraph a `<p>`, single line breaks kept. The core
 * sanitises it again and derives the plain description from it.
 */
export function descriptionToAboutHtml(description: string): string {
  return description
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${paragraph.split("\n").map(escapeHtml).join("<br>")}</p>`)
    .join("");
}
