import type { ApiScope } from "@/lib/api/v1/scopes";

/*
 * The MCP tool catalogue (docs/MCP.md). Pure and free of server imports, so
 * the AI assistants settings page can list it.
 *
 * A tool is offered to an assistant only when all of these hold:
 * - the organisation turned MCP on (OrganisationMcpSettings.enabled);
 * - the owner allowed the tool's group (OrganisationMcpSettings.toolGroups);
 * - the API credential's client holds `mcp:use` and the tool's scope;
 * - for a tool that changes data (part B), the caller is an API client.
 * Anything else is never listed, so an assistant never sees a tool it
 * cannot call. Add tools and groups at the end so the settings page keeps
 * its order; a group name stored by a later release grants nothing here.
 */

export const MCP_TOOL_GROUPS = [
  "events",
  "registrations",
  "check_ins",
  // Part B (roadmap 8.2): tools that change data, each in its own group so
  // an organisation that allowed reading never starts allowing changes.
  "event_changes",
  "registration_changes",
  "check_in_changes",
  "email_templates",
  "email_template_changes",
] as const;
export type McpToolGroup = (typeof MCP_TOOL_GROUPS)[number];

export type McpToolGroupDefinition = {
  label: string;
  description: string;
  /** Whether the group's tools return personal data about the people who registered. */
  personalData: boolean;
  /** Whether any of the group's tools changes data (part B). */
  changesData: boolean;
};

