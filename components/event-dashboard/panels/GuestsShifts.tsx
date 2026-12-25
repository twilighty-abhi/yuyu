"use client";

import { useMemo, useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CalendarClock, Download, Mail, MapPin, MoreHorizontal, Pencil, Plus, Trash2, UserPlus, Utensils } from "lucide-react";
import {
  deleteCrewShift,
  removeCrewShiftAssignment,
  sendCrewShiftSchedule,
  setCrewShiftAttendance,
  setCrewShiftHours,
  setCrewShiftSignup,
} from "@/app/actions/crew-shifts";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, IconButton } from "@/components/ui/button";
import { FilterChip, SwitchRow } from "@/components/ui/choice";
import { Callout, Card, CardHeader, Chip, EmptyState, type ChipTone } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/field";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { AssignCrewDialog } from "@/components/event-dashboard/shifts/AssignCrewDialog";
import { ShiftDialog } from "@/components/event-dashboard/shifts/ShiftDialog";
import { formatCheckInDate } from "@/lib/checkInDays";
import { coverageLabel, formatHours, groupShiftsByDayAndRole, hoursToMinutes, isActiveStatus, type Coverage } from "@/lib/crewShifts";
import { formatTime, formatTimeRange } from "@/lib/format/datetime";
import type { BoardAssignment, BoardShift, ShiftBoard } from "@/lib/core/crewShifts";

type Result = { ok: true } | { ok: false; error: string };

const COVERAGE_TONE: Record<Coverage["state"], ChipTone> = { short: "warning", full: "success", over: "accent" };

/**
 * Guests → Shifts (docs/VOLUNTEER_SHIFTS.md): the volunteer shift board by
 * day and role, with coverage, clash warnings, shift check-in, meals per day
 * and the hours report. Every change goes through app/actions/crew-shifts.ts,
 * which re-checks MANAGE_VOLUNTEERS; this view only decides what to offer.
 */
