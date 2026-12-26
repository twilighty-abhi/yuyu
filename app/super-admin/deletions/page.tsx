import { requireSuperAdminMfa } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { AdminPanel, NameCell } from "@/components/super-admin/AdminPanel";
import { AccountDeletionControls } from "@/components/super-admin/AccountDeletionControls";
import { Chip, EmptyState, PageHeader } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { checkAccountDeletion } from "@/lib/core/accountDeletion";

/**
 * Accounts waiting to be deleted (docs/ACCOUNT_DELETION.md), soonest first.
 * Names, addresses and dates only. A deletion that would leave an
 * organisation without an owner waits, and is flagged here.
 */
export default async function SuperAdminDeletionsPage() {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const now = new Date();
  const rows = await prisma.user.findMany({
    where: { deleteScheduledAt: { not: null } },
    orderBy: { deleteScheduledAt: "asc" },
    take: 200,
    select: { id: true, name: true, email: true, deleteRequestedAt: true, deleteScheduledAt: true },
  });
  const waiting = new Set(
    (await Promise.all(rows.filter((row) => row.deleteScheduledAt! <= now).map(async (row) => ((await checkAccountDeletion(row.id)).blockers.some((blocker) => blocker.kind === "sole-owner") ? row.id : null)))).filter(Boolean),
  );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Pending deletions" description="Accounts whose owners asked for deletion, or that support started. Each is deleted by the scheduler when its 7 days are over. Start one from the person's page under Users." />
      <AdminPanel>
        {rows.length === 0 ? (
          <EmptyState mood="sleepy">No accounts are waiting to be deleted.</EmptyState>
        ) : (
          <Table label="Pending account deletions">
            <THead>
              <tr>
                <TH>Account</TH>
                <TH>Asked</TH>
                <TH>Deleted on</TH>
                <TH>Status</TH>
                <TH>Action</TH>
              </tr>
            </THead>
            <TBody>
              {rows.map((row) => {
                const due = row.deleteScheduledAt! <= now;
                return (
                  <TR key={row.id}>
                    <TD><NameCell href={`/super-admin/users/${row.id}`} name={row.name ?? row.email ?? "Unnamed user"} sub={row.email ?? undefined} /></TD>
                    <TD className="whitespace-nowrap text-ink-secondary">{row.deleteRequestedAt?.toLocaleString() ?? "—"}</TD>
                    <TD className="whitespace-nowrap text-ink-secondary">{row.deleteScheduledAt!.toLocaleString()}</TD>
                    <TD>{waiting.has(row.id) ? <Chip size="sm" tone="warning">Waiting: organisation needs an owner</Chip> : due ? <Chip size="sm" tone="neutral">Deleting</Chip> : <Chip size="sm" tone="outline">Grace period</Chip>}</TD>
                    <TD>{due ? <span className="text-ink-muted">—</span> : <AccountDeletionControls userId={row.id} pending />}</TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        )}
      </AdminPanel>
    </div>
  );
}
