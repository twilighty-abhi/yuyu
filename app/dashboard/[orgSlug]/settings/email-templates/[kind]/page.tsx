import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireOrgPermission } from "@/lib/permissions";
import { PageHeader } from "@/components/ui/display";
import { EmailTemplateEditor } from "@/components/email-templates/EmailTemplateEditor";
import { EMAIL_LAYOUT, EMAIL_LAYOUT_KIND, emailTemplateKind, isEmailTemplateId } from "@/lib/emailTemplates/catalog";
import { DEFAULT_TEMPLATE_ACCENT } from "@/lib/emailTemplates/engine";
import { getOrganisationEmailTemplate, getOrganisationEmailTemplateDraft } from "@/lib/emailTemplates/management";
import { standardContentPreset, standardLayoutPreset } from "@/lib/emailTemplates/presets";
import { formatRelativeTime } from "@/lib/format/datetime";

export const metadata: Metadata = { title: "Edit email template", description: "Design one of your organisation's emails." };

export default async function EmailTemplateEditorPage({ params }: { params: Promise<{ orgSlug: string; kind: string }> }) {
  const { orgSlug, kind } = await params;
  // Owners and admins only; members and co-organisers are redirected away.
  const { organisation } = await requireOrgPermission(orgSlug, "emailTemplates.manage");
  if (!isEmailTemplateId(kind)) notFound();

  const [stored, layout, assistantDraft] = await Promise.all([
    getOrganisationEmailTemplate(organisation.id, kind),
    kind === EMAIL_LAYOUT_KIND ? Promise.resolve(null) : getOrganisationEmailTemplate(organisation.id, EMAIL_LAYOUT_KIND),
    // A draft an AI assistant saved (docs/EMAIL_TEMPLATES.md): offered for review, never used until saved here.
    getOrganisationEmailTemplateDraft(organisation.id, kind),
  ]);
  const isLayout = kind === EMAIL_LAYOUT_KIND;
  const definition = isLayout ? null : emailTemplateKind(kind);
  const standard = isLayout ? standardLayoutPreset() : standardContentPreset(kind);

  return (
    <div className="flex flex-col gap-6 pb-6">
      <div className="flex flex-col gap-3">
        <Link href={`/dashboard/${organisation.slug}/settings/email-templates`} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-secondary hover:text-ink">
          <ArrowLeft aria-hidden className="size-4" />
          Email templates
        </Link>
        <PageHeader
          title={isLayout ? EMAIL_LAYOUT.label : definition!.label}
          description={isLayout ? EMAIL_LAYOUT.description : definition!.description}
        />
      </div>
      <EmailTemplateEditor
        organisationSlug={organisation.slug}
        kind={kind}
        initial={{
          html: stored?.html ?? standard.html,
          subject: isLayout ? null : (stored?.subject ?? definition!.defaultSubject),
          accentColor: stored?.accentColor ?? DEFAULT_TEMPLATE_ACCENT,
        }}
        customised={Boolean(stored)}
        layoutCustomised={isLayout ? Boolean(stored) : Boolean(layout)}
        layoutHref={`/dashboard/${organisation.slug}/settings/email-templates/${EMAIL_LAYOUT_KIND}`}
        assistantDraft={assistantDraft ? { ...assistantDraft, savedLabel: formatRelativeTime(new Date(assistantDraft.savedAt), "UTC", new Date()) } : null}
      />
    </div>
  );
}