export const MCP_TOOL_GROUP_DEFINITIONS: Record<McpToolGroup, McpToolGroupDefinition> = {
  events: {
    label: "Events and programme",
    description: "Events, recurring series and their dates, the published programme with published speaker profiles, and feedback totals.",
    personalData: false,
    changesData: false,
  },
  registrations: {
    label: "Registrations",
    description: "Registration lists and counts, registration questions and teams. Names, and with their scopes, email addresses and answers.",
    personalData: true,
    changesData: false,
  },
  check_ins: {
    label: "Check-ins",
    description: "Check-ins and undos as they happen.",
    personalData: true,
    changesData: false,
  },
  event_changes: {
    label: "Create and publish events",
    description: "Create draft events, edit drafts and publish events, which puts them live.",
    personalData: false,
    changesData: true,
  },
  registration_changes: {
    label: "Change registrations",
    description: "Register people with their name and email, approve, decline, promote from the waitlist and cancel registrations, and optionally email the guest.",
    personalData: false,
    changesData: true,
  },
  check_in_changes: {
    label: "Check people in",
    description: "Check registrations in and undo check-ins.",
    personalData: false,
    changesData: true,
  },
  email_templates: {
    label: "Email templates",
    description: "Read the organisation's email templates and drafts, and check a template against Yuyu's rules without saving it.",
    personalData: false,
    changesData: false,
  },
  email_template_changes: {
    label: "Save email template drafts",
    description: "Save email template drafts. A draft is used only after an owner or admin reviews and saves it in Yuyu.",
    personalData: false,
    changesData: true,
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
  // Part B: tools that change data (lib/mcp/writeTools.ts) and email templates (lib/mcp/emailTemplateTools.ts).
  "create_draft_event",
  "update_draft_event",
  "publish_event",
  "create_registration",
  "approve_registration",
  "reject_registration",
  "promote_from_waitlist",
  "cancel_registration",
  "check_in",
  "undo_check_in",
  "list_email_template_kinds",
  "get_email_template",
  "validate_email_template",
  "save_email_template_draft",
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export type McpToolDefinition = {
  group: McpToolGroup;
  /** The machine API scope the credential needs, on top of `mcp:use`. */
  scope: ApiScope;
  title: string;
  /** What the assistant reads before calling it. */
  description: string;
  /**
   * `write` tools change data: they take an idempotency key, run once per
   * key, count against the client's write limit and are audited with the
   * API client as actor. Only an API client credential can call them.
   */
  access?: "write";
  /** Write tools: whether the change can alter or remove what is there (MCP `destructiveHint`), not only add. */
  destructive?: boolean;
  /** Write tools: whether it may email someone outside Yuyu (MCP `openWorldHint`). */
  sendsEmail?: boolean;
};

const IDEMPOTENCY_NOTE = "Send a new idempotencyKey (such as a UUID) for each change; repeating a call with the same key and arguments returns the first answer without changing anything again.";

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
  create_draft_event: {
    group: "event_changes",
    scope: "events:write",
    title: "Create a draft event",
    description: `Creates a one-off event as a draft that nobody can see or register for until it is published. Times are ISO instants, or YYYY-MM-DDTHH:mm in the event's time zone. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: false,
  },
  update_draft_event: {
    group: "event_changes",
    scope: "events:write",
    title: "Edit a draft event",
    description: `Changes some fields of a draft event; fields left out stay as they are. Events that are no longer drafts are refused with DRAFT_ONLY. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
  },
  publish_event: {
    group: "event_changes",
    scope: "events:publish",
    title: "Publish an event",
    description: `Publishes an event and its website: it goes live and people can register. Followers are not emailed. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
  },
  create_registration: {
    group: "registration_changes",
    scope: "registrations:write",
    title: "Register someone",
    description: `Registers a person for an event as an organiser's own add: a full event waitlists them and an approval event leaves them pending. Answers are by question key (list_registration_fields). With notify, the guest gets the email the organiser's own add sends. Events in an event group are refused with PASS_REQUIRED. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: false,
    sendsEmail: true,
  },
  approve_registration: {
    group: "registration_changes",
    scope: "registrations:manage",
    title: "Approve a registration",
    description: `Approves a pending registration, with the children registered with them unless onlyThisPerson. It is refused with CONFLICT when the event has no free place. With notify, the guest is emailed. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
    sendsEmail: true,
  },
  reject_registration: {
    group: "registration_changes",
    scope: "registrations:manage",
    title: "Decline a registration",
    description: `Declines a pending or waitlisted registration, with the children registered with them unless onlyThisPerson. With notify, the guest is emailed. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
    sendsEmail: true,
  },
  promote_from_waitlist: {
    group: "registration_changes",
    scope: "registrations:manage",
    title: "Promote from the waitlist",
    description: `Gives a waitlisted registration a place; refused with CONFLICT while the event is still full. With notify, the guest is emailed. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
    sendsEmail: true,
  },
  cancel_registration: {
    group: "registration_changes",
    scope: "registrations:manage",
    title: "Cancel a registration",
    description: `Cancels a registration on the guest's behalf and gives the place to the waitlist. A parent registered with children needs withChildren. Team members, crew and sponsor staff are managed in Yuyu. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
  },
  check_in: {
    group: "check_in_changes",
    scope: "checkins:write",
    title: "Check someone in",
    description: `Checks a registration in at the door. A registration that is not confirmed needs force. Events with check-in for each day take a day (YYYY-MM-DD); today when left out. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
  },
  undo_check_in: {
    group: "check_in_changes",
    scope: "checkins:write",
    title: "Undo a check-in",
    description: `Undoes a registration's check-in (for one day on events with check-in for each day). A walk-in whose only check-in is undone is removed. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
  },
  list_email_template_kinds: {
    group: "email_templates",
    scope: "email_templates:read",
    title: "List email template kinds",
    description: "Lists the layout and every email the organisation can design, with the values each one offers, the values it must include, and whether the organisation has its own version or a draft waiting for review. Read the email template guide resource before writing a template.",
  },
  get_email_template: {
    group: "email_templates",
    scope: "email_templates:read",
    title: "Get an email template",
    description: "Reads one email template: the organisation's saved version, the draft waiting for review, and Yuyu's Standard version to start from.",
  },
  validate_email_template: {
    group: "email_templates",
    scope: "email_templates:read",
    title: "Check an email template",
    description: "Checks a template exactly as saving would and returns the errors, warnings and what cleaning removed, with the cleaned HTML. Saves nothing and sends nothing.",
  },
  save_email_template_draft: {
    group: "email_template_changes",
    scope: "email_templates:write",
    title: "Save an email template draft",
    description: `Saves a template as a draft for an owner or admin to review in Yuyu; it replaces an earlier draft of the same email. It never changes the emails Yuyu sends: someone with permission to design emails must open it in the editor and save it. Templates with errors are refused; check them first with validate_email_template. ${IDEMPOTENCY_NOTE}`,
    access: "write",
    destructive: true,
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

/** Whether a tool changes data (part B). */
export function isMcpWriteTool(name: McpToolName): boolean {
  return MCP_TOOLS[name].access === "write";
}

/** The name usage is recorded under for a resource read. */
export const MCP_RESOURCE_USAGE_KEY = "resources/read";
