import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { prisma } from "@/lib/db";
import { requireOrgPermission } from "@/lib/permissions";
import { PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";
import { NotionConnectForm } from "@/components/integrations/NotionConnectForm";
import { getNotionApp, notionRedirectUri } from "@/lib/integrations/notion/settings";
import { notionConnectError } from "@/lib/integrations/notion/messages";

export const metadata: Metadata = { title: "Connect Notion", description: "Connect a Notion workspace to copy event registrations into a Notion database." };

export default async function ConnectNotionPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgSlug: string }>;
  searchParams: Promise<{ reconnect?: string | string[]; error?: string | string[] }>;
}) {
  const { orgSlug } = await params;
  // Owners and admins (`integrations.manage`); the layout checks it too.
  const { organisation } = await requireOrgPermission(orgSlug, "integrations.manage");
  const query = await searchParams;
  const reconnectParam = typeof query.reconnect === "string" ? query.reconnect.slice(0, 128) : null;
  // Connect again only for this organisation's own Notion connection; anything else starts a new one.
  const reconnect = reconnectParam
    ? await prisma.integrationConnection.findFirst({ where: { id: reconnectParam, organisationId: organisation.id, provider: "NOTION" }, select: { id: true, accountLabel: true } })
    : null;
  const oauthAvailable = Boolean((await getNotionApp()) && notionRedirectUri());
  const backHref = `/dashboard/${organisation.slug}/settings/integrations`;

  return (
    <div className="flex flex-col gap-8 pb-6">
      <div className="flex flex-col gap-3">
        <Link href={backHref} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-secondary hover:text-ink">
          <ArrowLeft aria-hidden className="size-4" />
          Integrations
        </Link>
        <PageHeader
          title={reconnect ? "Connect Notion again" : "Connect Notion"}
          description="Yuyu creates one database per synced event inside a Notion page you choose, with one page per registration."
        />
      </div>
      <NotionConnectForm
        organisationSlug={organisation.slug}
        oauthAvailable={oauthAvailable}
        reconnect={reconnect ? { id: reconnect.id, label: reconnect.accountLabel } : null}
        initialError={notionConnectError(query.error)}
        backHref={backHref}
      />
      <p className="text-caption text-ink-muted">
        How to create an internal integration and share a page with it is described in the guide.{" "}
        <HelpLink article="developers/integrations" className="px-0">Integrations guide</HelpLink>
      </p>
    </div>
  );
}
