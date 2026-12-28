import type { MembershipRole } from "@prisma/client";

/** Client-safe row for the team list. `email` is present only for viewers holding `members.invite`. */
export type TeamMemberRow = {
  id: string;
  userId: string;
  name: string | null;
  email?: string | null;
  /** Only for viewers who may remove this person: co-organiser grants on this organisation's events and series. */
  coOrganiserRoles?: number;
  /** Only for viewers who may remove this person or change roles: integration accounts they connected and webhooks they answer for that are on. */
  setUp?: { integrations: number; webhooks: number };
  role: MembershipRole;
  /** The member's active custom role (docs/PERMISSIONS.md#custom-roles). */
  customRole?: { id: string; name: string } | null;
  /** The viewer may remove this person (lib/memberRemoval.ts). */
  canRemove?: boolean;
  joinedLabel: string;
  isYou: boolean;
};

export type TeamFilter = "everyone" | "admins" | "members";

export type RoleCounts = Record<MembershipRole, number>;

export const ROLE_LABELS: Record<MembershipRole, string> = { OWNER: "Owner", ADMIN: "Admin", MEMBER: "Member" };

const ROLE_ORDER: MembershipRole[] = ["OWNER", "ADMIN", "MEMBER"];

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** "1 owner · 2 admins · 3 members", skipping roles nobody holds. */
export function roleBreakdown(counts: RoleCounts) {
  const parts = [
    counts.OWNER ? plural(counts.OWNER, "owner", "owners") : null,
    counts.ADMIN ? plural(counts.ADMIN, "admin", "admins") : null,
    counts.MEMBER ? plural(counts.MEMBER, "member", "members") : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "No one yet";
}

/**
 * One dot per person, ordered owner → admin → member. Above `cap` people the
 * dots are shared out proportionally, keeping at least one dot for every role
 * someone holds.
 */
export function roleDots(counts: RoleCounts, cap = 24): MembershipRole[] {
  const total = ROLE_ORDER.reduce((sum, role) => sum + counts[role], 0);
  if (total === 0) return [];
  const slots = Math.min(total, cap);
  const allocation = ROLE_ORDER.map((role) => (counts[role] > 0 ? Math.max(1, Math.round((counts[role] / total) * slots)) : 0));
  // Trim or pad the largest group so the total matches the slot count.
  let diff = allocation.reduce((sum, n) => sum + n, 0) - slots;
  while (diff !== 0) {
    const largest = allocation.indexOf(Math.max(...allocation));
    allocation[largest] += diff > 0 ? -1 : 1;
    diff += diff > 0 ? -1 : 1;
  }
  return ROLE_ORDER.flatMap((role, index) => Array.from({ length: allocation[index] }, () => role));
}

export function matchesFilter(role: MembershipRole, filter: TeamFilter) {
  if (filter === "admins") return role === "OWNER" || role === "ADMIN";
  if (filter === "members") return role === "MEMBER";
  return true;
}

/** Case-insensitive match on name, and on email only when the viewer was sent one. */
export function matchesSearch(row: Pick<TeamMemberRow, "name" | "email">, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (row.name?.toLowerCase().includes(needle)) return true;
  return Boolean(row.email && row.email.toLowerCase().includes(needle));
}

export function filterTeam(rows: TeamMemberRow[], filter: TeamFilter, query: string) {
  return rows.filter((row) => matchesFilter(row.role, filter) && matchesSearch(row, query));
}

export function firstName(name: string | null | undefined) {
  const first = (name ?? "").trim().split(/\s+/)[0];
  return first || null;
}
