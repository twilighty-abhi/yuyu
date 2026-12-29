"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { MembershipRole } from "@prisma/client";
import { updateMemberRole, removeMember } from "@/app/actions/membership";
import { useToast } from "@/components/feedback/ToastProvider";
import { useActionErrorToast } from "@/components/auth/useActionErrorToast";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Chip } from "@/components/ui/display";
import { Dropdown } from "@/components/ui/field";
import { ROLE_LABELS } from "@/components/members/memberSummary";
import { PermissionDiff } from "@/components/members/PermissionDiff";
import { diffOrgPermissions, orgPermissionsFor } from "@/lib/permissionCatalogue";

/** The remove dialog names how many co-organiser roles end with the membership. */
export function removeMessage(coOrganiserRoles: number) {
  const base = "This person will immediately lose access to the organisation and its events.";
  if (coOrganiserRoles <= 0) return base;
  const roles = coOrganiserRoles === 1 ? "their co-organiser role on 1 event or series" : `their co-organiser roles on ${coOrganiserRoles} events or series`;
  return `${base} This also ends ${roles} in this organisation.`;
}

/**
 * What stops with the change (docs/PERMISSIONS.md, "When a member loses
 * access"): integration accounts the person connected and webhooks they set
 * up. Empty when nothing would stop. The server decides what really does.
 */
export function stopsMessage(setUp: { integrations: number; webhooks: number }) {
  const parts: string[] = [];
  if (setUp.integrations > 0) parts.push(setUp.integrations === 1 ? "disconnects 1 integration account they connected, stopping its syncs" : `disconnects ${setUp.integrations} integration accounts they connected, stopping their syncs`);
  if (setUp.webhooks > 0) parts.push(setUp.webhooks === 1 ? "pauses 1 webhook they set up" : `pauses ${setUp.webhooks} webhooks they set up`);
  if (parts.length === 0) return "";
  return `This also ${parts.join(" and ")}, until an owner or admin sets ${setUp.integrations + setUp.webhooks === 1 ? "it" : "them"} up again.`;
}

const ROLE_TONES = { OWNER: "ink", ADMIN: "warning", MEMBER: "neutral" } as const satisfies Record<MembershipRole, string>;

/** A custom role the owner may assign (Settings → Roles). */
export type AssignableRole = { id: string; name: string; permissions: string[] };

type Choice = { role: "ADMIN" | "MEMBER"; customRoleId: string | null };

const CUSTOM_PREFIX = "custom:";

function choiceValue(choice: Choice) {
  return choice.role === "ADMIN" ? "ADMIN" : choice.customRoleId ? `${CUSTOM_PREFIX}${choice.customRoleId}` : "MEMBER";
}

function parseChoice(value: string): Choice {
  if (value === "ADMIN") return { role: "ADMIN", customRoleId: null };
  if (value.startsWith(CUSTOM_PREFIX)) return { role: "MEMBER", customRoleId: value.slice(CUSTOM_PREFIX.length) };
  return { role: "MEMBER", customRoleId: null };
}

/** The permissions a choice gives, for the confirmation diff (the server decides the real ones). */
function permissionsOf(choice: Choice, customRoles: readonly AssignableRole[]) {
  const custom = choice.customRoleId ? customRoles.find((candidate) => candidate.id === choice.customRoleId) : null;
  return orgPermissionsFor({
    role: choice.role,
    organisationId: "this",
    customRole: custom ? { organisationId: "this", permissions: custom.permissions, archivedAt: null } : null,
  });
}

