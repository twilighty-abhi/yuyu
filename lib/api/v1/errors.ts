import { NextResponse } from "next/server";
import type { API_ERROR_CODES } from "@/lib/api/v1/schemas";

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

const messages: Record<ApiErrorCode, string> = {
  INVALID_REQUEST: "The request is invalid.",
  INVALID_CREDENTIAL: "A valid API credential is required.",
  INSUFFICIENT_SCOPE: "The API client does not have the required scope.",
  RESOURCE_NOT_FOUND: "The requested resource was not found.",
  RATE_LIMITED: "Too many requests. Try again later.",
  INTERNAL_ERROR: "The request could not be completed.",
  IDEMPOTENCY_KEY_REUSED: "This Idempotency-Key was already used for a different request. Use a new key for a new request.",
  IDEMPOTENCY_KEY_IN_USE: "A request with this Idempotency-Key is still running. Retry shortly.",
  CONFLICT: "That change could not be made.",
  ALREADY_REGISTERED: "This email is already registered for this event.",
  PASS_REQUIRED: "This event is part of an event group. People register for it with a pass from the group.",
  NEEDS_FORCE: "This registration is not confirmed. Send force to check it in anyway.",
  HAS_CHILDREN: "This registration has children registered with it. Send withChildren to cancel them together.",
  TEAM_MEMBER: "This registration belongs to a team. Manage the whole team in Yuyu.",
  DRAFT_ONLY: "API clients create and edit draft events only. Publish with the publish call.",
  CONFIRMATION_EMAIL_LIMIT: "This API client has sent as many registration emails as it may today. Retry without notify, or tomorrow.",
  BUSY: "Yuyu is busy with another change to the same records. Nothing was saved. Retry with the same Idempotency-Key shortly.",
};

export type ApiErrorOptions = {
  retryAfter?: number;
  /** A UI-safe message replacing the code's default (core refusals on writes). */
  message?: string;
  /** Writes only: problems by request field. */
  fieldErrors?: Record<string, string[]>;
};

/** The JSON body of an error response (also what an idempotent write stores). */
export function apiErrorBody(code: ApiErrorCode, options: ApiErrorOptions = {}) {
  return {
    error: {
      code,
      message: options.message ?? messages[code],
      ...(options.fieldErrors && Object.keys(options.fieldErrors).length > 0 ? { fieldErrors: options.fieldErrors } : {}),
    },
  };
}

export function apiError(
  code: ApiErrorCode,
  status: number,
  options?: ApiErrorOptions,
) {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (status === 401) headers["WWW-Authenticate"] = 'Bearer realm="Yuyu API"';
  if (options?.retryAfter) headers["Retry-After"] = String(options.retryAfter);
  return NextResponse.json(apiErrorBody(code, options), { status, headers });
}
