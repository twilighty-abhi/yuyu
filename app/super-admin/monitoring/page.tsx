import { requireSuperAdminMfa } from "@/lib/permissions";
import { CheckCircle2, XCircle } from "lucide-react";
import { prisma } from "@/lib/db";
import { getApiMonitorSnapshot } from "@/lib/apiMonitor";
import { Histogram } from "@/components/super-admin/Histogram";
import { AdminPanel } from "@/components/super-admin/AdminPanel";
import { Callout, Chip, EmptyState, PageHeader } from "@/components/ui/display";
import { getSuperAdminAuthenticatorState, SUPER_ADMIN_AUTHENTICATOR_WARNINGS } from "@/lib/superAdminPosture";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { insecureTestModeEnabled, plaintextLocalServicesEnabled } from "@/scripts/transport-relaxations.mjs";
import { buildCommit } from "@/lib/buildInfo";

function OkChip(props: { ok: boolean; labelOk?: string; labelBad?: string }) {
  return (
    <Chip tone={props.ok ? "success" : "danger"} icon={props.ok ? <CheckCircle2 /> : <XCircle />}>
      {props.ok ? props.labelOk ?? "OK" : props.labelBad ?? "Error"}
    </Chip>
  );
}

export default async function SuperAdminMonitoringPage() {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const snapshot = getApiMonitorSnapshot();

  let dbOk = true;
  let dbName: string | null = null;
  try {
    const rows = await prisma.$queryRaw<Array<{ db: string }>>`
      select current_database() as db
    `;
    dbName = rows?.[0]?.db ?? null;
  } catch {
    dbOk = false;
  }

  // Another account matching SUPER_ADMIN_EMAIL without an authenticator could enrol one with a sign-in alone.
  const authenticatorWarning = SUPER_ADMIN_AUTHENTICATOR_WARNINGS[await getSuperAdminAuthenticatorState().catch(() => "enrolled" as const)];
  const configuredSuperAdmin = !!process.env.SUPER_ADMIN_EMAIL;
  const configuredAuthSecret = !!process.env.AUTH_SECRET;
  const configuredDbUrl = !!process.env.DATABASE_URL;
  const insecureTestMode = insecureTestModeEnabled();
  const plaintextLocalServices = plaintextLocalServicesEnabled();
  const build = buildCommit();

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Monitoring" description="Database health and configuration checks, plus API request stats from the server process that rendered this page." />

      {authenticatorWarning ? (
        <Callout tone="warning" role="alert" title="Super-admin account without an authenticator">
          {authenticatorWarning}
        </Callout>
      ) : null}

      <AdminPanel title="Health checks">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Chip tone="outline">{`DB: ${dbName ?? "unknown"}`}</Chip>
            <OkChip ok={dbOk} labelOk="DB reachable" labelBad="DB down" />
            <OkChip ok={configuredDbUrl} labelOk="DATABASE_URL set" labelBad="DATABASE_URL missing" />
            <OkChip ok={configuredAuthSecret} labelOk="AUTH_SECRET set" labelBad="AUTH_SECRET missing" />
            <OkChip ok={configuredSuperAdmin} labelOk="SUPER_ADMIN_EMAIL set" labelBad="SUPER_ADMIN_EMAIL missing" />
            <OkChip ok={!insecureTestMode} labelOk="Transport checks enforced" labelBad="Insecure test mode ON" />
            {plaintextLocalServices && !insecureTestMode ? <Chip tone="outline">Plaintext to local services allowed</Chip> : null}
            <Chip tone="outline">{build ? `Build ${build}` : "Build commit not recorded"}</Chip>
          </div>
          <p className="text-sm text-ink-muted">
            For external uptime monitors: use <code className="font-mono text-[0.9em] text-ink">/api/health</code> and <code className="font-mono text-[0.9em] text-ink">/api/health/db</code>.
          </p>
        </div>
      </AdminPanel>

      <AdminPanel
        title="API request stats (this server process)"
        description={`Counted in memory by the process that rendered this page since ${new Date(snapshot.startedAtMs).toLocaleString()}. They reset on restart and are not combined across replicas, so with several replicas each refresh may show a different process.`}
      >
        {snapshot.routes.length === 0 ? (
          <EmptyState mood="sleepy">No API traffic observed by this process yet.</EmptyState>
        ) : (
          <div className="flex flex-col gap-4">
            <Table label="API request stats">
              <THead>
                <tr>
                  <TH>Route</TH>
                  <TH className="text-right">Total</TH>
                  <TH className="text-right">Errors (5xx)</TH>
                  <TH>Last error</TH>
                  <TH>Last seen</TH>
                </tr>
              </THead>
              <TBody>
                {snapshot.routes.map((r) => (
                  <TR key={r.routeId}>
                    <TD className="font-mono text-sm">{r.routeId}</TD>
                    <TD className="text-right tabular-nums">{r.total.toLocaleString()}</TD>
                    <TD className="text-right tabular-nums">{r.errors.toLocaleString()}</TD>
                    <TD className="text-ink-secondary">{r.lastErrorAt ? `${new Date(r.lastErrorAt).toLocaleString()} · ${r.lastErrorMessage ?? ""}` : "—"}</TD>
                    <TD className="text-ink-secondary">{r.lastSeenAt ? new Date(r.lastSeenAt).toLocaleString() : "—"}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            <div className="grid gap-3 md:grid-cols-2">
              {snapshot.routes.map((r) => (
                <Histogram
                  key={`${r.routeId}:hist`}
                  title={`${r.routeId} · latency buckets`}
                  buckets={Object.entries(r.buckets).map(([label, count]) => ({ label, count }))}
                />
              ))}
            </div>
          </div>
        )}
      </AdminPanel>
    </div>
  );
}
