import { requireSuperAdminMfa } from "@/lib/permissions";
import Link from "next/link";
import { OutboxStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { EMAIL_SERIES, loadDailyEmail, loadTopOrganisationsByBroadcasts } from "@/lib/superAdminData";
import { fillDailySeries, formatShare, outboxByKind, sumPoints, windowStart } from "@/lib/superAdminInsights";
import { SparklineCard } from "@/components/super-admin/Sparkline";
import { AdminPanel, MetricRows, NameCell } from "@/components/super-admin/AdminPanel";
import { EmailAlertThresholdsForm, EmailSuppressionLookup } from "@/components/super-admin/EmailBounceControls";
import { BounceMailboxForm } from "@/components/super-admin/BounceMailboxForm";
import { getBounceMailboxStatus } from "@/lib/email/bounceMailboxSettings";
import { EmailProviderWebhooks } from "@/components/super-admin/EmailProviderWebhooks";
import { providerWebhookStatuses } from "@/lib/email/providerWebhookSettings";
import { loadBounceInsights } from "@/lib/email/bounceInsights";
import { DEFAULT_BOUNCE_ALERT_BASIS_POINTS, DEFAULT_COMPLAINT_ALERT_BASIS_POINTS, EMAIL_RATE_ALERT_MIN_SENT, formatBasisPoints, formatRate, overThreshold } from "@/lib/email/deliveryRates";
import { HARD_BOUNCE_LAST_ERROR_PREFIX } from "@/lib/email/bounceClassification";
import { Chip, EmptyState, PageHeader, StatTile } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";

const WINDOW_DAYS = 14;
const BROADCAST_WINDOW_DAYS = 30;
const STUCK_AFTER_MS = 15 * 60_000;

const seriesLabels: Record<(typeof EMAIL_SERIES)[number], string> = {
  queued: "Queued",
  sent: "Delivered",
  failed: "Failed",
};

const attendanceLabels: Record<string, string> = { ANY: "Everyone", CHECKED_IN: "Checked in", NOT_CHECKED_IN: "Not checked in" };

/** The bounce mailbox poll's error categories (lib/email/bounceMailbox.ts), never the server's text. */
const pollErrorLabels: Record<string, string> = {
  auth: "the username or password was rejected",
  tls: "the TLS connection failed",
  connection: "the server could not be reached",
  mailbox: "the folder does not exist",
  password_unreadable: "the saved password cannot be decrypted on this server",
  other: "the server did not answer as expected",
};

export default async function SuperAdminEmailPage() {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const now = new Date();
  const since = windowStart(WINDOW_DAYS, now);
  const [kindGroups, dailyRows, stuckPending, stuckProcessing, broadcasts, broadcastsCount, topBroadcasters, bounces, hardBouncedMessages, bounceMailbox, providerWebhooks] = await Promise.all([
    prisma.outboxMessage.groupBy({ by: ["kind", "status"], _count: { _all: true } }),
    loadDailyEmail(since),
    prisma.outboxMessage.count({ where: { status: OutboxStatus.PENDING, availableAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } } }),
    prisma.outboxMessage.count({ where: { status: OutboxStatus.PROCESSING, lockedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } } }),
    prisma.eventBroadcast.findMany({
      orderBy: { createdAt: "desc" },
      take: 25,
      // Subject and audience only: the body, recipients, and sender are not loaded.
      select: {
        id: true,
        subject: true,
        design: true,
        statuses: true,
        attendance: true,
        recipientCount: true,
        createdAt: true,
        event: { select: { title: true, organisation: { select: { id: true, name: true } } } },
      },
    }),
    prisma.eventBroadcast.count({ where: { createdAt: { gte: windowStart(BROADCAST_WINDOW_DAYS, now) } } }),
    loadTopOrganisationsByBroadcasts(windowStart(BROADCAST_WINDOW_DAYS, now)).catch(() => []),
    // Counts only (docs/EMAIL_BOUNCES.md): no address, key or bounce message is loaded.
    loadBounceInsights(now),
    prisma.outboxMessage.count({ where: { status: OutboxStatus.FAILED, lastError: { startsWith: `${HARD_BOUNCE_LAST_ERROR_PREFIX} (` } } }),
    // Secret-free: whether a password is saved, never the password.
    getBounceMailboxStatus(),
    // Whether each provider webhook is on; secrets are never loaded into the page.
    providerWebhookStatuses(),
  ]);
  const poll = bounceMailbox.poll;
  const pollFailing = Boolean(poll?.lastErrorAt && (!poll.lastSuccessAt || poll.lastErrorAt > poll.lastSuccessAt));
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || null;
  const { thresholds } = bounces;
  const rateCell = (counted: number, sent: number, threshold: number) => {
    const text = formatRate(counted, sent);
    return sent >= EMAIL_RATE_ALERT_MIN_SENT && overThreshold(counted, sent, threshold) ? <Chip size="sm" tone="danger">{text}</Chip> : text;
  };

  const kinds = outboxByKind(kindGroups.map((group) => ({ kind: group.kind, status: group.status, count: group._count._all })));
  const daily = fillDailySeries(dailyRows, EMAIL_SERIES, WINDOW_DAYS, now);
  const totals = kinds.reduce((sum, row) => ({ pending: sum.pending + row.pending, failed: sum.failed + row.failed, sent: sum.sent + row.sent, total: sum.total + row.total }), { pending: 0, failed: 0, sent: 0, total: 0 });

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Email"
        description="Transactional email and broadcast volume from the outbox queue. Recipients and message contents are never shown."
        actions={<Link href="/super-admin/operations" className="text-sm font-semibold text-ink underline underline-offset-4 hover:text-ink-secondary">Delivery controls in Operations</Link>}
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile className="rounded-2xl" label="Queued now" value={totals.pending.toLocaleString()} />
        <StatTile className="rounded-2xl" label="Waiting over 15 min" value={(stuckPending + stuckProcessing).toLocaleString()} tone={stuckPending + stuckProcessing > 0 ? "attention" : "default"} hint={stuckProcessing > 0 ? `${stuckProcessing} locked by a worker` : undefined} />
        <StatTile className="rounded-2xl" label="Failed" value={totals.failed.toLocaleString()} tone={totals.failed > 0 ? "attention" : "default"} hint={hardBouncedMessages > 0 ? `${formatShare(totals.failed, totals.total)} of all messages; ${hardBouncedMessages.toLocaleString()} hard bounced` : `${formatShare(totals.failed, totals.total)} of all messages`} />
        <StatTile className="rounded-2xl" label="Delivered (retained)" value={totals.sent.toLocaleString()} hint="Link-bearing messages are deleted after delivery" />
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        {EMAIL_SERIES.map((name) => (
          <SparklineCard key={name} title={seriesLabels[name]} subtitle={`Last ${WINDOW_DAYS} days`} total={sumPoints(daily[name])} points={daily[name]} />
        ))}
      </div>

      <AdminPanel
        title="Bounces and complaints"
        description={`Counted per UTC day. The bounce rate is hard bounces per email sent; the complaint rate is spam complaints per email sent. Rates above the thresholds (${formatBasisPoints(thresholds.bounceBasisPoints)} and ${formatBasisPoints(thresholds.complaintBasisPoints)}) are marked once at least ${EMAIL_RATE_ALERT_MIN_SENT} emails went out.`}
      >
        <div className="flex flex-col gap-6">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatTile className="rounded-2xl" label="Sent today" value={bounces.today.sent.toLocaleString()} hint={`${bounces.lastWeek.sent.toLocaleString()} in 7 days`} />
            <StatTile className="rounded-2xl" label="Bounce rate today" value={formatRate(bounces.today.hardBounces, bounces.today.sent)} tone={bounces.today.sent >= EMAIL_RATE_ALERT_MIN_SENT && overThreshold(bounces.today.hardBounces, bounces.today.sent, thresholds.bounceBasisPoints) ? "attention" : "default"} hint={`${bounces.today.hardBounces.toLocaleString()} hard, ${bounces.today.softBounces.toLocaleString()} soft`} />
            <StatTile className="rounded-2xl" label="Complaint rate today" value={formatRate(bounces.today.complaints, bounces.today.sent)} tone={bounces.today.sent >= EMAIL_RATE_ALERT_MIN_SENT && overThreshold(bounces.today.complaints, bounces.today.sent, thresholds.complaintBasisPoints) ? "attention" : "default"} hint={`${bounces.today.complaints.toLocaleString()} complaint${bounces.today.complaints === 1 ? "" : "s"}`} />
            <StatTile className="rounded-2xl" label="Bounce rate, 7 days" value={formatRate(bounces.lastWeek.hardBounces, bounces.lastWeek.sent)} hint={`Complaints ${formatRate(bounces.lastWeek.complaints, bounces.lastWeek.sent)}`} />
          </div>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
            {bounces.organisations.length === 0 ? (
              <EmptyState mood="sleepy">No organisation email in the last 7 days.</EmptyState>
            ) : (
              <Table label="Bounce and complaint rates by organisation, last 7 days">
                <THead>
                  <tr>
                    <TH>Organisation</TH>
                    <TH className="text-right">Sent</TH>
                    <TH className="text-right">Bounce rate</TH>
                    <TH className="text-right">Complaint rate</TH>
                  </tr>
                </THead>
                <TBody>
                  {bounces.organisations.map((org) => (
                    <TR key={org.id}>
                      <TD><NameCell href={`/super-admin/orgs/${org.id}`} name={org.name} sub={`/${org.slug}`} /></TD>
                      <TD className="text-right tabular-nums">{org.sent.toLocaleString()}</TD>
                      <TD className="text-right tabular-nums">{rateCell(org.hardBounces, org.sent, thresholds.bounceBasisPoints)}</TD>
                      <TD className="text-right tabular-nums">{rateCell(org.complaints, org.sent, thresholds.complaintBasisPoints)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
            <MetricRows
              rows={[
                { label: "Hard bounces (no more non-essential email)", value: bounces.suppressions.HARD_BOUNCE.toLocaleString() },
                { label: "Soft bounces (suppressed for 7 days)", value: bounces.suppressions.SOFT_BOUNCE.toLocaleString() },
                { label: "Complaints (per organisation)", value: bounces.suppressions.COMPLAINT.toLocaleString() },
                { label: "Suppressed by a super-admin", value: bounces.suppressions.MANUAL.toLocaleString() },
              ]}
            />
          </div>
        </div>
      </AdminPanel>

      <div className="grid gap-6 lg:grid-cols-2">
        <AdminPanel title="Look up an address" description="Type an address to see whether Yuyu has stopped sending it non-essential email, and why. Addresses are never listed; bounce messages are not stored.">
          <EmailSuppressionLookup />
        </AdminPanel>
        <AdminPanel title="Operational alert" description="Sent through the alerts webhook in Settings.">
          <EmailAlertThresholdsForm
            initial={{
              bounceBasisPoints: thresholds.bounceBasisPoints,
              complaintBasisPoints: thresholds.complaintBasisPoints,
              bounceIsDefault: thresholds.source.bounce === "default",
              complaintIsDefault: thresholds.source.complaint === "default",
              defaults: { bounce: DEFAULT_BOUNCE_ALERT_BASIS_POINTS, complaint: DEFAULT_COMPLAINT_ALERT_BASIS_POINTS },
              minimumSent: EMAIL_RATE_ALERT_MIN_SENT,
            }}
          />
        </AdminPanel>
      </div>

      <AdminPanel
        title="Bounce mailbox"
        description="Optional. Most mail servers report a bounce or a spam complaint by email rather than while sending. With a bounce mailbox, every email goes out with its own return address, and Yuyu reads the reports there and records them like the bounces above. Reports are never stored or shown."
      >
        <div className="flex flex-col gap-6">
          {bounceMailbox.enabled ? (
            <MetricRows
              rows={[
                { label: "Last read", value: poll?.lastPolledAt ? poll.lastPolledAt.toLocaleString() : "Not yet" },
                { label: "Status", value: pollFailing ? <Chip size="sm" tone="danger" wrap>{`Failing: ${pollErrorLabels[poll?.lastError ?? "other"] ?? pollErrorLabels.other}`}</Chip> : poll?.lastSuccessAt ? <Chip size="sm" tone="success">Working</Chip> : "Waiting for the first read" },
                { label: "Last read found", value: poll && !pollFailing ? `${poll.lastRead.toLocaleString()} new message${poll.lastRead === 1 ? "" : "s"}, ${poll.lastRecorded.toLocaleString()} recorded` : "–" },
              ]}
            />
          ) : null}
          <BounceMailboxForm
            initial={{
              enabled: bounceMailbox.enabled,
              address: bounceMailbox.address ?? "",
              host: bounceMailbox.host ?? "",
              port: bounceMailbox.port ? String(bounceMailbox.port) : "",
              secure: bounceMailbox.secure,
              user: bounceMailbox.user ?? "",
              folder: bounceMailbox.folder ?? "",
              deleteReports: bounceMailbox.deleteReports,
              hasPassword: bounceMailbox.hasPassword,
              passwordUnreadable: bounceMailbox.passwordUnreadable,
              keysConfigured: bounceMailbox.keysConfigured,
            }}
          />
        </div>
      </AdminPanel>

      <AdminPanel
        title="Provider webhooks"
        description="If this instance sends through Amazon SES, Postmark, SendGrid, Mailgun or Brevo, the provider can report bounces and spam complaints here as they happen. Each is optional and checked with the provider's own signature or password; outgoing email names its organisation and broadcast in a signed header so a late report is counted against the right one."
      >
        <EmailProviderWebhooks
          baseUrl={baseUrl}
          rows={providerWebhooks.map((row) => ({ provider: row.provider, path: row.path, enabled: row.enabled, publicValue: row.publicValue, secretUnreadable: row.secretUnreadable }))}
        />
      </AdminPanel>

      <AdminPanel title="By message type" description="Every message still in the outbox, grouped by kind. Messages that carry a ticket, reset, or invite link are deleted once delivered, so delivered counts are a lower bound.">
        {kinds.length === 0 ? (
          <EmptyState mood="sleepy">No messages in the outbox.</EmptyState>
        ) : (
          <Table label="Outbox messages by kind">
            <THead>
              <tr>
                <TH>Kind</TH>
                <TH className="text-right">Queued</TH>
                <TH className="text-right">Sending</TH>
                <TH className="text-right">Delivered</TH>
                <TH className="text-right">Failed</TH>
                <TH className="text-right">Failure rate</TH>
              </tr>
            </THead>
            <TBody>
              {kinds.map((row) => (
                <TR key={row.kind}>
                  <TD className="font-mono text-sm">{row.kind}</TD>
                  <TD className="text-right tabular-nums">{row.pending.toLocaleString()}</TD>
                  <TD className="text-right tabular-nums">{row.processing.toLocaleString()}</TD>
                  <TD className="text-right tabular-nums">{row.sent.toLocaleString()}</TD>
                  <TD className="text-right tabular-nums">{row.failed > 0 ? <Chip size="sm" tone="danger">{row.failed.toLocaleString()}</Chip> : "0"}</TD>
                  <TD className="text-right tabular-nums text-ink-secondary">{formatShare(row.failed, row.total)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </AdminPanel>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <AdminPanel title="Top broadcasters" description={`${broadcastsCount.toLocaleString()} broadcast${broadcastsCount === 1 ? "" : "s"} in the last ${BROADCAST_WINDOW_DAYS} days.`}>
          {topBroadcasters.length === 0 ? (
            <EmptyState mood="sleepy">No broadcasts in this period.</EmptyState>
          ) : (
            <Table label="Organisations by broadcasts sent">
              <THead>
                <tr>
                  <TH>Organisation</TH>
                  <TH className="text-right">Broadcasts</TH>
                  <TH className="text-right">Recipients</TH>
                </tr>
              </THead>
              <TBody>
                {topBroadcasters.map((org) => (
                  <TR key={org.id}>
                    <TD><NameCell href={`/super-admin/orgs/${org.id}`} name={org.name} sub={`/${org.slug}`} /></TD>
                    <TD className="text-right tabular-nums">{Number(org.broadcasts).toLocaleString()}</TD>
                    <TD className="text-right tabular-nums">{Number(org.recipients).toLocaleString()}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </AdminPanel>

        <AdminPanel title="Recent broadcasts" description="Subject and audience only.">
          {broadcasts.length === 0 ? (
            <EmptyState mood="sleepy">No broadcasts sent yet.</EmptyState>
          ) : (
            <Table label="Recent broadcasts">
              <THead>
                <tr>
                  <TH>Subject</TH>
                  <TH>Audience</TH>
                  <TH className="text-right">Recipients</TH>
                  <TH>Sent</TH>
                </tr>
              </THead>
              <TBody>
                {broadcasts.map((broadcast) => (
                  <TR key={broadcast.id}>
                    <TD className="align-top">
                      <NameCell name={broadcast.subject} sub={<Link href={`/super-admin/orgs/${broadcast.event.organisation.id}`} className="underline-offset-4 hover:underline">{`${broadcast.event.organisation.name} · ${broadcast.event.title}`}</Link>} />
                    </TD>
                    <TD className="align-top text-sm text-ink-secondary">{`${broadcast.statuses.map((status) => status.toLowerCase().replace("_", " ")).join(", ")} · ${attendanceLabels[broadcast.attendance] ?? broadcast.attendance}`}</TD>
                    <TD className="align-top text-right tabular-nums">{broadcast.recipientCount.toLocaleString()}</TD>
                    <TD className="align-top whitespace-nowrap text-ink-secondary">{broadcast.createdAt.toLocaleString()}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </AdminPanel>
      </div>
    </div>
  );
}
