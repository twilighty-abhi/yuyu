import "server-only";

import { prisma } from "@/lib/db";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "@/lib/email/brand";
import { safeEmailUrl } from "@/lib/email/broadcastDesigns";
import { emailSafePersonName } from "@/lib/email/personName";
import { EMAIL_LAYOUT_KIND, isEmailTemplateId, type EmailTemplateId, type EmailTemplateKindId } from "./catalog";
import type { TemplateValue } from "./engine";
import { composeTemplatedEmail, type ComposedEmail, type LayoutContext } from "./render";

/*
 * Organisation email templates at delivery (docs/EMAIL_TEMPLATES.md). The
 * outbox passes each message's organisation to its sender; the sender asks
 * here for the organisation's version of the email and sends its built-in
 * one when this returns null: no organisation, nothing designed, or a
 * template that no longer passes its checks. Never throws.
 */

export type StoredEmailTemplate = { kind: EmailTemplateId; subject: string | null; html: string; accentColor: string | null };

export type OrganisationEmailDesign = {
  organisation: { name: string; slug: string; logoUrl: string | null };
  templates: Map<EmailTemplateId, StoredEmailTemplate>;
};

function publicBaseUrl(): string | null {
  return process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") || null;
}

function linkBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

/** The organisation and the templates it has saved; null when it has none for this kind or a layout. */
export async function loadOrganisationEmailDesign(organisationId: string, kinds?: EmailTemplateId[]): Promise<OrganisationEmailDesign | null> {
  const organisation = await prisma.organisation.findUnique({
    where: { id: organisationId },
    select: {
      name: true,
      slug: true,
      logoUrl: true,
      emailTemplates: {
        where: kinds ? { kind: { in: kinds } } : undefined,
        select: { kind: true, subject: true, html: true, accentColor: true },
      },
    },
  });
  if (!organisation) return null;
  const templates = new Map<EmailTemplateId, StoredEmailTemplate>();
  for (const row of organisation.emailTemplates) {
    if (isEmailTemplateId(row.kind)) templates.set(row.kind, { ...row, kind: row.kind });
  }
  return { organisation: { name: organisation.name, slug: organisation.slug, logoUrl: organisation.logoUrl }, templates };
}

/**
 * The values the layout and every email share. `imageBaseUrl` is "" for the
 * dashboard preview (site images stay relative) and the public address, or
 * null without one, for sent mail.
 */
export function layoutContextFor(design: OrganisationEmailDesign, imageBaseUrl: string | null = publicBaseUrl()): LayoutContext {
  return {
    organisation: design.organisation.name,
    organisationUrl: `${linkBaseUrl()}/${encodeURIComponent(design.organisation.slug)}`,
    organisationLogoUrl: safeEmailUrl(design.organisation.logoUrl, imageBaseUrl),
    platformName: emailSenderName(),
    platformHeader: emailBrandHeader(),
    platformFooter: emailFooterHtml(),
    accentColor: design.templates.get(EMAIL_LAYOUT_KIND)?.accentColor ?? null,
  };
}

/** "Hello Priya," / "Hello," and the bare name, the way Yuyu's own emails greet. */
export function greetingValues(name?: string | null): { greeting: string; name: string } {
  const safe = emailSafePersonName(name);
  return safe ? { greeting: `Hello ${safe},`, name: safe } : { greeting: "Hello,", name: "" };
}

/**
 * The organisation's version of an email, or null to send Yuyu's own. Only
 * the layout and this kind are read; nothing is read without an organisation.
 */
export async function organisationEmail(
  organisationId: string | null | undefined,
  kind: EmailTemplateKindId,
  values: Record<string, TemplateValue>,
): Promise<ComposedEmail | null> {
  if (!organisationId) return null;
  try {
    const design = await loadOrganisationEmailDesign(organisationId, [EMAIL_LAYOUT_KIND, kind]);
    if (!design || design.templates.size === 0) return null;
    const content = design.templates.get(kind) ?? null;
    const layout = design.templates.get(EMAIL_LAYOUT_KIND) ?? null;
    return composeTemplatedEmail({
      kind,
      content: content ? { html: content.html, subject: content.subject } : null,
      layout: layout ? { html: layout.html } : null,
      context: layoutContextFor(design),
      values,
    });
  } catch (error) {
    // Never the template or the values: they can hold private links.
    console.error("[email-templates] organisation template skipped", { kind, error: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}
