"use client";

import { useId, useState, type FormEvent } from "react";
import { createCrewShift, updateCrewShift } from "@/app/actions/crew-shifts";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Callout } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/field";
import { MAX_PEOPLE_NEEDED, SHIFT_LIMITS } from "@/lib/crewShifts";
import { formatTimeZoneName } from "@/lib/format/datetime";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";
import type { BoardShift } from "@/lib/core/crewShifts";

/**
 * Add or edit one volunteer shift (Guests → Shifts). Times are entered in the
 * event's time zone. Editing a shift that has crew on it offers to email them
 * what changed; nothing is sent unless the box is ticked.
 */
export function ShiftDialog({
  organisationSlug,
  eventId,
  timeZone,
  shift,
  defaultStart,
  roles,
  onClose,
  onSaved,
}: {
  organisationSlug: string;
  eventId: string;
  timeZone: string;
  /** The shift being edited, or null to add one. */
  shift: BoardShift | null;
  /** Where a new shift's start defaults to (ISO). */
  defaultStart: string;
  /** Roles already used on the board, offered as suggestions. */
  roles: string[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const rolesId = useId();
  const editing = shift != null;
  const initialStart = new Date(shift?.startsAt ?? defaultStart);
  const initialEnd = shift ? new Date(shift.endsAt) : new Date(initialStart.getTime() + 2 * 60 * 60_000);
  const [title, setTitle] = useState(shift?.title ?? "");
  const [role, setRole] = useState(shift?.role ?? "");
  const [place, setPlace] = useState(shift?.place ?? "");
  const [description, setDescription] = useState(shift?.description ?? "");
  const [start, setStart] = useState(zonedDatetimeLocalValue(initialStart, timeZone));
  const [end, setEnd] = useState(zonedDatetimeLocalValue(initialEnd, timeZone));
  const [peopleNeeded, setPeopleNeeded] = useState(String(shift?.peopleNeeded ?? 1));
  const [notify, setNotify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onShift = shift ? shift.coverage.filled : 0;
  const zone = formatTimeZoneName(initialStart, timeZone);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const startsAt = zonedInputToIso(start, timeZone);
    const endsAt = zonedInputToIso(end, timeZone);
    if (!startsAt || !endsAt) {
      setError("Enter a start and end time.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const values = { title, role, place, description, startsAt, endsAt, peopleNeeded: Number(peopleNeeded) };
      const result = shift
        ? await updateCrewShift({ organisationSlug, eventId, shiftId: shift.id, shift: values, notify: notify && onShift > 0 })
        : await createCrewShift({ organisationSlug, eventId, shift: values });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const notified = shift && result.data && "notified" in result.data ? result.data.notified : 0;
      onSaved(
        shift
          ? notified > 0
            ? `${title.trim()} saved. ${notified === 1 ? "1 crew member is" : `${notified} crew members are`} being emailed.`
            : `${title.trim()} saved`
          : `${title.trim()} added`,
      );
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent size="md">
        <form className="flex min-h-0 flex-col" onSubmit={submit} aria-busy={busy || undefined}>
          <DialogHeader
            title={editing ? `Edit ${shift.title}` : "Add shift"}
            description={`Times are in the event's time zone (${zone}). Crew see the shift's title, role, place, time and details on their crew ticket.`}
          />
          <DialogBody className="flex flex-col gap-4">
            {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
            <Field label="Title" required helperText="For example: Registration desk, morning">
              <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={SHIFT_LIMITS.title} autoComplete="off" disabled={busy} autoFocus />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Role" optional helperText="The board groups shifts by role">
                <Input value={role} onChange={(e) => setRole(e.target.value)} maxLength={SHIFT_LIMITS.role} list={rolesId} autoComplete="off" disabled={busy} />
              </Field>
              <Field label="Place" optional>
                <Input value={place} onChange={(e) => setPlace(e.target.value)} maxLength={SHIFT_LIMITS.place} autoComplete="off" disabled={busy} />
              </Field>
              <Field label="Starts" required>
                <Input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} disabled={busy} />
              </Field>
              <Field label="Ends" required>
                <Input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} disabled={busy} />
              </Field>
              <Field label="People needed" required helperText={`1 to ${MAX_PEOPLE_NEEDED}`}>
                <Input type="number" inputMode="numeric" min={1} max={MAX_PEOPLE_NEEDED} step={1} value={peopleNeeded} onChange={(e) => setPeopleNeeded(e.target.value)} disabled={busy} />
              </Field>
            </div>
            <datalist id={rolesId}>
              {roles.map((value) => <option key={value} value={value} />)}
            </datalist>
            <Field label="Details" optional helperText={`${description.length}/${SHIFT_LIMITS.description}. What to bring, who to report to.`}>
              <Textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={SHIFT_LIMITS.description} rows={3} disabled={busy} />
            </Field>
            {editing && onShift > 0 ? (
              <CheckboxField
                checked={notify}
                onCheckedChange={(value) => setNotify(value === true)}
                disabled={busy}
                label={`Email the ${onShift === 1 ? "crew member" : `${onShift} crew members`} on this shift about the change`}
                description="Only sent when the title, role, place, time or details change. Their crew ticket always shows the latest shift."
              />
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy}>{editing ? "Save shift" : "Add shift"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
