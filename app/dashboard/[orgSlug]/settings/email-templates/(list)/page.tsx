import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, ChevronRight, LayoutTemplate } from "lucide-react";
import { requireOrgPermission } from "@/lib/permissions";
import { Chip, PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";
import { EMAIL_LAYOUT, EMAIL_LAYOUT_KIND, EMAIL_TEMPLATE_GROUPS, EMAIL_TEMPLATE_KINDS } from "@/lib/emailTemplates/catalog";
import { listOrganisationEmailTemplateDrafts, listOrganisationEmailTemplates } from "@/lib/emailTemplates/management";
import { formatRelativeTime } from "@/lib/format/datetime";

export const metadata: Metadata = { title: "Email templates", description: "Design the emails Yuyu sends for your organisation." };

export default async function EmailTemplatesPage({ params }: { params: Promise<{ orgSlug: string }> }) {
  const { orgSlug } = await params;
  // Owners and admins only; members and co-organisers are redirected away.
  const { organisation } = await requireOrgPermission(orgSlug, "emailTemplates.manage");
  const [savedRows, draftRows] = await Promise.all([listOrganisationEmailTemplates(organisation.id), listOrganisationEmailTemplateDrafts(organisation.id)]);
  const saved = new Map(savedRows.map((row) => [row.id, row]));
  // Drafts AI assistants saved through MCP, waiting for review in the editor.
  const drafts = new Set<string>(draftRows.map((row) => row.id));
  const now = new Date();
  const base = `/dashboard/${organisation.slug}/settings/email-templates`;
  const layout = saved.get(EMAIL_LAYOUT_KIND);

  const status = (id: string) => {
    const row = saved.get(id as never);
    const draft = drafts.has(id) ? <Chip tone="accent" size="sm">Draft to review</Chip> : null;
    if (!row) return <><Chip tone="neutral" size="sm">Yuyu&apos;s design</Chip>{draft}</>;
    return (
      <>
        {row.needsAttention ? (
          <Chip tone="warning" size="sm">Needs attention</Chip>
        ) : (
          <Chip tone="success" size="sm">
            {row.fullDocument ? "Custom HTML" : "Customised"}
          </Chip>
        )}
        {draft}
      </>
    );
  };
  // A saved template that no longer passes its checks is not used until it is fixed.
  const attention = (id: string) => {
    const row = saved.get(id as never);
    if (!row?.needsAttention) return null;
    return (
      <span className="mt-0.5 block text-caption text-warning-fg">
        {id === EMAIL_LAYOUT_KIND
          ? "Not in use: it no longer passes the checks, so emails go out in Yuyu's design. Open it to see what to fix."
          : "Not in use: it no longer passes the checks, so Yuyu sends its own email. Open it to see what to fix."}
      </span>
    );
  };
  const updated = (id: string) => {
    const row = saved.get(id as never);
    return row ? `Saved ${formatRelativeTime(new Date(row.updatedAt), "UTC", now)}${row.updatedBy ? ` by ${row.updatedBy}` : ""}` : null;
  };

  return (
    <div className="flex flex-col gap-8 pb-6">
      <div className="flex flex-col gap-3">
        <Link href={`/dashboard/${organisation.slug}/settings`} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-secondary hover:text-ink">
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <PageHeader
          title="Email templates"
          description="Change how the emails Yuyu sends for your organisation look and read. Start from a preset, edit the HTML or upload your own design, and preview it before saving. Anything you don't change keeps Yuyu's design."
        />
      </div>

      <Link
        href={`${base}/${EMAIL_LAYOUT_KIND}`}
        className="group flex flex-col gap-3 rounded-2xl border border-line bg-canvas p-5 transition-colors hover:border-ink-muted focus-visible:outline-2 focus-visible:outline-offset-2 sm:flex-row sm:items-center sm:p-6"
      >
        <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-subtle text-ink" aria-hidden>
          <LayoutTemplate className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-h4 text-ink">{EMAIL_LAYOUT.label}</span>
            {status(EMAIL_LAYOUT_KIND)}
          </span>
          <span className="mt-0.5 block text-body-ui text-ink-muted">
            The header, brand colour and footer around every email below. Start here: one layout restyles them all.
          </span>
          {layout ? <span className="mt-1 block text-caption text-ink-muted">{updated(EMAIL_LAYOUT_KIND)}</span> : null}
          {attention(EMAIL_LAYOUT_KIND)}
        </span>
        <ChevronRight aria-hidden className="hidden size-5 text-ink-muted group-hover:text-ink sm:block" />
      </Link>

      {EMAIL_TEMPLATE_GROUPS.map((group) => {
        const kinds = EMAIL_TEMPLATE_KINDS.filter((kind) => kind.group === group);
        return (
          <section key={group} aria-labelledby={`group-${group}`} className="flex flex-col gap-3">
            <h2 id={`group-${group}`} className="text-h4 text-ink">{group}</h2>
            <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-canvas">
              {kinds.map((kind) => (
                <li key={kind.id}>
                  <Link
                    href={`${base}/${kind.id}`}
                    className="group flex items-center gap-4 px-5 py-4 transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:-outline-offset-2"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-body-ui font-semibold text-ink">{kind.label}</span>
                        {status(kind.id)}
                      </span>
                      <span className="mt-0.5 block text-caption text-ink-muted">{kind.description}</span>
                      {saved.has(kind.id) ? <span className="mt-0.5 block text-caption text-ink-muted">{updated(kind.id)}</span> : null}
                      {attention(kind.id)}
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted group-hover:text-ink" />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      <p className="text-caption text-ink-muted">
        Account emails (password resets, address checks and sign-in warnings) and co-organiser invitations belong to this Yuyu site, not your organisation, and are not listed here.{" "}
        <HelpLink article="organisations/email-templates" className="px-0">Email templates guide</HelpLink>
      </p>
    </div>
  );
}
