import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { z } from "@/lib/zod";
import { recordAuditEvent } from "@/lib/audit";
import { canManageEmailTemplates, getMembership } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import {
  actorAuditFields,
  actorMayAct,
  isActorRateLimited,
  missingScope,
  resolveActorOrganisation,
  type CoreActor,
} from "@/lib/core/actor";
import {
  EMAIL_LAYOUT_KIND,
  EMAIL_TEMPLATE_HTML_MAX,
  EMAIL_TEMPLATE_IDS,
  EMAIL_TEMPLATE_SUBJECT_MAX,
  emailTemplateKind,
  type EmailTemplateId,
} from "@/lib/emailTemplates/catalog";
import type { TemplateIssue } from "@/lib/emailTemplates/engine";
import { checkEmailTemplate } from "@/lib/emailTemplates/sanitize";
import type { ActionResult } from "@/app/actions/org";

/*
 * Email template drafts (roadmap 8.2 part B, docs/EMAIL_TEMPLATES.md
 * "Drafts from AI assistants").
 *
 * An AI assistant connected through MCP saves a template as a draft
 * (`OrganisationEmailTemplateDraft`), never as the organisation's template:
 * delivery reads only `OrganisationEmailTemplate`, so a draft changes no
 * email. A member holding `emailTemplates.manage` opens the draft in the
 * editor, reviews the preview and saves it there to use it (the save
 * removes the draft it came from), or discards it.
 *
 * A draft is checked with `checkEmailTemplate` and stored sanitised, like a
 * saved template, and checked again when the editor saves it. The audit
 * log records the kind and size only, never template text.
 */

/** What a person needs to save or discard a draft: the catalogue permission behind the email templates settings. */
export const EMAIL_TEMPLATE_DRAFT_PERMISSION = "emailTemplates.manage" as const;

export const EMAIL_TEMPLATE_DRAFT_REFUSAL = "You do not have permission to change email templates.";
export const EMAIL_TEMPLATE_DRAFT_RATE_LIMITED = "Too many template changes. Try again shortly.";
export const EMAIL_TEMPLATE_DRAFT_INVALID = "Fix the errors before saving.";

const kindSchema = z.enum(EMAIL_TEMPLATE_IDS);
const colourSchema = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Choose a colour as #rrggbb.");

/** A draft's content. `subject` and `accentColor` follow the kind: content kinds have a subject, the layout a colour. */
export const emailTemplateDraftContentSchema = z.object({
  kind: kindSchema,
  // The size limit is checked by `checkEmailTemplate` with a helpful message; this only bounds the input.
  html: z.string().max(EMAIL_TEMPLATE_HTML_MAX * 2),
  subject: z.string().max(EMAIL_TEMPLATE_SUBJECT_MAX * 2).nullable().optional(),
  accentColor: colourSchema.nullable().optional(),
}).strict();

const saveSchema = emailTemplateDraftContentSchema.extend({ organisationSlug: z.string().trim().min(1).max(120) }).strict();
const discardSchema = z.object({
  organisationSlug: z.string().trim().min(1).max(120),
  kind: kindSchema,
  draftId: z.string().trim().min(1).max(64),
}).strict();

export type EmailTemplateDraftContent = z.infer<typeof emailTemplateDraftContentSchema>;

/**
 * The subject and colour a draft is checked and stored with: a content kind
 * without a subject gets Yuyu's own subject for it; the layout has no
 * subject, and only the layout keeps a colour.
 */
export function normaliseDraftContent(content: Pick<EmailTemplateDraftContent, "kind" | "subject" | "accentColor">): { subject: string | null; accentColor: string | null } {
  if (content.kind === EMAIL_LAYOUT_KIND) return { subject: null, accentColor: content.accentColor?.toUpperCase() ?? null };
  const subject = content.subject ?? emailTemplateKind(content.kind).defaultSubject;
  return { subject: subject.trim(), accentColor: null };
}

/**
 * Check a draft exactly as a save would, without saving: the sanitised
 * source, the issues (errors stop a save; warnings and cleaned notes do
 * not) and whether it is a whole document sent without the layout. Pure.
 */
export function checkEmailTemplateDraft(content: EmailTemplateDraftContent) {
  const { subject, accentColor } = normaliseDraftContent(content);
  return { ...checkEmailTemplate(content.kind, content.html, subject), accentColor };
}

export type SavedEmailTemplateDraft = { id: string; kind: EmailTemplateId; savedAt: string; issues: TemplateIssue[]; fullDocument: boolean };

export type EmailTemplateDraftFailure = {
  ok: false;
  error: string;
  code?: "INSUFFICIENT_SCOPE" | "INVALID_TEMPLATE" | "RATE_LIMITED" | "NOT_FOUND" | "FORBIDDEN";
  issues?: TemplateIssue[];
};

/**
 * Save (or replace) the organisation's draft of one email or the layout.
 * An API client needs `email_templates:write` and acts only in its own
 * organisation; a person needs `emailTemplates.manage`. Never touches the
 * organisation's saved template.
 */