export function GuestsShifts({
  organisationSlug,
  eventId,
  timeZone,
  now,
  eventStart,
  eventEnd,
  eventCancelled,
  board,
}: {
  organisationSlug: string;
  eventId: string;
  timeZone: string;
  now: string;
  eventStart: string;
  eventEnd: string;
  eventCancelled: boolean;
  board: ShiftBoard;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<BoardShift | "new" | null>(null);
  const [assigning, setAssigning] = useState<BoardShift | null>(null);
  const [deleting, setDeleting] = useState<BoardShift | null>(null);
  const [hoursFor, setHoursFor] = useState<{ shift: BoardShift; assignment: BoardAssignment } | null>(null);
  const [confirmSend, setConfirmSend] = useState(false);
  const [day, setDay] = useState<string>("all");
  const scope = { organisationSlug, eventId };
  const groups = useMemo(() => groupShiftsByDayAndRole(board.shifts, timeZone), [board.shifts, timeZone]);
  const visibleGroups = day === "all" ? groups : groups.filter((group) => group.day === day);
  const roles = useMemo(() => [...new Set(board.shifts.map((shift) => shift.role).filter(Boolean))].sort(), [board.shifts]);
  const shortShifts = board.shifts.filter((shift) => shift.coverage.state === "short").length;
  const clashCount = board.shifts.reduce((sum, shift) => sum + shift.assignments.filter((a) => a.clash && isActiveStatus(a.status)).length, 0);
  // A new shift starts at the event's start, or now if the event has begun.
  const defaultStart = new Date(Math.max(new Date(eventStart).getTime(), Math.min(new Date(now).getTime(), new Date(eventEnd).getTime()))).toISOString();

  function run(id: string, action: () => Promise<Result>, success?: string) {
    setBusyId(id);
    startTransition(async () => {
      const res = await action();
      setBusyId(null);
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      if (success) showToast(success, "success");
      router.refresh();
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-h4 text-ink">Volunteer shifts</h2>
          <p className="text-caption text-ink-muted">
            {board.shifts.length === 1 ? "1 shift" : `${board.shifts.length} shifts`}
            {shortShifts > 0 ? ` · ${shortShifts} still ${shortShifts === 1 ? "needs" : "need"} people` : ""}
            {clashCount > 0 ? ` · ${clashCount} double-booked` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" startIcon={<Mail />} disabled={pending || eventCancelled || board.crewWithShifts === 0} onClick={() => setConfirmSend(true)}>
            Send shift schedule
          </Button>
          <Button variant="primary" startIcon={<Plus />} onClick={() => setEditing("new")}>
            Add shift
          </Button>
        </div>
      </div>

      {board.crew.length === 0 ? (
        <Callout tone="info" role="status">
          There is no crew to put on shifts yet. Crew are added in Guests → Crew by someone who manages the guest list.
        </Callout>
      ) : null}

      <Card padding="sm">
        <SwitchRow
          label="Crew can sign up for open shifts"
          description="Crew see shifts that still need people on their crew ticket and can sign up, or withdraw before the shift starts. Shifts you assign stay put."
          checked={board.signupEnabled}
          disabled={pending}
          onCheckedChange={(enabled) => run("signup", () => setCrewShiftSignup({ ...scope, enabled }), enabled ? "Crew can now sign up for open shifts" : "Shift sign-up is off")}
        />
      </Card>

      {groups.length > 1 ? (
        <div role="group" aria-label="Show shifts for" className="flex flex-wrap gap-2">
          <FilterChip selected={day === "all"} onClick={() => setDay("all")}>All days</FilterChip>
          {groups.map((group) => (
            <FilterChip key={group.day} selected={day === group.day} onClick={() => setDay(group.day)}>{formatCheckInDate(group.day)}</FilterChip>
          ))}
        </div>
      ) : null}

      {board.shifts.length === 0 ? (
        <EmptyState mood="sleepy" title="No shifts yet." action={<Button variant="primary" startIcon={<Plus />} onClick={() => setEditing("new")}>Add shift</Button>}>
          Plan who does what and when: add shifts, put crew on them, and check crew in at the desk.
        </EmptyState>
      ) : (
        <div aria-busy={pending || undefined} className="flex flex-col gap-6">
          {visibleGroups.map((group) => (
            <section key={group.day} aria-labelledby={`shift-day-${group.day}`} className="flex flex-col gap-4">
              <h3 id={`shift-day-${group.day}`} className="text-title text-ink">{formatCheckInDate(group.day)}</h3>
              {group.roles.map((roleGroup) => (
                <div key={roleGroup.role || "__other"} className="flex flex-col gap-2.5">
                  <h4 className="text-overline text-ink-muted">{roleGroup.role || "Other shifts"}</h4>
                  <ul aria-label={`${roleGroup.role || "Other"} shifts on ${formatCheckInDate(group.day)}`} className="grid gap-3 lg:grid-cols-2">
                    {roleGroup.shifts.map((shift) => (
                      <ShiftCard
                        key={shift.id}
                        shift={shift}
                        timeZone={timeZone}
                        busy={pending && busyId?.startsWith(shift.id) === true}
                        disabled={pending}
                        onEdit={() => setEditing(shift)}
                        onAssign={() => setAssigning(shift)}
                        onDelete={() => setDeleting(shift)}
                        onAttendance={(assignment, action, label) => run(`${shift.id}:${assignment.id}`, () => setCrewShiftAttendance({ ...scope, assignmentId: assignment.id, action, surface: "board" }), label)}
                        onHours={(assignment) => setHoursFor({ shift, assignment })}
                        onRemove={(assignment) => run(`${shift.id}:${assignment.id}`, () => removeCrewShiftAssignment({ ...scope, assignmentId: assignment.id }), `${assignment.name} taken off ${shift.title}`)}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card as="section" aria-labelledby="shift-meals-title" className="min-w-0">
          <CardHeader
            title={<span id="shift-meals-title">Meals per day</span>}
            titleAs="h3"
            description="One meal for each crew member on a shift that day, however many shifts they work."
          />
          {board.meals.length === 0 ? (
            <p className="text-body-ui text-ink-muted">Appears once crew are on shifts.</p>
          ) : (
            <ul aria-label="Crew meals per day" className="flex flex-col gap-3">
              {board.meals.map((meal) => (
                <li key={meal.day} className="flex flex-col gap-1.5">
                  <p className="text-label text-ink">{formatCheckInDate(meal.day)} · {meal.people === 1 ? "1 crew member" : `${meal.people} crew`}</p>
                  <ul aria-label={`Food preferences on ${formatCheckInDate(meal.day)}`} className="flex flex-wrap gap-1.5">
                    {meal.food.map((entry) => (
                      <li key={entry.label} className="max-w-full">
                        <Chip size="sm" wrap tone={entry.label === "Not given" ? "outline" : "neutral"} icon={<Utensils />}>{entry.label} {entry.count}</Chip>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card as="section" aria-labelledby="shift-hours-title" className="min-w-0">
          <CardHeader
            title={<span id="shift-hours-title">Hours</span>}
            titleAs="h3"
            description="Scheduled hours add up each person's shifts. Recorded hours come from shift check-in and check-out, or the hours you set."
            action={
              board.hours.length > 0 ? (
                <Button asChild variant="secondary" size="sm">
                  <a href={`/api/exports/events/${encodeURIComponent(eventId)}/crew-hours`} download>
                    <Download aria-hidden className="size-4" />
                    CSV
                  </a>
                </Button>
              ) : undefined
            }
          />
          {board.hours.length === 0 ? (
            <p className="text-body-ui text-ink-muted">Appears once crew are on shifts.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[420px] text-left text-sm">
                <caption className="sr-only">Hours per crew member</caption>
                <thead className="text-caption text-ink-muted">
                  <tr>
                    <th scope="col" className="py-1.5 pr-3 font-semibold">Name</th>
                    <th scope="col" className="py-1.5 pr-3 text-right font-semibold">Shifts</th>
                    <th scope="col" className="py-1.5 pr-3 text-right font-semibold">Scheduled</th>
                    <th scope="col" className="py-1.5 text-right font-semibold">Recorded</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {board.hours.map((row) => (
                    <tr key={`${row.name}:${row.email}`}>
                      <td className="max-w-[14rem] truncate py-1.5 pr-3 font-semibold text-ink" title={row.name}>{row.name}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{row.shifts}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{formatHours(row.scheduledMinutes)} h</td>
                      <td className="py-1.5 text-right tabular-nums">{row.recordedShifts > 0 ? `${formatHours(row.recordedMinutes)} h` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <ConfirmationDialog
        open={confirmSend}
        title="Send the shift schedule?"
        message={`${board.crewWithShifts === 1 ? "1 crew member" : `${board.crewWithShifts} crew members`} with upcoming shifts will get an email listing their shifts, with a link to their crew ticket.`}
        confirmLabel="Send"
        destructive={false}
        loading={pending}
        onCancel={() => setConfirmSend(false)}
        onConfirm={() => {
          setConfirmSend(false);
          setBusyId("send");
          startTransition(async () => {
            const res = await sendCrewShiftSchedule(scope);
            setBusyId(null);
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            const queued = res.data?.queued ?? 0;
            const skipped = res.data?.skipped ?? 0;
            const people = (count: number) => (count === 1 ? "1 crew member" : `${count} crew members`);
            const waiting = skipped > 0 ? ` (${people(skipped)} skipped: an earlier schedule is still on its way)` : "";
            showToast(queued > 0 ? `Shift schedule on its way to ${people(queued)}${waiting}` : `Nothing new to send: ${people(skipped)} already have a schedule on its way`, "success");
          });
        }}
      />

      <ConfirmationDialog
        open={deleting != null}
        title="Delete this shift?"
        message={`${deleting?.title ?? "This shift"} and the crew on it will be removed. Crew are not emailed.`}
        confirmLabel="Delete shift"
        loading={pending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return;
          const shift = deleting;
          setDeleting(null);
          run(shift.id, () => deleteCrewShift({ ...scope, shiftId: shift.id }), `${shift.title} deleted`);
        }}
      />

      {editing ? (
        <ShiftDialog
          organisationSlug={organisationSlug}
          eventId={eventId}
          timeZone={timeZone}
          shift={editing === "new" ? null : editing}
          defaultStart={defaultStart}
          roles={roles}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            showToast(message, "success");
            router.refresh();
          }}
        />
      ) : null}

      {assigning ? (
        <AssignCrewDialog
          organisationSlug={organisationSlug}
          eventId={eventId}
          shift={assigning}
          shifts={board.shifts}
          crew={board.crew}
          onClose={() => setAssigning(null)}
          onSaved={(message) => {
            setAssigning(null);
            showToast(message, "success");
            router.refresh();
          }}
        />
      ) : null}

      {hoursFor ? (
        <HoursDialog
          name={hoursFor.assignment.name}
          shiftTitle={hoursFor.shift.title}
          current={hoursFor.assignment.hoursOverrideMinutes}
          onClose={() => setHoursFor(null)}
          onSave={async (minutes) => {
            const res = await setCrewShiftHours({ ...scope, assignmentId: hoursFor.assignment.id, minutes });
            if (!res.ok) return res.error;
            setHoursFor(null);
            showToast(minutes == null ? "Hours now come from check-in" : `Hours set for ${hoursFor.assignment.name}`, "success");
            router.refresh();
            return null;
          }}
        />
      ) : null}
    </div>
  );
}

type AttendanceAction = "checkIn" | "checkOut" | "undoCheckIn" | "undoCheckOut";

function ShiftCard({
  shift,
  timeZone,
  busy,
  disabled,
  onEdit,
  onAssign,
  onDelete,
  onAttendance,
  onHours,
  onRemove,
}: {
  shift: BoardShift;
  timeZone: string;
  busy: boolean;
  disabled: boolean;
  onEdit: () => void;
  onAssign: () => void;
  onDelete: () => void;
  onAttendance: (assignment: BoardAssignment, action: AttendanceAction, label: string) => void;
  onHours: (assignment: BoardAssignment) => void;
  onRemove: (assignment: BoardAssignment) => void;
}) {
  const active = shift.assignments.filter((assignment) => isActiveStatus(assignment.status));
  const cancelled = shift.assignments.filter((assignment) => !isActiveStatus(assignment.status));
  return (
    <li aria-busy={busy || undefined} className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-canvas p-4">
      <div className="flex min-w-0 items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="wrap-anywhere font-bold text-ink">{shift.title}</p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-ink-secondary">
            <span className="inline-flex items-center gap-1"><CalendarClock aria-hidden className="size-3.5" />{formatTimeRange(shift.startsAt, shift.endsAt, timeZone)}</span>
            {shift.place ? <span className="inline-flex min-w-0 items-center gap-1"><MapPin aria-hidden className="size-3.5 shrink-0" /><span className="truncate">{shift.place}</span></span> : null}
          </p>
        </div>
        <Chip size="sm" tone={COVERAGE_TONE[shift.coverage.state]}>
          <span className="sr-only">Coverage: </span>{coverageLabel(shift.coverage)}
        </Chip>
        <Menu>
          <MenuTrigger asChild>
            <IconButton size="sm" label={`More for ${shift.title}`} disabled={disabled}><MoreHorizontal /></IconButton>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem icon={<Pencil />} onSelect={onEdit}>Edit shift</MenuItem>
            <MenuItem icon={<Trash2 />} danger onSelect={onDelete}>Delete shift</MenuItem>
          </MenuContent>
        </Menu>
      </div>
      {shift.description ? <p className="line-clamp-3 whitespace-pre-line wrap-anywhere text-caption text-ink-muted">{shift.description}</p> : null}
      {active.length === 0 ? (
        <p className="text-caption text-ink-muted">Nobody on this shift yet.</p>
      ) : (
        <ul aria-label={`Crew on ${shift.title}`} className="flex flex-col divide-y divide-line">
          {active.map((assignment) => (
            <AssignmentRow key={assignment.id} assignment={assignment} timeZone={timeZone} disabled={disabled} onAttendance={onAttendance} onHours={onHours} onRemove={onRemove} />
          ))}
        </ul>
      )}
      {cancelled.some((assignment) => assignment.removedByOrganiser) ? (
        <p className="text-caption text-ink-muted">Taken off: {cancelled.filter((assignment) => assignment.removedByOrganiser).map((assignment) => assignment.name).join(", ")}</p>
      ) : null}
      {cancelled.some((assignment) => !assignment.removedByOrganiser) ? (
        <p className="text-caption text-ink-muted">Withdrew: {cancelled.filter((assignment) => !assignment.removedByOrganiser).map((assignment) => assignment.name).join(", ")}</p>
      ) : null}
      <div>
        <Button size="sm" variant="secondary" startIcon={<UserPlus />} onClick={onAssign} disabled={disabled}>Assign crew</Button>
      </div>
    </li>
  );
}

function AssignmentRow({
  assignment,
  timeZone,
  disabled,
  onAttendance,
  onHours,
  onRemove,
}: {
  assignment: BoardAssignment;
  timeZone: string;
  disabled: boolean;
  onAttendance: (assignment: BoardAssignment, action: AttendanceAction, label: string) => void;
  onHours: (assignment: BoardAssignment) => void;
  onRemove: (assignment: BoardAssignment) => void;
}) {
  const state = assignment.checkedOutAt
    ? `Out ${formatTime(assignment.checkedOutAt, timeZone)}`
    : assignment.checkedInAt
      ? `In ${formatTime(assignment.checkedInAt, timeZone)}`
      : null;
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-2 py-2">
      <span className="min-w-0 flex-1 truncate text-body-ui font-semibold text-ink" title={assignment.name}>{assignment.name}</span>
      {assignment.status === "SIGNED_UP" ? <Chip size="sm" tone="outline">Signed up</Chip> : null}
      {assignment.clash ? <Chip size="sm" tone="warning" icon={<AlertTriangle />}>Clash</Chip> : null}
      {state ? <Chip size="sm" tone={assignment.checkedOutAt ? "neutral" : "success"}>{state}</Chip> : null}
      {assignment.recordedMinutes != null ? (
        <span className="text-caption tabular-nums text-ink-muted">{formatHours(assignment.recordedMinutes)} h{assignment.hoursOverrideMinutes != null ? " (set)" : ""}</span>
      ) : null}
      <Menu>
        <MenuTrigger asChild>
          <IconButton size="sm" label={`Actions for ${assignment.name}`} disabled={disabled}><MoreHorizontal /></IconButton>
        </MenuTrigger>
        <MenuContent align="end">
          {!assignment.checkedInAt ? <MenuItem onSelect={() => onAttendance(assignment, "checkIn", `${assignment.name} checked in to the shift`)}>Check in</MenuItem> : null}
          {assignment.checkedInAt && !assignment.checkedOutAt ? <MenuItem onSelect={() => onAttendance(assignment, "checkOut", `${assignment.name} checked out of the shift`)}>Check out</MenuItem> : null}
          {assignment.checkedOutAt ? <MenuItem onSelect={() => onAttendance(assignment, "undoCheckOut", "Check-out undone")}>Undo check-out</MenuItem> : null}
          {assignment.checkedInAt ? <MenuItem onSelect={() => onAttendance(assignment, "undoCheckIn", "Shift check-in undone")}>Undo check-in</MenuItem> : null}
          <MenuItem onSelect={() => onHours(assignment)}>Set hours…</MenuItem>
          <MenuSeparator />
          <MenuItem danger icon={<Trash2 />} onSelect={() => onRemove(assignment)}>Take off shift</MenuItem>
        </MenuContent>
      </Menu>
    </li>
  );
}

function HoursDialog({ name, shiftTitle, current, onClose, onSave }: { name: string; shiftTitle: string; current: number | null; onClose: () => void; onSave: (minutes: number | null) => Promise<string | null> }) {
  const [value, setValue] = useState(current == null ? "" : formatHours(current));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const minutes = hoursToMinutes(value);
    if (minutes != null && (Number.isNaN(minutes) || minutes > 24 * 60)) {
      setError("Enter hours between 0 and 24, such as 3.5.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const message = await onSave(minutes);
      if (message) setError(message);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent size="sm">
        <form className="flex min-h-0 flex-col" onSubmit={submit} aria-busy={busy || undefined}>
          <DialogHeader title={`Hours for ${name}`} description={`On ${shiftTitle}. Leave empty to use the shift check-in and check-out times.`} />
          <DialogBody className="flex flex-col gap-3">
            {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
            <Field label="Hours" optional helperText="For example 3.5 for three and a half hours">
              <Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} autoFocus />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy}>Save hours</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
