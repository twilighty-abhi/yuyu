import type { ApiScope } from "@/lib/api/v1/scopes";

/*
 * The MCP tool catalogue (docs/MCP.md). Pure and free of server imports, so
 * the AI assistants settings page can list it.
 *
 * A tool is offered to an assistant only when all of these hold:
 * - the organisation turned MCP on (OrganisationMcpSettings.enabled);
 * - the owner allowed the tool's group (OrganisationMcpSettings.toolGroups);
 * - the API credential's client holds `mcp:use` and the tool's scope.
 * Anything else is never listed, so an assistant never sees a tool it
 * cannot call. Add tools and groups at the end so the settings page keeps
 * its order; a group name stored by a later release grants nothing here.
 */

export const MCP_TOOL_GROUPS = ["events", "registrations", "check_ins"] as const;
export type McpToolGroup = (typeof MCP_TOOL_GROUPS)[number];

export type McpToolGroupDefinition = {
  label: string;
  description: string;
  /** Whether the group's tools return personal data about the people who registered. */
  personalData: boolean;
};

export const MCP_TOOL_GROUP_DEFINITIONS: Record<McpToolGroup, McpToolGroupDefinition> = {
  events: {
    label: "Events and programme",
    description: "Events, recurring series and their dates, the published programme with published speaker profiles, and feedback totals.",
    personalData: false,
  },
  registrations: {
    label: "Registrations",
    description: "Registration lists and counts, registration questions and teams. Names, and with their scopes, email addresses and answers.",
    personalData: true,
  },
  check_ins: {
    label: "Check-ins",
    description: "Check-ins and undos as they happen.",
    personalData: true,
  },
};

export const MCP_TOOL_NAMES = [
  "list_events",
  "get_event",
  "list_series",
  "list_series_dates",
  "get_programme",
  "get_feedback_summary",
  "list_registrations",
  "list_registration_fields",
  "get_registration_counts",
  "list_teams",
  "list_check_ins",
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export type McpToolDefinition = {
  group: McpToolGroup;
  /** The machine API scope the credential needs, on top of `mcp:use`. */
  scope: ApiScope;
  title: string;
  /** What the assistant reads before calling it. */
  description: string;
};

export const MCP_TOOLS: Record<McpToolName, McpToolDefinition> = {
  list_events: {
    group: "events",
    scope: "events:read",
    title: "List events",
    description: "Lists the organisation's one-off events in every status (draft, published, hidden, cancelled), newest first. Recurring series are listed by list_series.",
  },
  get_event: {
    group: "events",
    scope: "events:read",
    title: "Get an event",
    description: "Reads one event of the organisation by its id.",
  },
  list_series: {
    group: "events",
    scope: "series:read",
    title: "List recurring series",
    description: "Lists the organisation's recurring series, newest first. Read their dates with list_series_dates.",
  },
  list_series_dates: {
    group: "events",
    scope: "series:read",
    title: "List a series' dates",
    description: "Lists the dates of one recurring series, earliest first, optionally between two instants.",
  },
  get_programme: {
    group: "events",
    scope: "programme:read",
    title: "Get an event's programme",
    description: "Reads an event's published sessions and speakers, with the fields the event website shows. Without `part`, returns the first page of both; with `part`, one of them, page by page.",
  },
  get_feedback_summary: {
    group: "events",
    scope: "feedback:read",
    title: "Get feedback totals",
    description: "Reads the totals of an event's feedback form: responses, answers per question, counts per option and averages. Never written answers or who responded.",
  },
  list_registrations: {
    group: "registrations",
    scope: "registrations:read",
    title: "List registrations",
    description: "Lists an event's registrations in every status, newest first: id, status, display name, registration time, team, crew, walk-in and child flags. `include` adds attendance, contact details or answers when the credential has the scope for each.",
  },
  list_registration_fields: {
    group: "registrations",
    scope: "participants:answers:read",
    title: "List registration questions",
    description: "Lists an event's registration questions in form order. Answers in list_registrations are keyed by each question's `key`.",
  },
  get_registration_counts: {
    group: "registrations",
    scope: "registrations:read",
    title: "Count registrations",
    description: "Counts an event's registrations by status, with crew and checked-in counts and the event's capacity. Counts only, no names.",
  },
  list_teams: {
    group: "registrations",
    scope: "teams:read",
    title: "List teams",
    description: "Lists the teams of a team-registration event, newest first: name, status, member count and whether they are looking for members. No member details.",
  },
  list_check_ins: {
    group: "check_ins",
    scope: "checkins:read",
    title: "List check-in changes",
    description: "Lists an event's check-ins, undos and removed registrations in the order Yuyu recorded them, about a minute behind. Always returns a cursor: send it back to continue.",
  },
};

export function isMcpToolGroup(value: unknown): value is McpToolGroup {
  return typeof value === "string" && (MCP_TOOL_GROUPS as readonly string[]).includes(value);
}

/** Only known groups, once each, in catalogue order: what a stored list actually allows. */
export function allowedMcpToolGroups(values: readonly unknown[] | null | undefined): McpToolGroup[] {
  if (!values || values.length === 0) return [];
  const wanted = new Set(values.filter(isMcpToolGroup));
  return MCP_TOOL_GROUPS.filter((group) => wanted.has(group));
}

/** The tools of one group, in catalogue order. */
export function mcpToolsInGroup(group: McpToolGroup): McpToolName[] {
  return MCP_TOOL_NAMES.filter((name) => MCP_TOOLS[name].group === group);
}

/**
 * The tools an assistant may see and call: the group is allowed by the
 * organisation and the credential holds the tool's scope. The caller has
 * already checked that MCP is on and that the credential holds `mcp:use`.
 */
export function visibleMcpTools(scopes: ReadonlySet<string>, groups: readonly McpToolGroup[]): McpToolName[] {
  const allowed = new Set(groups);
  return MCP_TOOL_NAMES.filter((name) => allowed.has(MCP_TOOLS[name].group) && scopes.has(MCP_TOOLS[name].scope));
}

/** The name usage is recorded under for a resource read. */
export const MCP_RESOURCE_USAGE_KEY = "resources/read";
