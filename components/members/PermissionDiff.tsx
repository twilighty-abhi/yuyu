import { ORG_PERMISSION_CATALOGUE, type OrgPermission } from "@/lib/permissionCatalogue";

/**
 * "Who gains or loses what" for a role change or a role edit
 * (docs/PERMISSIONS.md#custom-roles). Labels come from the permission
 * catalogue. Shown before the change is confirmed; the server recomputes
 * the real change and applies it.
 */
export function PermissionDiff({ gained, lost, who }: { gained: readonly OrgPermission[]; lost: readonly OrgPermission[]; who: string }) {
  if (gained.length === 0 && lost.length === 0) {
    return <p className="text-body-ui text-ink-secondary">No permissions change for {who}.</p>;
  }
  return (
    <div className="flex flex-col gap-3" data-testid="permission-diff">
      {gained.length > 0 ? (
        <div>
          <p className="text-label text-ink">{who} will gain</p>
          <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-5 text-body-ui text-ink-secondary">
            {gained.map((permission) => (
              <li key={permission}>{ORG_PERMISSION_CATALOGUE[permission].label}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {lost.length > 0 ? (
        <div>
          <p className="text-label text-ink">{who} will lose</p>
          <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-5 text-body-ui text-ink-secondary">
            {lost.map((permission) => (
              <li key={permission}>{ORG_PERMISSION_CATALOGUE[permission].label}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
