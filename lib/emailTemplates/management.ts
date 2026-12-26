import "server-only";

import { prisma } from "@/lib/db";
import { getInstanceBranding } from "@/lib/instanceBrandingSettings";
import { EMAIL_LAYOUT_KIND, isEmailTemplateId, sampleValues, type EmailTemplateId } from "./catalog";
import { isTemplateColor, type TemplateIssue } from "./engine";
import { composeTemplatedEmail, prepareTemplate, type ComposedEmail } from "./render";
import { checkEmailTemplate, isFullEmailDocument } from "./sanitize";
import { layoutContextFor, loadOrganisationEmailDesign } from "./store";

/*
 * Read model and preview for the email templates settings
 * (app/dashboard/[orgSlug]/settings/email-templates). Callers have already
 * checked that the signed-in member may manage the organisation's templates;
 * every query here is scoped to that organisation.
 */

export type EmailTemplateSummary = {
  id: EmailTemplateId;
  updatedAt: string;
  updatedBy: string | null;
  /** Sent as a whole document, without the layout. */
  fullDocument: boolean;
  /**
   * The saved template no longer passes its checks (for example one saved
   * before a rule was tightened), so Yuyu's own email (or, for the layout,
   * Yuyu's own design) is sent until it is fixed.
   */
  needsAttention: boolean;
};

export async function listOrganisationEmailTemplates(organisationId: string): Promise<EmailTemplateSummary[]> {
  const rows = await prisma.organisationEmailTemplate.findMany({
    where: { organisationId },
    select: { kind: true, html: true, updatedAt: true, updatedBy: { select: { name: true, email: true } } },
    orderBy: { kind: "asc" },
  });
  return rows.flatMap((row) =>
    isEmailTemplateId(row.kind)
      ? [{
        id: row.kind,
        updatedAt: row.updatedAt.toISOString(),
        updatedBy: row.updatedBy?.name?.trim() || row.updatedBy?.email || null,
        fullDocument: row.kind !== EMAIL_LAYOUT_KIND && isFullEmailDocument(row.html),
        // The same decision delivery makes (render.ts), so the list matches what is sent.
        needsAttention: prepareTemplate(row.kind, row.html) === null,
      }]
      : [],
  );
}

export type StoredTemplateForEditor = { html: string; subject: string | null; accentColor: string | null; updatedAt: string };

export async function getOrganisationEmailTemplate(organisationId: string, id: EmailTemplateId): Promise<StoredTemplateForEditor | null> {
  const row = await prisma.organisationEmailTemplate.findUnique({
    where: { organisationId_kind: { organisationId, kind: id } },
    select: { html: true, subject: true, accentColor: true, updatedAt: true },
  });
  return row ? { ...row, updatedAt: row.updatedAt.toISOString() } : null;
}

/** A draft an AI assistant saved (lib/core/emailTemplateDrafts.ts), for the editor to offer for review. */
export type EmailTemplateDraftForEditor = {
  id: string;
  html: string;
  subject: string | null;
  accentColor: string | null;
  savedAt: string;
  /** The API client that saved it, as the owner named it; null once the client is deleted. */
  savedBy: string | null;
};

export async function getOrganisationEmailTemplateDraft(organisationId: string, id: EmailTemplateId): Promise<EmailTemplateDraftForEditor | null> {
  const row = await prisma.organisationEmailTemplateDraft.findUnique({
    where: { organisationId_kind: { organisationId, kind: id } },
    select: { id: true, html: true, subject: true, accentColor: true, updatedAt: true, savedByApiClient: { select: { name: true } } },
  });
  if (!row) return null;
  return { id: row.id, html: row.html, subject: row.subject, accentColor: row.accentColor, savedAt: row.updatedAt.toISOString(), savedBy: row.savedByApiClient?.name ?? null };
}

/** The kinds with a draft waiting for review, and when each was saved. */
export async function listOrganisationEmailTemplateDrafts(organisationId: string): Promise<Array<{ id: EmailTemplateId; savedAt: string }>> {
  const rows = await prisma.organisationEmailTemplateDraft.findMany({
    where: { organisationId },
    select: { kind: true, updatedAt: true },
    orderBy: { kind: "asc" },
  });
  return rows.flatMap((row) => (isEmailTemplateId(row.kind) ? [{ id: row.kind, savedAt: row.updatedAt.toISOString() }] : []));
}

export type EmailTemplatePreview = {
  issues: TemplateIssue[];
  ok: boolean;
  /** The sanitised source, as it would be saved. */
  cleanedHtml: string;
  /** The rendered sample email, when the template passes. */
  email: ComposedEmail | null;
};

/**
 * Check a draft and render it with sample values, inside the organisation's
 * saved layout (or, for the layout itself, around Yuyu's standard
 * registration email), exactly as it would be sent.
 */
export async function previewOrganisationEmailTemplate(input: {
  organisationId: string;
  id: EmailTemplateId;
  html: string;
  subject: string | null;
  accentColor: string | null;
}): Promise<EmailTemplatePreview> {
  const check = checkEmailTemplate(input.id, input.html, input.id === EMAIL_LAYOUT_KIND ? null : input.subject ?? "");
  await getInstanceBranding();
  const design = await loadOrganisationEmailDesign(input.organisationId, [EMAIL_LAYOUT_KIND]);
  if (!design) return { issues: check.issues, ok: check.ok, cleanedHtml: check.html, email: null };
  if (!check.ok) return { issues: check.issues, ok: false, cleanedHtml: check.html, email: null };

  // Absolute image addresses, as in sent mail: the final check drops relative ones.
  const context = layoutContextFor(design);
  const savedLayout = design.templates.get(EMAIL_LAYOUT_KIND) ?? null;
  const email = input.id === EMAIL_LAYOUT_KIND
    ? composeTemplatedEmail({
      kind: "registration-confirmed",
      content: null,
      layout: { html: check.html },
      context: { ...context, accentColor: input.accentColor && isTemplateColor(input.accentColor) ? input.accentColor : null },
      values: sampleValues("registration-confirmed"),
    })
    : composeTemplatedEmail({
      kind: input.id,
      content: { html: check.html, subject: input.subject },
      layout: savedLayout ? { html: savedLayout.html } : null,
      context,
      values: sampleValues(input.id),
    });
  if (!email) {
    return { issues: [...check.issues, { severity: "error", message: "The template could not be rendered with sample values. Check that every link it needs is included." }], ok: false, cleanedHtml: check.html, email: null };
  }
  return { issues: check.issues, ok: true, cleanedHtml: check.html, email };
}
