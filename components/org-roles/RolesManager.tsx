"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { archiveRoleAction, createRoleAction, restoreRoleAction, updateRoleAction } from "@/app/actions/organisation-roles";
import { useToast } from "@/components/feedback/ToastProvider";
import { PermissionDiff } from "@/components/members/PermissionDiff";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Chip, EmptyState } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import {
  ORG_PERMISSION_CATALOGUE,
  ORG_PERMISSION_GROUPS,
  ORG_PERMISSION_GROUP_LABELS,
  ORG_PERMISSIONS,
  diffOrgPermissions,
  type OrgPermission,
} from "@/lib/permissionCatalogue";

/** Mirrors lib/organisationRoleRules.ts (kept here so the browser bundle stays small); the server re-checks. */
const ROLE_NAME_MAX = 60;
const ROLE_DESCRIPTION_MAX = 300;

export type RoleRow = {
  id: string;
  name: string;
  description: string;
  permissions: OrgPermission[];
  archived: boolean;
  /** ISO; sent back on save so a newer edit is never overwritten. */
  updatedAt: string;
  memberCount: number;
  /** Up to the first 50 holders' names. */
  memberNames: string[];
};

type Draft = { name: string; description: string; permissions: OrgPermission[] };

const EMPTY_DRAFT: Draft = { name: "", description: "", permissions: [] };

function ordered(permissions: Iterable<OrgPermission>): OrgPermission[] {
  const wanted = new Set(permissions);
  return ORG_PERMISSIONS.filter((permission) => wanted.has(permission));
}