export async function saveEmailTemplateDraftForActor(
  actor: CoreActor,
  input: unknown,
): Promise<{ ok: true; data: SavedEmailTemplateDraft } | EmailTemplateDraftFailure> {
  const scopeRefusal = missingScope(actor, "email_templates:write");
  if (scopeRefusal) return scopeRefusal;
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid template.", code: "INVALID_TEMPLATE" };
  const organisation = await resolveActorOrganisation(actor, parsed.data.organisationSlug);
  if (!organisation) return { ok: false, error: "Organisation not found.", code: "NOT_FOUND" };
  const membership = actor.kind === "user" ? await getMembership(actor.userId, organisation.id) : null;
  if (!(await actorMayAct(actor, organisation.id, "email_templates:write", async () => canManageEmailTemplates(membership)))) {
    return { ok: false, error: EMAIL_TEMPLATE_DRAFT_REFUSAL, code: "FORBIDDEN" };
  }
  if (await isActorRateLimited(actor, "emailTemplateManage")) return { ok: false, error: EMAIL_TEMPLATE_DRAFT_RATE_LIMITED, code: "RATE_LIMITED" };

  const { kind } = parsed.data;
  const check = checkEmailTemplateDraft(parsed.data);
  if (!check.ok) return { ok: false, error: EMAIL_TEMPLATE_DRAFT_INVALID, code: "INVALID_TEMPLATE", issues: check.issues };

  const savedByApiClientId = actor.kind === "apiClient" ? actor.apiClientId : null;
  const write = () => prisma.$transaction(async (tx) => {
    const row = await tx.organisationEmailTemplateDraft.upsert({
      where: { organisationId_kind: { organisationId: organisation.id, kind } },
      create: { organisationId: organisation.id, kind, html: check.html, subject: check.subject, accentColor: check.accentColor, savedByApiClientId },
      update: { html: check.html, subject: check.subject, accentColor: check.accentColor, savedByApiClientId },
      select: { id: true, updatedAt: true },
    });
    // The kind and size only: template text is the organisation's content, not an event about it.
    await recordAuditEvent({
      action: "EMAIL_TEMPLATE_DRAFT_SAVED",
      ...actorAuditFields(actor),
      organisationId: organisation.id,
      targetType: "OrganisationEmailTemplateDraft",
      targetId: row.id,
      metadata: { kind, bytes: check.html.length, fullDocument: check.fullDocument },
      client: tx,
    });
    return row;
  });
  let saved: { id: string; updatedAt: Date };
  try {
    saved = await write();
  } catch (error) {
    // Two first drafts of one kind at once: the loser's insert hits the
    // unique index; the row exists now, so the second attempt updates it.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    saved = await write();
  }
  return { ok: true, data: { id: saved.id, kind, savedAt: saved.updatedAt.toISOString(), issues: check.issues, fullDocument: check.fullDocument } };
}

/** Throw a draft away without using it. A person with `emailTemplates.manage` only. */
export async function discardEmailTemplateDraftForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = discardSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid template." };
  const organisation = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true } });
  if (!organisation) return { ok: false, error: "Organisation not found." };
  if (!canManageEmailTemplates(await getMembership(actorUserId, organisation.id))) return { ok: false, error: EMAIL_TEMPLATE_DRAFT_REFUSAL };
  if (await isActionRateLimited("emailTemplateManage", actorUserId)) return { ok: false, error: EMAIL_TEMPLATE_DRAFT_RATE_LIMITED };
  await prisma.$transaction(async (tx) => {
    const removed = await tx.organisationEmailTemplateDraft.deleteMany({
      where: { id: parsed.data.draftId, organisationId: organisation.id, kind: parsed.data.kind },
    });
    if (removed.count === 0) return;
    await recordAuditEvent({
      action: "EMAIL_TEMPLATE_DRAFT_DISCARDED",
      actorUserId,
      organisationId: organisation.id,
      targetType: "OrganisationEmailTemplateDraft",
      targetId: parsed.data.draftId,
      metadata: { kind: parsed.data.kind },
      client: tx,
    });
  });
  return { ok: true };
}

/** Which draft an editor save came from: its id and the time it was saved, as the editor loaded it. */
export const draftOriginSchema = z.object({
  id: z.string().trim().min(1).max(64),
  savedAt: z.string().datetime(),
}).strict();

export type DraftOrigin = z.infer<typeof draftOriginSchema>;

/**
 * Inside the editor's save transaction: remove the draft the saved template
 * came from, only if it is still the version the member reviewed (an
 * assistant's newer save stays for review). True when one was removed.
 */
export async function consumeEmailTemplateDraft(
  tx: Prisma.TransactionClient,
  params: { organisationId: string; kind: EmailTemplateId; origin: DraftOrigin },
): Promise<boolean> {
  const removed = await tx.organisationEmailTemplateDraft.deleteMany({
    where: { id: params.origin.id, organisationId: params.organisationId, kind: params.kind, updatedAt: new Date(params.origin.savedAt) },
  });
  return removed.count > 0;
}
