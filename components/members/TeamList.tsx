"use client";

import { useMemo, useState } from "react";
import type { MembershipRole } from "@prisma/client";
import { MemberRoleActions, type AssignableRole } from "@/components/members/MemberRoleActions";
import { filterTeam, matchesFilter, type TeamFilter, type TeamMemberRow } from "@/components/members/memberSummary";
import { Avatar, Chip, EmptyState } from "@/components/ui/display";
import { SearchInput } from "@/components/ui/field";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const FILTERS: Array<{ value: TeamFilter; label: string }> = [
  { value: "everyone", label: "Everyone" },
  { value: "admins", label: "Admins" },
  { value: "members", label: "Members" },
];

const AVATAR_TONES: Record<MembershipRole, "ink" | "warning" | "neutral"> = { OWNER: "ink", ADMIN: "warning", MEMBER: "neutral" };

export function TeamList({
  organisationSlug,
  canEditRoles,
  customRoles = [],
  rows,
  showEmail,
}: {
  organisationSlug: string;
  /** The viewer may change roles (`members.roles`). */
  canEditRoles: boolean;
  /** Active custom roles, for viewers who may change roles. */
  customRoles?: AssignableRole[];
  rows: TeamMemberRow[];
  showEmail: boolean;
}) {
  const [filter, setFilter] = useState<TeamFilter>("everyone");
  const [query, setQuery] = useState("");

  const counts = useMemo(
    () => Object.fromEntries(FILTERS.map(({ value }) => [value, rows.filter((row) => matchesFilter(row.role, value)).length])) as Record<TeamFilter, number>,
    [rows],
  );
  const visible = useMemo(() => filterTeam(rows, filter, query), [rows, filter, query]);

  return (
    <section aria-labelledby="team-title" className="flex min-w-0 flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="team-title" className="text-h4 text-ink">Team</h2>
        <div className="w-full min-w-0 sm:w-[260px]">
          <label htmlFor="team-search" className="sr-only">Search members</label>
          <SearchInput
            id="team-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onClear={() => setQuery("")}
            placeholder={showEmail ? "Search by name or email" : "Search by name"}
            autoComplete="off"
            className="py-2 sm:text-sm"
          />
        </div>
      </div>

      <Tabs value={filter} onValueChange={(value) => setFilter(value as TeamFilter)}>
        <TabsList aria-label="Filter by role">
          {FILTERS.map(({ value, label }) => (
            <TabsTrigger key={value} value={value}>
              {label}
              <span className="font-medium text-ink-muted">{counts[value]}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        {FILTERS.map(({ value }) => (
          <TabsContent key={value} value={value} className="pt-3.5">
            {visible.length === 0 ? (
              <EmptyState>{query.trim() ? "No one matches that search." : "No one here yet."}</EmptyState>
            ) : (
              <ul className="flex flex-col gap-2">
                {visible.map((row) => (
                  <li key={row.id} className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2.5 rounded-lg border border-line bg-canvas px-4 py-3">
                    <Avatar name={row.name ?? row.email ?? null} size="md" tone={AVATAR_TONES[row.role]} />
                    <div className="flex min-w-0 flex-[1_1_200px] flex-col">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-bold text-ink">{row.name ?? "Unnamed member"}</span>
                        {row.isYou ? <Chip size="sm" className="shrink-0">You</Chip> : null}
                      </span>
                      <span className="truncate text-caption text-ink-muted">
                        {showEmail && row.email ? `${row.email} · ` : ""}Joined {row.joinedLabel}
                      </span>
                    </div>
                    <div className="ml-auto flex min-w-0 max-w-full justify-end">
                      <MemberRoleActions
                        organisationSlug={organisationSlug}
                        targetUserId={row.userId}
                        role={row.role}
                        customRole={row.customRole ?? null}
                        canEditRoles={canEditRoles}
                        canRemove={row.canRemove ?? false}
                        customRoles={customRoles}
                        memberName={row.name ?? row.email ?? undefined}
                        coOrganiserRoles={row.coOrganiserRoles ?? 0}
                        setUp={row.setUp}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </section>
  );
}
