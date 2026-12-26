"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageEmailTemplates, getMembership } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { enqueueEmailTemplateTest } from "@/lib/outbox";
import { startOutboxWorker } from "@/lib/outboxWorker";
import { EMAIL_LAYOUT_KIND, EMAIL_TEMPLATE_HTML_MAX, EMAIL_TEMPLATE_IDS, EMAIL_TEMPLATE_SUBJECT_MAX, type EmailTemplateId } from "@/lib/emailTemplates/catalog";
import type { TemplateIssue } from "@/lib/emailTemplates/engine";
import { checkEmailTemplate } from "@/lib/emailTemplates/sanitize";
import { previewOrganisationEmailTemplate, type EmailTemplatePreview } from "@/lib/emailTemplates/management";
import { consumeEmailTemplateDraft, discardEmailTemplateDraftForUser, draftOriginSchema } from "@/lib/core/emailTemplateDrafts";
import type { ActionResult } from "./org";

/*
 * Organisation email templates (docs/EMAIL_TEMPLATES.md): OWNER/ADMIN only.
 * Every action resolves the organisation from its slug, checks the member's
 * role, rate limits, then validates. Templates are sanitised and checked on
 * the server before they are saved; the browser's copy is never trusted.
 */

const organisationSlug = z.string().trim().min(1).max(120);
const kind = z.enum(EMAIL_TEMPLATE_IDS);
// The size limit is checked by `checkEmailTemplate` with a helpful message; this only bounds the request.
const html = z.string().max(EMAIL_TEMPLATE_HTML_MAX * 2);
const subject = z.string().max(EMAIL_TEMPLATE_SUBJECT_MAX * 2).nullable().optional();
const accentColor = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Choose a colour as #rrggbb.").nullable().optional();

const draftSchema = z.object({ organisationSlug, kind, html, subject, accentColor }).strict();
// A save may come from an AI assistant's draft the member opened for review; that draft is removed with the save.
const saveSchema = draftSchema.extend({ fromDraft: draftOriginSchema.optional() }).strict();
const resetSchema = z.object({ organisationSlug, kind }).strict();
const discardInputSchema = z.object({ organisationSlug, kind, draftId: z.string().max(64) }).strict();

type Bucket = "emailTemplateManage" | "emailTemplatePreview" | "emailTemplateTest";
type Access = { error: string } | { userId: string; organisation: { id: string; slug: string } };

const RATE_LIMITED: Record<Bucket, string> = {
  emailTemplateManage: "Too many template changes. Try again shortly.",
  emailTemplatePreview: "The preview is updating too often. Pause for a moment.",
  emailTemplateTest: "Too many test emails. Please wait a little before sending another.",
};

async function requireEmailTemplateAdmin(slug: string, bucket: Bucket): Promise<Access> {
  const session = await auth();
  if (!session?.user?.id) return { error: "You must be signed in." };
  const organisation = await prisma.organisation.findUnique({ where: { slug }, select: { id: true, slug: true } });
  if (!organisation) return { error: "Organisation not found." };
  const membership = await getMembership(session.user.id, organisation.id);
  if (!canManageEmailTemplates(membership)) return { error: "You do not have permission to change email templates." };
  if (await isActionRateLimited(bucket, session.user.id)) return { error: RATE_LIMITED[bucket] };
  return { userId: session.user.id, organisation };
}

function revalidate(slug: string, id: EmailTemplateId) {
  revalidatePath(`/dashboard/${slug}/settings`);
  revalidatePath(`/dashboard/${slug}/settings/email-templates`);
  revalidatePath(`/dashboard/${slug}/settings/email-templates/${id}`);
}

function subjectFor(id: EmailTemplateId, value: string | null | undefined): string | null {
  return id === EMAIL_LAYOUT_KIND ? null : (value ?? "");
}

export type SaveEmailTemplateResult = ActionResult<{ html: string; subject: string | null; issues: TemplateIssue[]; updatedAt: string }> & { issues?: TemplateIssue[] };

/** Check and save the organisation's version of one email or of the layout. */
export async function saveEmailTemplate(input: unknown): Promise<SaveEmailTemplateResult> {
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message === "Choose a colour as #rrggbb." ? "Choose a colour as #rrggbb." : "Invalid template." };
  const access = await requireEmailTemplateAdmin(parsed.data.organisationSlug, "emailTemplateManage");
  if ("error" in access) return { ok: false, error: access.error };
  const id = parsed.data.kind;
  const subjectText = subjectFor(id, parsed.data.subject);
  const check = checkEmailTemplate(id, parsed.data.html, subjectText === null ? null : subjectText.trim());
  if (!check.ok) return { ok: false, error: "Fix the errors before saving.", issues: check.issues };
  const accent = id === EMAIL_LAYOUT_KIND ? (parsed.data.accentColor ?? null) : null;

  const saved = await prisma.$transaction(async (tx) => {
    const existing = await tx.organisationEmailTemplate.findUnique({ where: { organisationId_kind: { organisationId: access.organisation.id, kind: id } }, select: { id: true } });
    const row = await tx.organisationEmailTemplate.upsert({
      where: { organisationId_kind: { organisationId: access.organisation.id, kind: id } },
      create: { organisationId: access.organisation.id, kind: id, html: check.html, subject: subjectText?.trim() ?? null, accentColor: accent, updatedByUserId: access.userId },
      update: { html: check.html, subject: subjectText?.trim() ?? null, accentColor: accent, updatedByUserId: access.userId },
      select: { id: true, updatedAt: true },
    });
    const fromAssistantDraft = parsed.data.fromDraft
      ? await consumeEmailTemplateDraft(tx, { organisationId: access.organisation.id, kind: id, origin: parsed.data.fromDraft })
      : false;
    // No template text in the audit log: it is the organisation's content, not an event about it.
    await recordAuditEvent({
      action: existing ? "EMAIL_TEMPLATE_UPDATED" : "EMAIL_TEMPLATE_CREATED",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "OrganisationEmailTemplate",
      targetId: row.id,
      metadata: { kind: id, bytes: check.html.length, fullDocument: check.fullDocument, ...(fromAssistantDraft ? { fromAssistantDraft: true } : {}) },
      client: tx,
    });
    return row;
  });
  revalidate(access.organisation.slug, id);
  return { ok: true, data: { html: check.html, subject: subjectText?.trim() ?? null, issues: check.issues, updatedAt: saved.updatedAt.toISOString() } };
}

