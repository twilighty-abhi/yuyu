
import { API_SCOPE_DESCRIPTIONS, type ApiScope } from "@/lib/api/v1/scopes";
import { orgPermissionsCoverGrant, type OrgPermission } from "@/lib/permissionCatalogue";

/*
 * Scopes an assistant can be granted through OAuth (docs/MCP.md, "Scopes
 * and permissions"). Pure, so the consent screen can show them.
 *
 * They are the machine API scopes the MCP tools use, with the same names,
 * so the tools' scope checks and the personal data disclosures are the same
 * for both ways of connecting. An OAuth assistant acts as the member who
 * connected it: on every request each granted scope counts only while the
 * member's current organisation permissions (built-in role or custom role,
 * lib/permissionCatalogue.ts) allow the same data in the dashboard. A scope
 * not listed here (write scopes, `participants:read`, or one added later) is
 * never granted through OAuth.
 */

export const MCP_OAUTH_SCOPES = [
  "mcp:use",
  "events:read",
  "series:read",
  "programme:read",
  "feedback:read",
  "registrations:read",
  "participants:attendance:read",
  "participants:contact:read",
  "participants:answers:read",
  "teams:read",
  "checkins:read",
] as const satisfies readonly ApiScope[];

export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

/** The scope every OAuth grant holds: without it there is no MCP access. */
export const MCP_OAUTH_BASE_SCOPE: McpOAuthScope = "mcp:use";

/**
 * What the member's organisation permissions must allow for each scope to
 * count, mirroring the dashboard (docs/PERMISSIONS.md): every member sees
 * events, series and the programme read-only; feedback totals need
 * `events.manage`; guest data needs what stands in for the
 * MANAGE_REGISTRATIONS or CHECK_IN grant on every event (`events.manage`
 * or `guests.manage`). Per-event co-organiser grants do not count: an
 * assistant reads the whole organisation, never one event.
 */
const SCOPE_RULES: Record<McpOAuthScope, (held: ReadonlySet<OrgPermission>) => boolean> = {
  "mcp:use": (held) => held.has("org.view"),
  "events:read": (held) => held.has("org.view"),
  "series:read": (held) => held.has("org.view"),
  "programme:read": (held) => held.has("org.view"),
  "feedback:read": (held) => held.has("events.manage"),
  "registrations:read": (held) => orgPermissionsCoverGrant(held, "MANAGE_REGISTRATIONS"),
  "participants:attendance:read": (held) => orgPermissionsCoverGrant(held, "MANAGE_REGISTRATIONS"),
  "participants:contact:read": (held) => orgPermissionsCoverGrant(held, "MANAGE_REGISTRATIONS"),
  "participants:answers:read": (held) => orgPermissionsCoverGrant(held, "MANAGE_REGISTRATIONS"),
  "teams:read": (held) => orgPermissionsCoverGrant(held, "MANAGE_REGISTRATIONS"),
  "checkins:read": (held) => orgPermissionsCoverGrant(held, "CHECK_IN"),
};

/** The people-facing permission each scope needs, for the consent screen and the docs. */
export const MCP_OAUTH_SCOPE_REQUIREMENTS: Record<McpOAuthScope, string> = {
  "mcp:use": "Any member",
  "events:read": "Any member",
  "series:read": "Any member",
  "programme:read": "Any member",
  "feedback:read": "Manage every event",
  "registrations:read": "Manage every event, or Manage guests on every event",
  "participants:attendance:read": "Manage every event, or Manage guests on every event",
  "participants:contact:read": "Manage every event, or Manage guests on every event",
  "participants:answers:read": "Manage every event, or Manage guests on every event",
  "teams:read": "Manage every event, or Manage guests on every event",
  "checkins:read": "Manage every event, or Manage guests on every event",
};

/** One line per scope on the consent screen. */
export const MCP_OAUTH_SCOPE_DESCRIPTIONS: Record<McpOAuthScope, string> = {
  ...(Object.fromEntries(MCP_OAUTH_SCOPES.map((scope) => [scope, API_SCOPE_DESCRIPTIONS[scope]])) as Record<McpOAuthScope, string>),
  "mcp:use": "Connect to Yuyu's AI assistant tools for this organisation. Always included.",
};

/** Scopes that let the assistant read personal data about the people who registered. */
export const MCP_OAUTH_PERSONAL_DATA_SCOPES: ReadonlySet<McpOAuthScope> = new Set<McpOAuthScope>([
  "programme:read",
  "registrations:read",
  "participants:attendance:read",
  "participants:contact:read",
  "participants:answers:read",
  "teams:read",
  "checkins:read",
]);

export function isMcpOAuthScope(value: unknown): value is McpOAuthScope {
  return typeof value === "string" && (MCP_OAUTH_SCOPES as readonly string[]).includes(value);
}

/** Known scopes only, once each, in catalogue order, always with `mcp:use`. */
export function normaliseMcpOAuthScopes(values: Iterable<unknown>): McpOAuthScope[] {
  const wanted = new Set<unknown>(values);
  wanted.add(MCP_OAUTH_BASE_SCOPE);
  return MCP_OAUTH_SCOPES.filter((scope) => wanted.has(scope));
}

/**
 * The scopes an authorization request asks for (RFC 6749 section 3.3): a
 * space-separated list. Unknown scopes are left out rather than refused, as
 * the standard allows; no `scope` parameter asks for every scope. Null when
 * the value is not a well-formed scope list.
 */
export function parseRequestedMcpScopes(value: string | null | undefined): McpOAuthScope[] | null {
  if (value === null || value === undefined || value.trim() === "") return [...MCP_OAUTH_SCOPES];
  if (value.length > 1000 || !/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(value.trim())) return null;
  return normaliseMcpOAuthScopes(value.trim().split(" "));
}

/** The scopes the member's current organisation permissions allow. */
export function mcpScopesAllowedBy(held: ReadonlySet<OrgPermission>): McpOAuthScope[] {
  return MCP_OAUTH_SCOPES.filter((scope) => SCOPE_RULES[scope](held));
}

/**
 * What an OAuth request may use: the granted scopes intersected with what
 * the member's permissions allow right now. Empty without `mcp:use`.
 */
export function effectiveMcpScopes(granted: readonly string[], held: ReadonlySet<OrgPermission>): Set<McpOAuthScope> {
  const wanted = new Set(granted);
  const effective = new Set(MCP_OAUTH_SCOPES.filter((scope) => wanted.has(scope) && SCOPE_RULES[scope](held)));
  return effective.has(MCP_OAUTH_BASE_SCOPE) ? effective : new Set();
}

export function formatMcpScopes(scopes: readonly string[]): string {
  return scopes.join(" ");
}
