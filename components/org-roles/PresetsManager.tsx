"use client";

import type { EventPermission } from "@prisma/client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Plus } from "lucide-react";
import { createPresetAction, deletePresetAction, updatePresetAction } from "@/app/actions/organisation-roles";
import { useToast } from "@/components/feedback/ToastProvider";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { PERMISSION_OPTIONS, permissionChipLabels, togglePermission } from "@/components/event-dashboard/settings/helpers";
import { Button } from "@/components/ui/button";
import { FilterChip } from "@/components/ui/choice";
import { Chip, EmptyState } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";

export type PresetRow = { id: string; name: string; permissions: EventPermission[] };

type Draft = { name: string; permissions: EventPermission[] };

function PresetEditor({ title, initial, pending, onCancel, onSave }: { title: string; initial: Draft; pending: boolean; onCancel: () => void; onSave: (draft: Draft) => void }) {
  const [draft, setDraft] = useState<Draft>(initial);
  const valid = draft.name.trim().length > 0 && draft.permissions.length > 0;
  return (
    <form
      aria-label={title}
      className="flex flex-col gap-4 rounded-2xl border border-line bg-canvas p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && valid) onSave(draft);
      }}
    >
      <h3 className="text-h4 text-ink">{title}</h3>
      <Field label="Name" helperText="For example: Door volunteer, Sign-up approver.">
        <Input value={draft.name} maxLength={60} disabled={pending} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </Field>
      <div role="group" aria-label="Co-organiser permissions in this preset" className="flex flex-wrap gap-1.5">
        {PERMISSION_OPTIONS.map((option) => {
          const on = draft.permissions.includes(option.value);
          return (
            <FilterChip key={option.value} selected={on} title={option.description} disabled={pending} onClick={() => setDraft({ ...draft, permissions: togglePermission(draft.permissions, option.value) })}>
              {on ? <Check aria-hidden /> : <Plus aria-hidden />}
              {option.label}
            </FilterChip>
          );
        })}
      </div>
      {draft.permissions.length === 0 ? <p className="text-caption text-ink-muted">Choose at least one permission.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={pending || !valid}>
          Save preset
        </Button>
        <Button type="button" variant="quiet" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/**
 * Co-organiser presets: named sets of event grants offered in the
 * co-organiser invite form. Choosing a preset only fills in the invite, so
 * editing or deleting one never changes anybody's access.
 */
export function PresetsManager({ organisationSlug, presets }: { organisationSlug: string; presets: PresetRow[] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState<"new" | string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PresetRow | null>(null);

  const done = (message: string) => {
    showToast(message, "success");
    setEditing(null);
    setDeleteTarget(null);
    router.refresh();
  };

  return (
    <section aria-labelledby="presets-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="presets-title" className="text-h3 text-ink">Co-organiser presets</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">Pick one when you invite a co-organiser to an event. Changing a preset never changes anyone&apos;s access.</p>
        </div>
        {editing !== "new" ? (
          <Button variant="secondary" startIcon={<Plus />} disabled={pending} onClick={() => setEditing("new")}>
            New preset
          </Button>
        ) : null}
      </div>

      {editing === "new" ? (
        <PresetEditor
          title="New preset"
          initial={{ name: "", permissions: ["CHECK_IN"] }}
          pending={pending}
          onCancel={() => setEditing(null)}
          onSave={(draft) =>
            startTransition(async () => {
              const result = await createPresetAction({ organisationSlug, ...draft });
              if (!result.ok) return showToast(result.error, "error");
              done("Preset saved");
            })
          }
        />
      ) : null}

      {presets.length === 0 && editing !== "new" ? <EmptyState>No presets yet.</EmptyState> : null}

      <ul className="flex flex-col gap-2">
        {presets.map((preset) =>
          editing === preset.id ? (
            <li key={preset.id}>
              <PresetEditor
                title={`Edit ${preset.name}`}
                initial={{ name: preset.name, permissions: preset.permissions }}
                pending={pending}
                onCancel={() => setEditing(null)}
                onSave={(draft) =>
                  startTransition(async () => {
                    const result = await updatePresetAction({ organisationSlug, presetId: preset.id, ...draft });
                    if (!result.ok) return showToast(result.error, "error");
                    done("Preset saved");
                  })
                }
              />
            </li>
          ) : (
            <li key={preset.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-canvas px-4 py-3">
              <span className="min-w-0 flex-[1_1_160px] truncate font-bold text-ink" title={preset.name}>{preset.name}</span>
              <ul aria-label={`Permissions in ${preset.name}`} className="flex flex-wrap gap-1.5">
                {permissionChipLabels(preset.permissions).map((label) => (
                  <li key={label}><Chip size="sm">{label}</Chip></li>
                ))}
              </ul>
              <div className="flex shrink-0 gap-1">
                <Button size="sm" variant="quiet" disabled={pending} aria-label={`Edit ${preset.name}`} onClick={() => setEditing(preset.id)}>
                  Edit
                </Button>
                <Button size="sm" variant="dangerQuiet" disabled={pending} aria-label={`Delete ${preset.name}`} onClick={() => setDeleteTarget(preset)}>
                  Delete
                </Button>
              </div>
            </li>
          ),
        )}
      </ul>

      <ConfirmationDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget ? `Delete ${deleteTarget.name}?` : "Delete preset?"}
        message="Co-organisers invited with it keep their permissions."
        confirmLabel="Delete preset"
        loading={pending}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() =>
          deleteTarget &&
          startTransition(async () => {
            const result = await deletePresetAction({ organisationSlug, presetId: deleteTarget.id });
            if (!result.ok) return showToast(result.error, "error");
            done("Preset deleted");
          })
        }
      />
    </section>
  );
}