/** Go back to Yuyu's own email (or layout) by removing the organisation's version. */
export async function resetEmailTemplate(input: unknown): Promise<ActionResult> {
  const parsed = resetSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid template." };
  const access = await requireEmailTemplateAdmin(parsed.data.organisationSlug, "emailTemplateManage");
  if ("error" in access) return { ok: false, error: access.error };
  const id = parsed.data.kind;
  await prisma.$transaction(async (tx) => {
    const existing = await tx.organisationEmailTemplate.findUnique({ where: { organisationId_kind: { organisationId: access.organisation.id, kind: id } }, select: { id: true } });
    if (!existing) return;
    await tx.organisationEmailTemplate.delete({ where: { id: existing.id } });
    await recordAuditEvent({
      action: "EMAIL_TEMPLATE_RESET",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "OrganisationEmailTemplate",
      targetId: existing.id,
      metadata: { kind: id },
      client: tx,
    });
  });
  revalidate(access.organisation.slug, id);
  return { ok: true };
}

/** Throw away a draft an AI assistant saved, without using it (lib/core/emailTemplateDrafts.ts). */
export async function discardEmailTemplateDraft(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const result = await discardEmailTemplateDraftForUser(session?.user?.id ?? null, input);
  const parsed = discardInputSchema.safeParse(input);
  if (result.ok && parsed.success) revalidate(parsed.data.organisationSlug, parsed.data.kind);
  return result;
}

/** Check a draft and render it with sample values for the editor's preview. Saves nothing. */
export async function previewEmailTemplate(input: unknown): Promise<ActionResult<EmailTemplatePreview>> {
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid template." };
  const access = await requireEmailTemplateAdmin(parsed.data.organisationSlug, "emailTemplatePreview");
  if ("error" in access) return { ok: false, error: access.error };
  const preview = await previewOrganisationEmailTemplate({
    organisationId: access.organisation.id,
    id: parsed.data.kind,
    html: parsed.data.html,
    subject: subjectFor(parsed.data.kind, parsed.data.subject),
    accentColor: parsed.data.accentColor ?? null,
  });
  return { ok: true, data: preview };
}

/** Send the draft, with sample values, to the signed-in member's own verified address. */
export async function sendEmailTemplateTest(input: unknown): Promise<ActionResult<{ to: string }> & { issues?: TemplateIssue[] }> {
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid template." };
  const access = await requireEmailTemplateAdmin(parsed.data.organisationSlug, "emailTemplateTest");
  if ("error" in access) return { ok: false, error: access.error };
  // Test messages only ever go to the signed-in member's own verified inbox.
  const user = await prisma.user.findUnique({ where: { id: access.userId }, select: { email: true, emailVerified: true } });
  if (!user?.email || !user.emailVerified) return { ok: false, error: "Verify your own email address before sending a test." };

  const preview = await previewOrganisationEmailTemplate({
    organisationId: access.organisation.id,
    id: parsed.data.kind,
    html: parsed.data.html,
    subject: subjectFor(parsed.data.kind, parsed.data.subject),
    accentColor: parsed.data.accentColor ?? null,
  });
  if (!preview.ok || !preview.email) return { ok: false, error: "Fix the errors before sending a test.", issues: preview.issues };
  // The preview keeps this site's images relative; a sent test needs them absolute.
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "");
  const absolute = (value: string) => (base ? value.replace(/(src|href)="\/(?!\/)/g, `$1="${base}/`) : value);
  try {
    await enqueueEmailTemplateTest(prisma, access.organisation.id, { to: user.email, subject: preview.email.subject, html: absolute(preview.email.html), text: preview.email.text });
    startOutboxWorker();
    await recordAuditEvent({
      action: "EMAIL_TEMPLATE_TEST_SENT",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "Organisation",
      targetId: access.organisation.id,
      metadata: { kind: parsed.data.kind },
    });
    return { ok: true, data: { to: user.email } };
  } catch {
    console.error("[email-templates] test queueing failed");
    return { ok: false, error: "Could not queue the test email. Please try again." };
  }
}