export function MemberRoleActions(props: {
  organisationSlug: string;
  targetUserId: string;
  role: MembershipRole;
  /** The member's active custom role, if any. */
  customRole?: { id: string; name: string } | null;
  /** The viewer may change roles (`members.roles`, the owner). */
  canEditRoles: boolean;
  /** The viewer may remove this person (lib/memberRemoval.ts, decided on the server). */
  canRemove: boolean;
  /** Active custom roles; passed only to viewers who may change roles. */
  customRoles?: AssignableRole[];
  /** Used to label the role select and removal dialog for this row. */
  memberName?: string;
  /** Co-organiser grants on this organisation's events and series; removal ends them. */
  coOrganiserRoles?: number;
  /** Integration accounts they connected and webhooks they set up that are on; they stop with the permission. */
  setUp?: { integrations: number; webhooks: number };
}) {
  const { organisationSlug, targetUserId, role, customRole = null, customRoles = [], memberName, coOrganiserRoles = 0, setUp = { integrations: 0, webhooks: 0 } } = props;
  const router = useRouter();
  const { showToast } = useToast();
  const showActionError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [proposed, setProposed] = useState<Choice | null>(null);

  const canEditRoles = props.canEditRoles && role !== "OWNER";
  const canRemove = props.canRemove && role !== "OWNER";
  const label = role === "MEMBER" && customRole ? customRole.name : ROLE_LABELS[role];
  const chip = (
    <span title={label} className="inline-flex max-w-[220px]">
      <Chip size="sm" tone={ROLE_TONES[role]} className="max-w-full truncate">
        {label}
      </Chip>
    </span>
  );

  if (!canEditRoles && !canRemove) return chip;

  const current: Choice = { role: role === "ADMIN" ? "ADMIN" : "MEMBER", customRoleId: role === "MEMBER" ? (customRole?.id ?? null) : null };
  const diff = proposed ? diffOrgPermissions(permissionsOf(current, customRoles), permissionsOf(proposed, customRoles)) : null;
  const proposedName = !proposed
    ? ""
    : proposed.role === "ADMIN"
      ? "an admin"
      : proposed.customRoleId
        ? (customRoles.find((candidate) => candidate.id === proposed.customRoleId)?.name ?? "a member")
        : "a member";
  const who = memberName ?? "This person";
  // Only what needs a permission the new role takes away.
  const roleChangeStops = diff
    // Webhooks stop for anyone left with the Member role: no custom role gives webhooks.manage.
    ? stopsMessage({ integrations: diff.lost.includes("integrations.manage") ? setUp.integrations : 0, webhooks: proposed?.role === "MEMBER" ? setUp.webhooks : 0 })
    : "";
  const removeStops = stopsMessage(setUp);

  return (
    <div className="flex flex-wrap items-center gap-2">
      {canEditRoles ? (
        <Dropdown
          aria-label={memberName ? `Role for ${memberName}` : "Role"}
          value={choiceValue(current)}
          disabled={pending}
          className="w-auto min-w-[120px] max-w-[240px] py-2 text-sm"
          onChange={(e) => {
            const next = parseChoice(e.target.value);
            if (choiceValue(next) !== choiceValue(current)) setProposed(next);
          }}
        >
          <option value="ADMIN">Admin</option>
          <option value="MEMBER">Member</option>
          {customRoles.map((candidate) => (
            <option key={candidate.id} value={`${CUSTOM_PREFIX}${candidate.id}`}>
              Member: {candidate.name}
            </option>
          ))}
        </Dropdown>
      ) : (
        chip
      )}
      {canRemove ? (
        <Button size="sm" variant="dangerQuiet" disabled={pending} onClick={() => setConfirmRemove(true)}>
          Remove
          {memberName ? <span className="sr-only"> {memberName}</span> : null}
        </Button>
      ) : null}
      <ConfirmDialog
        open={Boolean(proposed)}
        title={`Make ${memberName ?? "this person"} ${proposedName}?`}
        message={`The change applies straight away, on every event.${roleChangeStops ? ` ${roleChangeStops}` : ""}`}
        confirmLabel="Change role"
        destructive={false}
        loading={pending}
        onCancel={() => setProposed(null)}
        onConfirm={() => {
          if (!proposed) return;
          startTransition(async () => {
            const res = await updateMemberRole({ organisationSlug, targetUserId, role: proposed.role, customRoleId: proposed.customRoleId });
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            setProposed(null);
            showToast("Role updated", "success");
            router.refresh();
          });
        }}
      >
        {diff ? <PermissionDiff gained={diff.gained} lost={diff.lost} who={who} /> : null}
      </ConfirmDialog>
      <ConfirmationDialog
        open={confirmRemove}
        title={memberName ? `Remove ${memberName}?` : "Remove organisation member?"}
        message={`${removeMessage(coOrganiserRoles)}${removeStops ? ` ${removeStops}` : ""}`}
        confirmLabel="Remove member"
        loading={pending}
        onCancel={() => setConfirmRemove(false)}
        onConfirm={() => {
          startTransition(async () => {
            const res = await removeMember({
              organisationSlug,
              targetUserId,
            });
            if (!res.ok) {
              // A stale sign-in gets "Sign in again".
              showActionError(res);
              return;
            }
            setConfirmRemove(false);
            showToast("Member removed", "success");
            router.refresh();
          });
        }}
      />
    </div>
  );
}
