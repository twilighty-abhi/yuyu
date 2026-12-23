import Link from "next/link";
import type { ReactNode } from "react";
import { OrgLogo } from "@/components/ui/display";

/**
 * Compact header for an organisation's sub-pages (Members, Settings):
 * logo, "Org / Page" breadcrumb, title, one-line description and actions.
 */
export function OrgPageHeader({
  organisation,
  title,
  description,
  actions,
}: {
  organisation: { name: string; slug: string; logoUrl: string | null };
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-center">
      <OrgLogo name={organisation.name} src={organisation.logoUrl} size="lg" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="flex min-w-0 text-sm text-ink-muted">
          <Link href={`/dashboard/${organisation.slug}`} title={organisation.name} className="min-w-0 truncate underline-offset-4 hover:text-ink hover:underline">
            {organisation.name}
          </Link>
          <span aria-hidden className="shrink-0 whitespace-pre"> / </span>
          <span className="shrink-0">{title}</span>
        </p>
        <h1 className="text-h1 text-ink">{title}</h1>
        {description ? <p className="text-body-ui text-ink-secondary wrap-anywhere">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2.5">{actions}</div> : null}
    </header>
  );
}
