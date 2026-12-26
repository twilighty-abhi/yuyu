import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireOrgPermission } from "@/lib/permissions";
import { Callout, PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";
import { IntegrationSettings } from "@/components/integrations/IntegrationSettings";
import { listSyncableEvents, loadIntegrationSettings } from "@/lib/integrations/queries";
import { integrationConnectPaths } from "@/lib/integrations/adapters";
import { formatDate, formatRelativeTime } from "@/lib/format/datetime";
import { MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION } from "@/lib/integrations/providers";
import { googleConnectNotice } from "@/lib/integrations/google/connectResults";

export const metadata: Metadata = { title: "Integrations", description: "Copy event registrations to Google Sheets or Notion." };

export default async function IntegrationsPage({ params, searchParams }: PageProps<"/dashboard/[orgSlug]/settings/integrations">) {
  const { orgSlug } = await params;
  // The result of a Google Sheets connection attempt: a fixed code with fixed text.
  const notice = googleConnectNotice((await searchParams).google);
  // Owners and admins (`integrations.manage`, never part of a custom role);
  // members and co-organisers are redirected away. The layout checks it too.
  const { organisation } = await requireOrgPermission(orgSlug, "integrations.manage");
  const [settings, events] = await Promise.all([loadIntegrationSettings(organisation.id), listSyncableEvents(organisation.id)]);
  const paths = await integrationConnectPaths(
    organisation.slug,
    settings.connections.map((connection) => ({ id: connection.id, provider: connection.provider })),
  );
  const now = new Date();
  return (
    <div className="flex flex-col gap-8 pb-6">
      <div className="flex flex-col gap-3">
        <Link href={`/dashboard/${organisation.slug}/settings`} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-secondary hover:text-ink">
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <PageHeader
          title="Integrations"
          description="Keep a spreadsheet or a Notion database of an event's registrations up to date. You choose every column that is copied."
        />
      </div>
      {notice ? (
        <Callout tone={notice.tone} title={notice.title} role="status">
          {notice.body}
          {notice.signInAgain ? (
            <>
              {" "}
              <Link href={`/login?callbackUrl=${encodeURIComponent(`/dashboard/${organisation.slug}/settings/integrations`)}`} className="font-semibold underline underline-offset-4">
                Sign in again
              </Link>
            </>
          ) : null}
        </Callout>
      ) : null}
      <IntegrationSettings
        organisationSlug={organisation.slug}
        availableProviders={settings.availableProviders}
        connectPaths={paths.connect}
        maxConnections={MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION}
        events={events.map((event) => ({ id: event.id, title: event.title, dateLabel: formatDate(event.startDateTime, event.timezone) }))}
        connections={settings.connections.map((connection) => ({
          id: connection.id,
          provider: connection.provider,
          accountLabel: connection.accountLabel,
          scopes: connection.scopes,
          status: connection.status,
          lastError: connection.lastError,
          connectedBy: connection.connectedBy,
          connectedLabel: formatDate(connection.createdAt, "UTC"),
          reconnectPath: paths.reconnect[connection.id] ?? null,
          syncs: connection.syncs.map((sync) => ({
            id: sync.id,
            eventId: sync.event.id,
            eventTitle: sync.event.title,
            eventHref: `/dashboard/${organisation.slug}/event/${sync.event.id}`,
            targetLabel: sync.targetLabel,
            targetUrl: sync.targetUrl,
            columns: sync.columns,
            columnHeaders: sync.columnHeaders,
            status: sync.status,
            resyncPending: sync.resyncPending,
            pendingRows: sync.pendingRows,
            lastSyncedLabel: sync.lastSyncedAt ? formatRelativeTime(sync.lastSyncedAt, "UTC", now) : null,
            lastError: sync.lastError,
          })),
        }))}
      />
      <p className="text-caption text-ink-muted">
        What each column holds, how often Yuyu syncs and what disconnecting does are described in the guide.{" "}
        <HelpLink article="developers/integrations" className="px-0">Integrations guide</HelpLink>
      </p>
    </div>
  );
}
