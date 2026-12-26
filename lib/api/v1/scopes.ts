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
  "registrations:read",
  "participants:contact:read",
  "participants:answers:read",
  "checkins:read",
  "mcp:use",
  // Organisation email templates (roadmap 8.2 part B): MCP tools only for now.
  "email_templates:read",
  // Writes (roadmap 7.1): each one is also listed in API_WRITE_SCOPES below.
  "registrations:write",
  "registrations:manage",
  "checkins:write",
  "events:write",
  "events:publish",
  "email_templates:write",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export const apiScopeSchema = z.enum(API_SCOPES);

export function isApiScope(value: string): value is ApiScope {
  return API_SCOPES.some((scope) => scope === value);
}

/** One line per scope for the API access settings page. */
export const API_SCOPE_DESCRIPTIONS: Record<ApiScope, string> = {
  "events:read": "Event details, including drafts.",
  "participants:read": "Personal data: confirmed participants' names and registration times.",
  "participants:attendance:read": "Personal data: with participants:read or registrations:read, who has checked in, and when.",
  "series:read": "Recurring series and their dates.",
  "programme:read": "Published sessions and speakers, as on the event website.",
  "teams:read": "Team names, status and size. No member details.",
  "feedback:read": "Feedback totals per question. No written answers.",
  "registrations:read": "Personal data: registrations in every status, with names.",
  "participants:contact:read": "Personal data: with registrations:read, email addresses and a child's parent.",
  "participants:answers:read": "Personal data: registration questions and each person's answers.",
  "checkins:read": "Personal data: check-ins and undos as they happen, since a cursor.",
  "mcp:use": "Connect an AI assistant through MCP. It can use only the tools your other scopes and the AI assistants settings allow.",
  "registrations:write": "Changes data: register people for events, with their name, email and answers.",
  "registrations:manage": "Changes data: cancel, approve, decline and promote registrations from the waitlist.",
  "checkins:write": "Changes data: check people in and undo check-ins.",
  "events:write": "Changes data: create draft events and edit drafts.",
  "events:publish": "Changes data: publish events, which puts them live.",
  "email_templates:read": "The organisation's email templates and drafts, and checking a template. AI assistants (MCP) only.",
  "email_templates:write": "Changes data: save email template drafts for an owner or admin to review. Never changes the emails Yuyu sends. AI assistants (MCP) only.",
};

/*
 * Machine API write scopes (roadmap 7.1, docs/API.md "Writes"). Each one is
 * granted like any other scope (it is in API_SCOPES) and is checked twice:
 * by the write route (lib/api/v1/writes.ts) and again by the core mutation
 * for an API-client actor (lib/core/actor.ts).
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
  /**
   * Save an email template draft (MCP `save_email_template_draft`). The
   * dashboard's counterpart is the catalogue permission
   * `emailTemplates.manage` (lib/core/emailTemplateDrafts.ts checks it for
   * a person); a draft is never used until a member holding it saves it in
   * the editor.
   */
  "email_templates:write",
] as const satisfies readonly ApiScope[];

export type ApiWriteScope = (typeof API_WRITE_SCOPES)[number];

/**
 * Scopes whose responses hold personal data: registrants' names, contact
 * details, answers and attendance, and also published speaker profiles and
 * team names, which can identify people.
 * Each one is listed as a disclosure in the personal data registry
 * (lib/personalData/registry.ts, docs/PERSONAL_DATA.md);
 * tests/unit/personal-data-registry.test.ts keeps the two in step.
 */
export const API_PERSONAL_DATA_SCOPES = [
  "participants:read",
  "participants:attendance:read",
  "programme:read",
  "teams:read",
  "registrations:read",
  "participants:contact:read",
  "participants:answers:read",
  "checkins:read",
] as const satisfies readonly ApiScope[];
