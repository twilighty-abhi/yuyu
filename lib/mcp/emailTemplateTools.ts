import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { checkRateLimitById, rateLimitResetSeconds } from "@/lib/rateLimit";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import type { WriteOutcome } from "@/lib/api/v1/idempotencyKey";
import { writeError } from "@/lib/api/v1/writeResults";
import { apiClientActor } from "@/lib/core/actor";
import {
  checkEmailTemplateDraft,
  saveEmailTemplateDraftForActor,
  type EmailTemplateDraftFailure,
} from "@/lib/core/emailTemplateDrafts";
import {
  EMAIL_LAYOUT,
  EMAIL_LAYOUT_KIND,
  EMAIL_TEMPLATE_HTML_MAX,
  EMAIL_TEMPLATE_IDS,
  EMAIL_TEMPLATE_KINDS,
  EMAIL_TEMPLATE_SUBJECT_MAX,
  emailTemplateKind,
  emailTemplateLabel,
  offersUnsubscribe,
  requiredFor,
  variablesFor,
  type EmailTemplateId,
} from "@/lib/emailTemplates/catalog";
import { standardContentPreset, standardLayoutPreset } from "@/lib/emailTemplates/presets";
import { MCP_TOOLS, type McpToolName } from "@/lib/mcp/tools";
import { idempotencyKeySchema, runMcpTool, runMcpWrite } from "@/lib/mcp/writeTools";
import type { McpRequestContext, McpToolRegistrar } from "@/lib/mcp/server";

/*
 * Email template tools (roadmap 8.2 part B, docs/MCP.md, docs/EMAIL_TEMPLATES.md
 * "Drafts from AI assistants"). An assistant reads the catalogue and the
 * organisation's templates, checks a template with the same
 * `checkEmailTemplate` a save runs, and saves a draft. Nothing here changes
 * an email Yuyu sends: `validate_email_template` has no side effects, and a
 * draft is used only after a member holding `emailTemplates.manage` reviews
 * and saves it in the editor.
 *
 * Templates hold value tags such as {{ticketUrl}}, never a recipient's
 * values, so no tool returns a private link or personal data. The agent
 * reference (8.1) is the `yuyu://guides/email-templates` resource.
 */

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const kind = z.enum(EMAIL_TEMPLATE_IDS).describe("The email (or \"layout\"), from list_email_template_kinds.");
const html = z.string().max(EMAIL_TEMPLATE_HTML_MAX * 2).describe(`The template's HTML in the template language, at most ${EMAIL_TEMPLATE_HTML_MAX / 1000} KB.`);
const subject = z.string().max(EMAIL_TEMPLATE_SUBJECT_MAX * 2).optional()
  .describe("Content emails only: the subject in the template language. Yuyu's own subject for the email when left out. Not for the layout.");
const accentColor = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a #rrggbb colour.").optional()
  .describe("The layout only: the brand colour as #rrggbb, used by {{accentColor}}.");

const isoDateTime = z.string().datetime();
const issueSchema = z.object({
  severity: z.enum(["error", "warning", "cleaned"]),
  message: z.string(),
  /** 1-based line of the HTML, when known. */
  line: z.number().int().min(1).nullable(),
}).strict();

const kindDtoSchema = z.object({
  id: z.string(),
  label: z.string(),
  group: z.string().nullable(),
  description: z.string(),
  /** Yuyu's subject, in the template language; null for the layout. */
  defaultSubject: z.string().nullable(),
  /** Values the template must include. */
  required: z.array(z.string()),
  /** Whether recipients can unsubscribe from it, so it offers {{unsubscribeUrl}}. */
  optOut: z.boolean(),
  values: z.array(z.object({ name: z.string(), type: z.string(), description: z.string() }).strict()),
  /** Whether the organisation has its own version in use. */
  customised: z.boolean(),
  /** When a draft waiting for review was saved, or null. */
  draftSavedAt: isoDateTime.nullable(),
}).strict();

const templateContentSchema = z.object({ subject: z.string().nullable(), html: z.string(), accentColor: z.string().nullable() }).strict();

export const emailTemplateKindsResponseSchema = z.object({ data: z.array(kindDtoSchema) }).strict();
export const emailTemplateResponseSchema = z.object({
  data: z.object({
    kind: z.string(),
    label: z.string(),
    /** The organisation's version in use, or null when Yuyu's own is sent. */
    saved: templateContentSchema.extend({ updatedAt: isoDateTime }).strict().nullable(),
    /** The draft waiting for review, or null. */
    draft: templateContentSchema.extend({ savedAt: isoDateTime }).strict().nullable(),
    /** Yuyu's Standard version: the built-in wording, a good starting point. */
    standard: z.object({ subject: z.string().nullable(), html: z.string() }).strict(),
  }).strict(),
}).strict();
export const emailTemplateCheckResponseSchema = z.object({
  data: z.object({
    kind: z.string(),
    /** False when any issue is an error: saving would be refused. */
    ok: z.boolean(),
    /** The subject that was checked (Yuyu's own when none was sent); null for the layout. */
    subject: z.string().nullable(),
    /** A whole HTML document, sent without the layout. */
    fullDocument: z.boolean(),
    issues: z.array(issueSchema),
    /** The HTML as saving would store it, after cleaning. */
    cleanedHtml: z.string(),
  }).strict(),
}).strict();
export const emailTemplateDraftResponseSchema = z.object({
  data: z.object({
    kind: z.string(),
    savedAt: isoDateTime,
    /** Always false: an owner or admin must review the draft and save it in Yuyu before it is used. */
    active: z.literal(false),
    fullDocument: z.boolean(),
    /** Warnings and cleaned notes; a draft with errors is refused. */
    issues: z.array(issueSchema),
    /** Where an owner or admin reviews it in the dashboard (they sign in; it is not a private link). */
    editorPath: z.string(),
  }).strict(),
}).strict();

