import type { Metadata } from "next";
import Link from "next/link";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { ACTIVE_DAYS, RECENT_DAYS, loadFeatureAdoption, type FeatureRow } from "@/lib/featureAdoption";
import { formatShare } from "@/lib/superAdminInsights";
import { AdminPanel } from "@/components/super-admin/AdminPanel";
import { PageHeader, StatTile } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";

export const metadata: Metadata = { title: "Adoption", robots: { index: false, follow: false } };

const GROUPS: Array<FeatureRow["group"]> = ["Registration", "Organising", "On the day", "After the event", "Organisation"];

/**
 * Which features organisations use, from counts over existing tables
 * (lib/featureAdoption.ts). Read-only; nothing is collected for it.
 */
export default async function SuperAdminAdoptionPage() {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const data = await loadFeatureAdoption();
  const base = data.organisationsWithEvents;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Adoption" description="Which features organisations use, counted from their events. Drafts and cancelled events are left out; nothing is tracked for this page." />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile className="rounded-2xl" label="Organisations with events" value={base.toLocaleString("en-GB")} hint={`${data.activeOrganisations.toLocaleString("en-GB")} ran one in the last ${ACTIVE_DAYS} days`} />
        <StatTile className="rounded-2xl" label={`Events, last ${RECENT_DAYS} days`} value={data.recentEvents.toLocaleString("en-GB")} hint="Started in that time" />
        <StatTile className="rounded-2xl" label="Active organisers" value={data.activeOrganisers.week.toLocaleString("en-GB")} hint={`Changed something this week · ${data.activeOrganisers.month.toLocaleString("en-GB")} in 4 weeks`} />
        <StatTile className="rounded-2xl" label="App users" value={data.appUsers.toLocaleString("en-GB")} hint={`Used the Yuyu app in the last ${ACTIVE_DAYS} days`} />
        <StatTile className="rounded-2xl" label="Accounts deleted" value={data.accountLifecycle.deletedRecently.toLocaleString("en-GB")} hint={`Last ${RECENT_DAYS} days · ${data.accountLifecycle.pendingDeletions.toLocaleString("en-GB")} waiting`} href="/super-admin/deletions" />
        <StatTile className="rounded-2xl" label="Email addresses changed" value={data.accountLifecycle.emailChangesRecently.toLocaleString("en-GB")} hint={`By their owners, last ${RECENT_DAYS} days`} />
        <StatTile className="rounded-2xl" label="Guests' data links sent" value={data.guestDataRequests.linksSent.toLocaleString("en-GB")} hint={`From Your registrations, last ${RECENT_DAYS} days · ${data.guestDataRequests.removals.toLocaleString("en-GB")} removals of details`} />
        <StatTile className="rounded-2xl" label="Personal calendar feeds" value={data.calendarFeeds.links.toLocaleString("en-GB")} hint={`${data.calendarFeeds.used.toLocaleString("en-GB")} read by a calendar app in the last ${ACTIVE_DAYS} days`} />
        <StatTile className="rounded-2xl" label="Push notification devices" value={data.pushDevices.total.toLocaleString("en-GB")} hint={`${data.pushDevices.tickets.toLocaleString("en-GB")} turned on from a ticket page, ${data.pushDevices.apps.toLocaleString("en-GB")} in the Yuyu apps`} />
      </div>

      <p className="text-body-ui text-ink-muted">
        Page visit counting is <strong className="font-semibold text-ink">{data.pageAnalyticsEnabled ? "on" : "off"}</strong> on this instance
        {data.pageAnalyticsEnabled ? "" : ", so no new visits are counted"}. Change it under{" "}
        <Link href="/super-admin/settings" className="font-semibold text-ink underline underline-offset-2 hover:no-underline">
          Settings → Count page visits and registration form use
        </Link>
        .
      </p>

      <p className="text-body-ui text-ink-muted">
        The bounce mailbox is <strong className="font-semibold text-ink">{data.bounceMailbox.enabled ? "on" : "off"}</strong>
        {data.bounceMailbox.enabled || data.bounceMailbox.recorded > 0 ? `; it recorded ${data.bounceMailbox.recorded.toLocaleString("en-GB")} new suppression${data.bounceMailbox.recorded === 1 ? "" : "s"} in the last ${RECENT_DAYS} days` : ""}. Set it up under{" "}
        <Link href="/super-admin/email" className="font-semibold text-ink underline underline-offset-2 hover:no-underline">
          Email → Bounce mailbox
        </Link>
        .
      </p>

      <AdminPanel title="Features" description={`Organisations that have ever used each feature, as a share of the ${base.toLocaleString("en-GB")} with events, and how often it was used lately: events in the last ${RECENT_DAYS} days, or new ones for organisation-wide features.`}>
        <Table label="Feature adoption">
          <THead>
            <tr>
              <TH>Feature</TH>
              <TH className="text-right">Organisations</TH>
              <TH className="text-right">Share</TH>
              <TH className="text-right">Last {RECENT_DAYS} days</TH>
            </tr>
          </THead>
          {GROUPS.map((group) => (
            <TBody key={group}>
              <TR>
                <TH scope="colgroup" colSpan={4} className="bg-subtle text-overline text-ink-muted">
                  {group === "Organisation" ? "Organisation-wide" : group}
                </TH>
              </TR>
              {data.features
                .filter((feature) => feature.group === group)
                .map((feature) => (
                  <TR key={feature.key}>
                    <TD className="font-semibold">{feature.label}</TD>
                    <TD className="text-right tabular-nums">{feature.organisations.toLocaleString("en-GB")}</TD>
                    <TD className="text-right tabular-nums">{formatShare(feature.organisations, base)}</TD>
                    <TD className="text-right tabular-nums">
                      {feature.recent == null ? "—" : group === "Organisation" ? `${feature.recent.toLocaleString("en-GB")} ${feature.recentLabel ?? "new"}` : `${feature.recent.toLocaleString("en-GB")} · ${formatShare(feature.recent, data.recentEvents)}`}
                    </TD>
                  </TR>
                ))}
            </TBody>
          ))}
        </Table>
      </AdminPanel>
    </div>
  );
}
