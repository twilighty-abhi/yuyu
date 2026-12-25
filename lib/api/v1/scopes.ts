import { z } from "@/lib/zod";

/*
 * Machine API scopes (docs/API.md). Stored as plain strings on
 * ApiClientScope, so a new scope needs no migration; a value this release
 * does not know grants nothing. Add new scopes at the end so the settings
 * page keeps its order.
 */
export const API_SCOPES = [
  "events:read",
  "participants:read",
  "participants:attendance:read",
  "series:read",
  "programme:read",
  "teams:read",
  "feedback:read",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export const apiScopeSchema = z.enum(API_SCOPES);

export function isApiScope(value: string): value is ApiScope {
  return API_SCOPES.some((scope) => scope === value);
}

/** One line per scope for the API access settings page. */
export const API_SCOPE_DESCRIPTIONS: Record<ApiScope, string> = {
  "events:read": "Event details, including drafts.",
  "participants:read": "Confirmed participants: id, display name, registration time.",
  "participants:attendance:read": "With participants:read: who has checked in, and when.",
  "series:read": "Recurring series and their dates.",
  "programme:read": "Published sessions and speakers, as on the event website.",
  "teams:read": "Team names, status and size. No member details.",
  "feedback:read": "Feedback totals per question. No written answers.",
};

/*
 * Machine API write scopes (roadmap 7.1, docs/API.md "Writes"). Core
 * mutations already check them for API-client actors (lib/core/actor.ts),
 * but they are deliberately not in API_SCOPES yet: the settings page cannot
 * grant them and `apiScopeSchema` refuses them until the write routes ship,
 * so no stored client holds one by accident. The write-routes PR moves each
 * one into API_SCOPES together with its route.
 */
export const API_WRITE_SCOPES = [
  /** Register someone for an event (the organiser-side reserveRsvp path). */
  "registrations:write",
  /** Cancel, approve, reject and promote registrations. */
  "registrations:manage",
  /** Check in and undo a check-in. */
  "checkins:write",
  /** Create and edit draft events. */
  "events:write",
  /** Publish an event. */
  "events:publish",
] as const;

export type ApiWriteScope = (typeof API_WRITE_SCOPES)[number];
