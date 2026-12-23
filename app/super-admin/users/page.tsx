import { requireSuperAdminMfa } from "@/lib/permissions";
import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { cn } from "@/lib/cn";
import { AdminPager, AdminSearchForm, NameCell } from "@/components/super-admin/AdminPanel";
import { Chip, PageHeader } from "@/components/ui/display";
import { readPageParam, readSearchParam } from "@/lib/superAdminInsights";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";

type Props = {
  searchParams: Promise<{ q?: string | string[]; page?: string | string[]; filter?: string | string[] }>;
};

const filters = {
  all: { label: "All", where: {} },
  unverified: { label: "Unverified email", where: { emailVerified: null } },
  "no-mfa": { label: "Without MFA", where: { mfaEnabledAt: null } },
  mfa: { label: "With MFA", where: { mfaEnabledAt: { not: null } } },
} satisfies Record<string, { label: string; where: Prisma.UserWhereInput }>;

type FilterKey = keyof typeof filters;

export default async function SuperAdminUsersPage({ searchParams }: Props) {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const sp = await searchParams;
  const q = readSearchParam(sp.q);
  const requestedFilter = readSearchParam(sp.filter, 20);
  // Own keys only: `in` would also accept inherited names such as "toString".
  const filter: FilterKey = Object.hasOwn(filters, requestedFilter) ? (requestedFilter as FilterKey) : "all";
  const page = readPageParam(sp.page);
  const take = 50;
  const skip = page * take;

  // One extra row tells the pager whether a next page exists.
  const rows = await prisma.user.findMany({
    where: {
      ...filters[filter].where,
      ...(q
        ? {
            OR: [
              { email: { contains: q, mode: "insensitive" } },
              { name: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    take: take + 1,
    skip,
    select: {
      id: true,
      name: true,
      email: true,
      emailVerified: true,
      mfaEnabledAt: true,
      createdAt: true,
      _count: {
        select: { memberships: true, accounts: true, sessions: true, rsvps: true },
      },
    },
  });
  const users = rows.slice(0, take);

  const filterHref = (key: FilterKey) => `/super-admin/users?q=${encodeURIComponent(q)}${key === "all" ? "" : `&filter=${key}`}`;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Users" description="Every account on this instance, with verification, MFA, memberships, sign-in accounts, sessions, and RSVPs." />
      <AdminSearchForm action="/super-admin/users" label="Search by name or email" defaultValue={q}>
        {filter === "all" ? null : <input type="hidden" name="filter" value={filter} />}
      </AdminSearchForm>

      <nav aria-label="Filter users" className="flex flex-wrap gap-1.5">
        {(Object.keys(filters) as FilterKey[]).map((key) => (
          <Link
            key={key}
            href={filterHref(key)}
            aria-current={key === filter ? "page" : undefined}
            className={cn(
              "inline-flex min-h-8 items-center rounded-full border border-line px-3 text-sm text-ink-secondary transition-colors hover:bg-muted hover:text-ink",
              key === filter && "border-transparent bg-primary font-semibold text-on-primary hover:bg-primary hover:text-on-primary",
            )}
          >
            {filters[key].label}
          </Link>
        ))}
      </nav>

      <Table label="Users">
        <THead>
          <tr>
            <TH>User</TH>
            <TH>Email</TH>
            <TH>Verified</TH>
            <TH>MFA</TH>
            <TH className="text-right">Orgs</TH>
            <TH className="text-right">Accounts</TH>
            <TH className="text-right">Sessions</TH>
            <TH className="text-right">RSVPs</TH>
            <TH>Created</TH>
          </tr>
        </THead>
        <TBody>
          {users.length === 0 ? (
            <tr><TD colSpan={9} className="py-8 text-center text-ink-muted">No users.</TD></tr>
          ) : (
            users.map((u) => (
              <TR key={u.id}>
                <TD><NameCell href={`/super-admin/users/${u.id}`} name={u.name ?? "—"} sub={u.id} /></TD>
                <TD className="font-mono text-sm"><span className="block min-w-48 max-w-xs wrap-anywhere">{u.email ?? "—"}</span></TD>
                <TD>{u.emailVerified ? <Chip size="sm" tone="success">Yes</Chip> : <Chip size="sm" tone="warning">No</Chip>}</TD>
                <TD>{u.mfaEnabledAt ? <Chip size="sm" tone="success">On</Chip> : <Chip size="sm" tone="neutral">Off</Chip>}</TD>
                <TD className="text-right tabular-nums">{u._count.memberships}</TD>
                <TD className="text-right tabular-nums">{u._count.accounts}</TD>
                <TD className="text-right tabular-nums">{u._count.sessions}</TD>
                <TD className="text-right tabular-nums">{u._count.rsvps}</TD>
                <TD className="whitespace-nowrap text-ink-secondary">{u.createdAt.toLocaleString()}</TD>
              </TR>
            ))
          )}
        </TBody>
      </Table>

      <AdminPager basePath="/super-admin/users" query={q} page={page} extra={filter === "all" ? "" : `&filter=${filter}`} hasNext={rows.length > take} />
    </div>
  );
}