type Issue = z.infer<typeof issueSchema>;

function issuesOf(issues: ReadonlyArray<{ severity: Issue["severity"]; message: string; line?: number }>): Issue[] {
  return issues.map((issue) => ({ severity: issue.severity, message: issue.message, line: issue.line ?? null }));
}

/** A subject sent for the layout, or a colour for a content email, is a mistake worth naming. */
function misplacedFields(args: { kind: EmailTemplateId; subject?: string; accentColor?: string }): WriteOutcome | null {
  if (args.kind === EMAIL_LAYOUT_KIND && args.subject !== undefined) {
    return writeError("INVALID_REQUEST", { message: "The layout has no subject.", fieldErrors: { subject: ["The layout has no subject; each email has its own."] } });
  }
  if (args.kind !== EMAIL_LAYOUT_KIND && args.accentColor !== undefined) {
    return writeError("INVALID_REQUEST", { message: "Only the layout has a brand colour.", fieldErrors: { accentColor: ["Only the layout has a brand colour."] } });
  }
  return null;
}

/** The per-client bucket for checks: a check sanitises up to 100 KB, so it has the editor preview's limit. */
function checkLimitKey(context: McpRequestContext): string {
  return context.apiClientId ? apiClientRateLimitKey(context.apiClientId) : `mcp-org:${context.organisationId}`;
}

function draftFailure(result: EmailTemplateDraftFailure): WriteOutcome {
  switch (result.code) {
    case "INSUFFICIENT_SCOPE":
    case "FORBIDDEN":
      return writeError("INSUFFICIENT_SCOPE");
    case "RATE_LIMITED":
      return writeError("RATE_LIMITED");
    case "NOT_FOUND":
      return writeError("RESOURCE_NOT_FOUND");
    case "INVALID_TEMPLATE": {
      const errors = (result.issues ?? []).filter((issue) => issue.severity === "error").map((issue) => (issue.line ? `Line ${issue.line}: ${issue.message}` : issue.message));
      return writeError("INVALID_REQUEST", { message: result.error, fieldErrors: errors.length > 0 ? { template: errors } : undefined });
    }
    default:
      return writeError("INTERNAL_ERROR");
  }
}

async function listKinds(organisationId: string): Promise<WriteOutcome> {
  const [saved, drafts] = await Promise.all([
    prisma.organisationEmailTemplate.findMany({ where: { organisationId }, select: { kind: true } }),
    prisma.organisationEmailTemplateDraft.findMany({ where: { organisationId }, select: { kind: true, updatedAt: true } }),
  ]);
  const customised = new Set(saved.map((row) => row.kind));
  const draftAt = new Map(drafts.map((row) => [row.kind, row.updatedAt.toISOString()]));
  const values = (id: EmailTemplateId) => variablesFor(id).map((variable) => ({ name: variable.name, type: variable.type, description: variable.description }));
  const layout = {
    id: EMAIL_LAYOUT_KIND,
    label: EMAIL_LAYOUT.label,
    group: null,
    description: EMAIL_LAYOUT.description,
    defaultSubject: null,
    required: requiredFor(EMAIL_LAYOUT_KIND),
    optOut: offersUnsubscribe(EMAIL_LAYOUT_KIND),
    values: values(EMAIL_LAYOUT_KIND),
    customised: customised.has(EMAIL_LAYOUT_KIND),
    draftSavedAt: draftAt.get(EMAIL_LAYOUT_KIND) ?? null,
  };
  const kinds = EMAIL_TEMPLATE_KINDS.map((definition) => ({
    id: definition.id,
    label: definition.label,
    group: definition.group,
    description: definition.description,
    defaultSubject: definition.defaultSubject,
    required: [...definition.required],
    optOut: definition.optOut === true,
    values: values(definition.id),
    customised: customised.has(definition.id),
    draftSavedAt: draftAt.get(definition.id) ?? null,
  }));
  return { status: 200, body: emailTemplateKindsResponseSchema.parse({ data: [layout, ...kinds] }) };
}

