"use client";

import { useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { assignCrewShift } from "@/app/actions/crew-shifts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/choice";
import { Callout, Chip } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { SearchInput } from "@/components/ui/field";
import { isActiveStatus, shiftsOverlap } from "@/lib/crewShifts";
import type { BoardShift, ShiftCrewOption } from "@/lib/core/crewShifts";

const MAX_AT_ONCE = 50;

/**
 * Put crew on a shift. People already on it are listed as such; anyone who
 * would be double-booked is marked, but organisers may still assign them.
 */
export function AssignCrewDialog({
  organisationSlug,
  eventId,
  shift,
  shifts,
  crew,
  onClose,
  onSaved,
}: {
  organisationSlug: string;
  eventId: string;
  shift: BoardShift;
  /** Every shift on the board, to find clashes. */
  shifts: BoardShift[];
  crew: ShiftCrewOption[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onThisShift = useMemo(() => new Set(shift.assignments.filter((a) => isActiveStatus(a.status)).map((a) => a.crewMemberId)), [shift]);
  const clashing = useMemo(() => {
    const ids = new Set<string>();
    for (const other of shifts) {
      if (other.id === shift.id || !shiftsOverlap(other, shift)) continue;
      for (const assignment of other.assignments) if (isActiveStatus(assignment.status)) ids.add(assignment.crewMemberId);
    }
    return ids;
  }, [shift, shifts]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? crew.filter((member) => member.name.toLowerCase().includes(q) || member.email.toLowerCase().includes(q) || member.role.toLowerCase().includes(q)) : crew;
  }, [crew, query]);
  const left = Math.max(0, shift.peopleNeeded - onThisShift.size);

  function toggle(id: string, on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (on && next.size < MAX_AT_ONCE) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function save() {
    if (busy || selected.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await assignCrewShift({ organisationSlug, eventId, shiftId: shift.id, crewMemberIds: [...selected] });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const added = result.data?.added ?? 0;
      const clashes = result.data?.clashes ?? [];
      onSaved(`${added === 1 ? "1 person" : `${added} people`} added to ${shift.title}${clashes.length ? `. Double-booked: ${clashes.join(", ")}` : ""}`);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent size="md">
        <DialogHeader
          title={`Assign crew to ${shift.title}`}
          description={left > 0 ? `Needs ${left} more ${left === 1 ? "person" : "people"}. You can assign more than it needs.` : "This shift has everyone it needs. You can still assign more."}
        />
        <DialogBody className="flex flex-col gap-3">
          {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
          <label htmlFor="assign-crew-search" className="sr-only">Search crew</label>
          <SearchInput id="assign-crew-search" placeholder="Search by name, email or role" value={query} onChange={(e) => setQuery(e.target.value)} onClear={() => setQuery("")} autoComplete="off" />
          {visible.length === 0 ? (
            <p className="text-body-ui text-ink-muted">{crew.length === 0 ? "No crew yet. Crew are added in Guests → Crew." : "No crew match your search."}</p>
          ) : (
            <ul aria-label="Crew" className="flex max-h-[50vh] flex-col divide-y divide-line overflow-y-auto rounded-lg border border-line">
              {visible.map((member) => {
                const already = onThisShift.has(member.id);
                const id = `assign-${member.id}`;
                return (
                  <li key={member.id} className="flex items-center gap-3 px-3 py-2.5">
                    <Checkbox id={id} checked={already || selected.has(member.id)} disabled={already || busy} onCheckedChange={(value) => toggle(member.id, value === true)} />
                    <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                      <span className="block truncate font-semibold text-ink">{member.name}</span>
                      <span className="block truncate text-caption text-ink-muted">{[member.role, member.email].filter(Boolean).join(" · ")}</span>
                    </label>
                    {already ? <Chip size="sm" tone="outline">On this shift</Chip> : clashing.has(member.id) ? <Chip size="sm" tone="warning" icon={<AlertTriangle />}>Clashes</Chip> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" variant="primary" loading={busy} disabled={selected.size === 0} onClick={() => void save()}>
            {selected.size === 0 ? "Assign" : `Assign ${selected.size}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