function holdersLabel(role: Pick<RoleRow, "memberCount" | "memberNames">) {
  if (role.memberCount === 0) return "Nobody has this role yet.";
  const shown = role.memberNames.join(", ");
  const more = role.memberCount - role.memberNames.length;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** Grouped permission checkboxes. Owner-only and escalating permissions are listed, disabled, with the reason. */
function PermissionPicker({ value, onChange, disabled }: { value: OrgPermission[]; onChange: (next: OrgPermission[]) => void; disabled?: boolean }) {
  const selected = new Set(value);
  return (
    <fieldset className="flex flex-col gap-4">
      <legend className="text-label text-ink">What people with this role can do</legend>
      <p className="-mt-2 text-caption text-ink-muted">Everyone with a role can also see the organisation, like any member.</p>
      {ORG_PERMISSION_GROUPS.map((group) => {
        const permissions = ORG_PERMISSIONS.filter((permission) => ORG_PERMISSION_CATALOGUE[permission].group === group && permission !== "org.view");
        if (permissions.length === 0) return null;
        return (
          <div key={group} className="flex flex-col gap-2.5">
            <p className="text-overline text-ink-muted">{ORG_PERMISSION_GROUP_LABELS[group]}</p>
            {permissions.map((permission) => {
              const definition = ORG_PERMISSION_CATALOGUE[permission] as { label: string; description: string; grantable: boolean; notGrantableReason?: string };
              return (
                <CheckboxField
                  key={permission}
                  label={definition.label}
                  description={definition.grantable ? definition.description : `${definition.description} Not available for custom roles: ${definition.notGrantableReason ?? ""}`}
                  checked={definition.grantable && selected.has(permission)}
                  disabled={disabled || !definition.grantable}
                  onCheckedChange={(checked) => {
                    const next = new Set(selected);
                    if (checked === true) next.add(permission);
                    else next.delete(permission);
                    onChange(ordered(next));
                  }}
                />
              );
            })}
          </div>
        );
      })}
    </fieldset>
  );
}

function RoleEditor({
  title,
  initial,
  role,
  pending,
  onCancel,
  onSave,
}: {
  title: string;
  initial: Draft;
  /** The role being edited; absent when creating. */
  role?: RoleRow;
  pending: boolean;
  onCancel: () => void;
  onSave: (draft: Draft) => void;
}) {
  const [draft, setDraft] = useState<Draft>(initial);
  const diff = role ? diffOrgPermissions(role.permissions, draft.permissions) : null;
  const changes = diff && (diff.gained.length > 0 || diff.lost.length > 0);
  return (
    <form
      className="flex flex-col gap-5 rounded-2xl border border-line bg-canvas p-5 sm:p-6"
      aria-label={title}
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && draft.name.trim()) onSave(draft);
      }}
    >
      <h3 className="text-h4 text-ink">{title}</h3>
      <Field label="Name" helperText="For example: Volunteer lead, Comms team, Door manager.">
        <Input value={draft.name} maxLength={ROLE_NAME_MAX} disabled={pending} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </Field>
      <Field label="Description" optional>
        <Textarea rows={2} value={draft.description} maxLength={ROLE_DESCRIPTION_MAX} disabled={pending} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
      </Field>
      <PermissionPicker value={draft.permissions} disabled={pending} onChange={(permissions) => setDraft({ ...draft, permissions })} />
      {role && changes ? (
        <section aria-label="Who gains or loses what" className="rounded-xl bg-subtle p-4">
          <p className="mb-2 text-body-ui text-ink-secondary">
            {role.memberCount === 0 ? "Nobody has this role yet, so saving changes no one's access." : `Saving changes access for ${role.memberCount === 1 ? "1 person" : `${role.memberCount} people`}: ${holdersLabel(role)}.`}
          </p>
          {role.memberCount > 0 ? <PermissionDiff gained={diff.gained} lost={diff.lost} who="They" /> : null}
        </section>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={pending || !draft.name.trim()}>
          {role ? "Save role" : "Create role"}
        </Button>
        <Button type="button" variant="quiet" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function RolesManager({ organisationSlug, roles }: { organisationSlug: string; roles: RoleRow[] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState<"new" | string | null>(null);
  const [confirmSave, setConfirmSave] = useState<{ role: RoleRow; draft: Draft } | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<RoleRow | null>(null);
  const active = useMemo(() => roles.filter((role) => !role.archived), [roles]);
  const archived = useMemo(() => roles.filter((role) => role.archived), [roles]);

  const done = (message: string) => {
    showToast(message, "success");
    setEditing(null);
    setConfirmSave(null);
    setArchiveTarget(null);
    router.refresh();
  };

  const create = (draft: Draft) =>
    startTransition(async () => {
      const result = await createRoleAction({ organisationSlug, ...draft });
      if (!result.ok) return showToast(result.error, "error");
      done("Role created");
    });

  const save = (role: RoleRow, draft: Draft) =>
    startTransition(async () => {
      const result = await updateRoleAction({ organisationSlug, roleId: role.id, ...draft, expectedUpdatedAt: role.updatedAt });
      if (!result.ok) {
        setConfirmSave(null);
        return showToast(result.error, "error");
      }
      done("Role saved");
    });

  const requestSave = (role: RoleRow, draft: Draft) => {
    const diff = diffOrgPermissions(role.permissions, draft.permissions);
    // Ask first when the change reaches people.
    if (role.memberCount > 0 && (diff.gained.length > 0 || diff.lost.length > 0)) setConfirmSave({ role, draft });
    else save(role, draft);
  };

  const confirmDiff = confirmSave ? diffOrgPermissions(confirmSave.role.permissions, confirmSave.draft.permissions) : null;

  return (
    <section aria-labelledby="custom-roles-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="custom-roles-title" className="text-h3 text-ink">Custom roles</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">Assign them on the Members page or when you create an invite link. Changes apply straight away.</p>
        </div>
        {editing !== "new" ? (
          <Button variant="secondary" startIcon={<Plus />} disabled={pending} onClick={() => setEditing("new")}>
            New role
          </Button>
        ) : null}
      </div>

      {editing === "new" ? <RoleEditor title="New role" initial={EMPTY_DRAFT} pending={pending} onCancel={() => setEditing(null)} onSave={create} /> : null}

      {active.length === 0 && editing !== "new" ? <EmptyState mood="sleepy">No custom roles yet. Everyone is an owner, an admin or a member.</EmptyState> : null}

      <ul className="flex flex-col gap-3">
        {active.map((role) =>
          editing === role.id ? (
            <li key={role.id}>
              <RoleEditor
                title={`Edit ${role.name}`}
                initial={{ name: role.name, description: role.description, permissions: role.permissions }}
                role={role}
                pending={pending}
                onCancel={() => setEditing(null)}
                onSave={(draft) => requestSave(role, draft)}
              />
            </li>
          ) : (
            <li key={role.id} className="flex flex-col gap-3 rounded-2xl border border-line bg-canvas p-5">
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <h3 className="wrap-anywhere text-h4 text-ink">{role.name}</h3>
                  {role.description ? <p className="mt-0.5 wrap-anywhere text-body-ui text-ink-secondary">{role.description}</p> : null}
                  <p className="mt-1 text-caption text-ink-muted">
                    {role.memberCount === 1 ? "1 person" : `${role.memberCount} people`}
                    {role.memberCount > 0 ? `: ${holdersLabel(role)}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="quiet" disabled={pending} aria-label={`Edit ${role.name}`} onClick={() => setEditing(role.id)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="dangerQuiet" disabled={pending} aria-label={`Archive ${role.name}`} onClick={() => setArchiveTarget(role)}>
                    Archive
                  </Button>
                </div>
              </div>
              <ul aria-label={`Permissions of ${role.name}`} className="flex flex-wrap gap-1.5">
                <li><Chip size="sm">See the organisation</Chip></li>
                {role.permissions.map((permission) => (
                  <li key={permission}><Chip size="sm" tone="success">{ORG_PERMISSION_CATALOGUE[permission].label}</Chip></li>
                ))}
              </ul>
            </li>
          ),
        )}
      </ul>

      {archived.length > 0 ? (
        <details className="rounded-2xl border border-line bg-canvas p-5">
          <summary className="cursor-pointer text-label text-ink">Archived roles ({archived.length})</summary>
          <ul className="mt-3 flex flex-col gap-2">
            {archived.map((role) => (
              <li key={role.id} className="flex flex-wrap items-center gap-3">
                <span className="min-w-0 flex-1 truncate text-body-ui text-ink-secondary" title={role.name}>{role.name}</span>
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={pending}
                  aria-label={`Restore ${role.name}`}
                  onClick={() =>
                    startTransition(async () => {
                      const result = await restoreRoleAction({ organisationSlug, roleId: role.id });
                      if (!result.ok) return showToast(result.error, "error");
                      done("Role restored. Assign it to people again on the Members page.");
                    })
                  }
                >
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <ConfirmDialog
        open={Boolean(confirmSave)}
        title={confirmSave ? `Change ${confirmSave.role.name}?` : "Change role?"}
        message={confirmSave ? `This changes access for ${confirmSave.role.memberCount === 1 ? "1 person" : `${confirmSave.role.memberCount} people`} straight away: ${holdersLabel(confirmSave.role)}.` : undefined}
        confirmLabel="Save role"
        destructive={false}
        loading={pending}
        onCancel={() => setConfirmSave(null)}
        onConfirm={() => confirmSave && save(confirmSave.role, confirmSave.draft)}
      >
        {confirmDiff ? <PermissionDiff gained={confirmDiff.gained} lost={confirmDiff.lost} who="They" /> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(archiveTarget)}
        title={archiveTarget ? `Archive ${archiveTarget.name}?` : "Archive role?"}
        message={
          archiveTarget
            ? archiveTarget.memberCount === 0
              ? "Nobody has this role. You can restore it later."
              : `${archiveTarget.memberCount === 1 ? "1 person goes" : `${archiveTarget.memberCount} people go`} back to the Member role straight away (${holdersLabel(archiveTarget)}). Restoring the role later doesn't give it back to them.`
            : undefined
        }
        confirmLabel="Archive role"
        loading={pending}
        onCancel={() => setArchiveTarget(null)}
        onConfirm={() =>
          archiveTarget &&
          startTransition(async () => {
            const result = await archiveRoleAction({ organisationSlug, roleId: archiveTarget.id });
            if (!result.ok) return showToast(result.error, "error");
            done("Role archived");
          })
        }
      >
        {archiveTarget && archiveTarget.memberCount > 0 ? <PermissionDiff gained={[]} lost={archiveTarget.permissions} who="They" /> : null}
      </ConfirmDialog>
    </section>
  );
}