async function getTemplate(organisationId: string, id: EmailTemplateId): Promise<WriteOutcome> {
  const [saved, draft] = await Promise.all([
    prisma.organisationEmailTemplate.findUnique({ where: { organisationId_kind: { organisationId, kind: id } }, select: { subject: true, html: true, accentColor: true, updatedAt: true } }),
    prisma.organisationEmailTemplateDraft.findUnique({ where: { organisationId_kind: { organisationId, kind: id } }, select: { subject: true, html: true, accentColor: true, updatedAt: true } }),
  ]);
  const standard = id === EMAIL_LAYOUT_KIND ? standardLayoutPreset() : standardContentPreset(id);
  return {
    status: 200,
    body: emailTemplateResponseSchema.parse({
      data: {
        kind: id,
        label: emailTemplateLabel(id),
        saved: saved ? { subject: saved.subject, html: saved.html, accentColor: saved.accentColor, updatedAt: saved.updatedAt.toISOString() } : null,
        draft: draft ? { subject: draft.subject, html: draft.html, accentColor: draft.accentColor, savedAt: draft.updatedAt.toISOString() } : null,
        standard: { subject: id === EMAIL_LAYOUT_KIND ? null : (standard.subject ?? emailTemplateKind(id).defaultSubject), html: standard.html },
      },
    }),
  };
}

export const EMAIL_TEMPLATE_TOOL_REGISTRARS = {
  list_email_template_kinds: (server, context) =>
    server.registerTool("list_email_template_kinds", {
      title: MCP_TOOLS.list_email_template_kinds.title,
      description: MCP_TOOLS.list_email_template_kinds.description,
      inputSchema: z.object({}).strict(),
      outputSchema: emailTemplateKindsResponseSchema,
      annotations: READ_ONLY,
    }, () => runMcpTool("list_email_template_kinds", context, () => listKinds(context.organisationId))),

  get_email_template: (server, context) =>
    server.registerTool("get_email_template", {
      title: MCP_TOOLS.get_email_template.title,
      description: MCP_TOOLS.get_email_template.description,
      inputSchema: z.object({ kind }).strict(),
      outputSchema: emailTemplateResponseSchema,
      annotations: READ_ONLY,
    }, (args) => runMcpTool("get_email_template", context, () => getTemplate(context.organisationId, args.kind))),

  validate_email_template: (server, context) =>
    server.registerTool("validate_email_template", {
      title: MCP_TOOLS.validate_email_template.title,
      description: MCP_TOOLS.validate_email_template.description,
      inputSchema: z.object({ kind, html, subject, accentColor }).strict(),
      outputSchema: emailTemplateCheckResponseSchema,
      annotations: READ_ONLY,
    }, (args) => runMcpTool("validate_email_template", context, async () => {
      if (!(await checkRateLimitById("emailTemplatePreview", checkLimitKey(context)))) return writeError("RATE_LIMITED");
      const misplaced = misplacedFields(args);
      if (misplaced) return misplaced;
      const check = checkEmailTemplateDraft({ kind: args.kind, html: args.html, subject: args.subject, accentColor: args.accentColor });
      return {
        status: 200,
        body: emailTemplateCheckResponseSchema.parse({
          data: { kind: args.kind, ok: check.ok, subject: check.subject, fullDocument: check.fullDocument, issues: issuesOf(check.issues), cleanedHtml: check.html },
        }),
      };
    }, { retryAfter: () => rateLimitResetSeconds("emailTemplatePreview", checkLimitKey(context)) })),

  save_email_template_draft: (server, context) =>
    server.registerTool("save_email_template_draft", {
      title: MCP_TOOLS.save_email_template_draft.title,
      description: MCP_TOOLS.save_email_template_draft.description,
      inputSchema: z.object({ kind, html, subject, accentColor, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: emailTemplateDraftResponseSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, (args) => {
      const body = Object.fromEntries(Object.entries({ kind: args.kind, html: args.html, subject: args.subject, accentColor: args.accentColor }).filter(([, value]) => value !== undefined));
      // There is no /api/v1 route for drafts; the fingerprint names the tool.
      return runMcpWrite("save_email_template_draft", context, args.idempotencyKey, { method: "MCP", path: "save_email_template_draft", body }, async (writeContext) => {
        const misplaced = misplacedFields(args);
        if (misplaced) return misplaced;
        const organisation = await prisma.organisation.findUnique({ where: { id: writeContext.organisationId }, select: { slug: true } });
        if (!organisation) return writeError("RESOURCE_NOT_FOUND");
        const result = await saveEmailTemplateDraftForActor(apiClientActor(writeContext), { organisationSlug: organisation.slug, ...body });
        if (!result.ok) return draftFailure(result);
        return {
          status: 200,
          body: emailTemplateDraftResponseSchema.parse({
            data: {
              kind: result.data.kind,
              savedAt: result.data.savedAt,
              active: false,
              fullDocument: result.data.fullDocument,
              issues: issuesOf(result.data.issues),
              editorPath: `/dashboard/${encodeURIComponent(organisation.slug)}/settings/email-templates/${result.data.kind}`,
            },
          }),
        };
      });
    }),
} satisfies Partial<Record<McpToolName, McpToolRegistrar>>;
