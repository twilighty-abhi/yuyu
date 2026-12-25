"use client";

import { useCallback, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AtSign, Download, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, EmptyState } from "@/components/ui/display";
import { Dropdown, SearchInput } from "@/components/ui/field";
import { cn } from "@/lib/cn";
import type { AttendeeRow } from "@/components/attendees/types";
import { namesList, onlyThisPersonOption as onlyThis, rowInFamily } from "@/components/attendees/familyText";
import { ManualRsvpDialog } from "@/components/attendees/ManualRsvpDialog";
import { EditRsvpDialog } from "@/components/attendees/EditRsvpDialog";
import type { RegistrationFieldRow } from "@/components/registration/EventRegistrationFormEditor";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { deleteRsvp, restoreRsvp } from "@/app/actions/rsvp-admin";
import { approveRsvp, promoteFromWaitlist, reacceptRsvp, rejectRsvp } from "@/app/actions/rsvp-lifecycle";
import { undoCheckIn } from "@/app/actions/checkin";
import { GuestRow, type GuestRowActions } from "@/components/event-dashboard/guests/GuestRow";
import { useEventTabs } from "@/components/event-dashboard/EventDashboardTabs";
import { MoveToTeamDialog } from "@/components/event-dashboard/guests/MoveToTeamDialog";
import { AttendanceLinkDialog } from "@/components/event-dashboard/guests/AttendanceLinkDialog";
import {
  GUEST_FILTERS,
  guestDisplayName,
  type GuestKindFilter,
  type GuestStatusFilter,
  type GuestTeamFilter,
} from "@/components/event-dashboard/guests/guestList";
import { useDebouncedValue, useServerPages, type ServerPageResult } from "@/components/event-dashboard/guests/useServerPages";
import { loadAttendeesPage } from "@/app/actions/guest-list";
import { ATTENDEE_ATTENDANCE_FILTERS, attendeeViewSearchParams, GROUP_ANSWER_PATTERN, groupAnswerParam, type AttendeeAttendanceFilter } from "@/lib/attendeeListQuery";
import { ATTENDANCE_STATE_LABELS } from "@/lib/attendanceCheck";
import { showingLabel } from "@/lib/keysetCursor";
import type { AttendeeAttendanceCounts, AttendeeFilterCounts, AttendeesPage } from "@/lib/eventDashboard/attendees";
import { viewParam, type SavedViewDto, type ViewParams } from "@/lib/savedViews";
import { SavedViewsMenu } from "@/components/event-dashboard/views/SavedViewsMenu";
import { useInitialViewParams, useSyncViewToUrl } from "@/components/event-dashboard/views/useViewUrl";
import { HelpLink } from "@/components/help/HelpLink";

const SEARCH_DELAY_MS = 300;

const NO_COUNTS: AttendeeFilterCounts = { all: 0, going: 0, waitlist: 0, approve: 0, declined: 0, checkedIn: 0, notCheckedIn: 0 };

/** `day`: per-day check-in events only (docs/DAILY_CHECK_IN.md); the day the checked-in chips count. */
type View = { status: GuestStatusFilter; kind: GuestKindFilter; team: GuestTeamFilter; attendance: AttendeeAttendanceFilter; query: string; day?: string; answer?: string };

/** An event group's choice question, for the answer filter (docs/EVENT_GROUPS.md). */
export type GroupChoiceQuestion = { id: string; label: string; options: string[] };
type Meta = { counts: AttendeeFilterCounts; total: number; matching: number; attendanceCounts: AttendeeAttendanceCounts | null };

const FILTER_DOTS: Record<GuestStatusFilter, string> = {
  all: "bg-ink",
  going: "bg-success-fg",
  waitlist: "bg-warning-fg",
  approve: "bg-warning-fg",
  declined: "bg-danger-fg",
  checkedIn: "bg-accent",
  notCheckedIn: "bg-ink-muted",
};

type ActionResult = { ok: true } | { ok: false; error: string };

/**
 * Guests · People. The list is paged, filtered and searched on the server
 * (`loadAttendeesPage`), so every registration can be found. The chip counts
 * always cover the whole event, whatever the search or dropdowns; "Load more"
 * appends the next page.
 *
 * Whose registrations the list shows. A one-off event gets the full toolset;
 * a series date (RSVPs keyed by `eventInstanceId`) only gets the actions that
 * accept an instance id, so manual add, the CSV/email exports and undo
 * check-in are hidden there.
 */
export type GuestListTarget =
  | { kind: "event"; eventId: string; eventTitle: string }
  | { kind: "instance"; instanceId: string; seriesId: string };

export function GuestsPeople({
  organisationSlug,
  target,
  title = "Guests",
  timeZone,
  now,
  initialPage,
  registrationFields,
  teamMode = false,
  canUndoCheckIn = true,
  canShareAttendanceLink = false,
  canExport = false,
  savedViews,
  groupChoiceQuestions = [],
}: {
  organisationSlug: string;
  target: GuestListTarget;
  title?: string;
  timeZone: string;
  /** Server render time (ISO) so relative labels match between server and client. */
  now: string;
  /** The first page of the unfiltered list, with its counts. */
  initialPage: AttendeesPage;
  registrationFields: RegistrationFieldRow[];
  /** TEAM event: show each guest's team, the In a team / Solo filter, route status changes to Teams, and offer Move to team. */
  teamMode?: boolean;
  /** Undo check-in is a CHECK_IN operation, separate from managing registrations. */
  canUndoCheckIn?: boolean;
  /** Owners and admins of a one-off event that has not started: "Share attendance link" (re-checked on the server). */
  canShareAttendanceLink?: boolean;
  /** `exports.attendees` or the event's MANAGE_REGISTRATIONS grant: the CSV and email downloads (re-checked by each route). */
  canExport?: boolean;
  /** Saved views for this list (event dashboard only); omitted on a series date. */
  savedViews?: SavedViewDto[];
  /** Events in an event group: the group's choice questions, for the answer filter. */
  groupChoiceQuestions?: GroupChoiceQuestion[];
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [manualRsvpOpen, setManualRsvpOpen] = useState(false);
  // Filters live in the address bar (saved views): a link reopens the same view.
  const fromUrl = useInitialViewParams("GUESTS_PEOPLE");
  const [status, setStatus] = useState<GuestStatusFilter>(viewParam(fromUrl, "status") as GuestStatusFilter);
  const [kind, setKind] = useState<GuestKindFilter>(viewParam(fromUrl, "kind") as GuestKindFilter);
  const [team, setTeam] = useState<GuestTeamFilter>(viewParam(fromUrl, "team") as GuestTeamFilter);
  const [attendance, setAttendance] = useState<AttendeeAttendanceFilter>(viewParam(fromUrl, "attendance") as AttendeeAttendanceFilter);
  // Per-day check-in events: "" means any day (the whole-event "checked in").
  const checkInDays = initialPage.checkInDays ?? null;
  const [day, setDay] = useState(viewParam(fromUrl, "day"));
  const [answer, setAnswer] = useState(viewParam(fromUrl, "answer"));
  // Only a well-formed `<fieldId>|<option>` is a filter; anything else (an old link) means any answer.
  const answerFilter = target.kind === "event" && groupChoiceQuestions.length > 0 && GROUP_ANSWER_PATTERN.test(answer) ? answer : "";
  const { openTab } = useEventTabs();
  const [query, setQuery] = useState(viewParam(fromUrl, "q"));
  const [pending, startTransition] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editGuest, setEditGuest] = useState<AttendeeRow | null>(null);
  const [removeGuest, setRemoveGuest] = useState<AttendeeRow | null>(null);
  // Removing a parent removes the children registered with them (the server requires the confirmation).
  const removeChildren = removeGuest?.family?.children ?? [];
  const removeName = removeGuest?.user?.name ?? removeGuest?.guestName ?? removeGuest?.guestEmail ?? "this attendee";
  const inFamily = (guest: AttendeeRow, options?: { onlyThisPerson?: boolean }) => !options?.onlyThisPerson && rowInFamily(guest);
  const [undoGuest, setUndoGuest] = useState<AttendeeRow | null>(null);
  const [moveGuest, setMoveGuest] = useState<AttendeeRow | null>(null);
  const [linkGuest, setLinkGuest] = useState<AttendeeRow | null>(null);

  const eventId = target.kind === "event" ? target.eventId : undefined;
  const scope = target.kind === "event" ? { eventId: target.eventId } : { eventInstanceId: target.instanceId };

  const searchedQuery = useDebouncedValue(query.trim(), SEARCH_DELAY_MS);
  const viewParams = useMemo(() => {
    const params: ViewParams = {};
    if (status !== "all") params.status = status;
    if (kind !== "all") params.kind = kind;
    if (teamMode && team !== "all") params.team = team;
    if (target.kind === "event" && attendance !== "all") params.attendance = attendance;
    if (checkInDays && day) params.day = day;
    if (answerFilter) params.answer = answerFilter;
    if (searchedQuery) params.q = searchedQuery;
    return params;
  }, [status, kind, team, teamMode, attendance, target.kind, checkInDays, day, answerFilter, searchedQuery]);
  useSyncViewToUrl("GUESTS_PEOPLE", viewParams);
  const applyView = useCallback((params: ViewParams) => {
    setStatus(viewParam(params, "status") as GuestStatusFilter);
    setKind(viewParam(params, "kind") as GuestKindFilter);
    setTeam(viewParam(params, "team") as GuestTeamFilter);
    setAttendance(viewParam(params, "attendance") as AttendeeAttendanceFilter);
    setDay(viewParam(params, "day"));
    setAnswer(viewParam(params, "answer"));
    setQuery(viewParam(params, "q"));
  }, []);
  // Series dates are never asked to confirm attendance, so the filter applies to one-off events only.
  const attendanceFilter: AttendeeAttendanceFilter = target.kind === "event" ? attendance : "all";
  const view: View = useMemo(
    () => ({ status, kind, team: teamMode ? team : "all", attendance: attendanceFilter, query: searchedQuery, ...(checkInDays && day ? { day } : {}), ...(answerFilter ? { answer: answerFilter } : {}) }),
    [status, kind, team, teamMode, attendanceFilter, searchedQuery, checkInDays, day, answerFilter],
  );
  const viewKey = JSON.stringify(view);
  const isDefaultView = view.status === "all" && view.kind === "all" && view.team === "all" && view.attendance === "all" && !view.query && !view.day && !view.answer;
  const initial = useMemo(
    () => ({
      rows: initialPage.rows as AttendeeRow[],
      nextCursor: initialPage.nextCursor,
      meta: {
        counts: initialPage.counts ?? NO_COUNTS,
        total: initialPage.total ?? 0,
        matching: initialPage.matching ?? 0,
        attendanceCounts: initialPage.attendanceCounts ?? null,
      } as Meta,
    }),
    [initialPage],
  );
  const scopeIds = useMemo(() => (target.kind === "event" ? { eventId: target.eventId } : { eventInstanceId: target.instanceId }), [target]);
  const fetchPage = useCallback(
    async (current: View, cursor: string | null): Promise<ServerPageResult<AttendeeRow, Meta>> => {
      const res = await loadAttendeesPage({ organisationSlug, ...scopeIds, ...current, cursor });
      if (!res.ok || !res.data) return { ok: false, error: res.ok ? "Could not load guests." : res.error };
      const { rows, nextCursor, counts, total, matching, attendanceCounts } = res.data;
      return { ok: true, page: { rows, nextCursor, meta: counts && total != null && matching != null ? { counts, total, matching, attendanceCounts } : null } };
    },
    [organisationSlug, scopeIds],
  );
  const list = useServerPages<AttendeeRow, View, Meta>({ initial, view, viewKey, isDefaultView, delayMs: 0, fetchPage, keyOf: (row) => row.id });
  const { counts, total, matching, attendanceCounts } = list.meta;
  // Shown once someone has been asked (the server sends counts only then), or while a linked view selects it.
  const showAttendanceFilter = target.kind === "event" && (attendanceCounts != null || attendance !== "all");
  // Both exports carry the list's current filters and search, so they hold
  // every matching registration, not only the rows loaded here.
  const viewQuery = attendeeViewSearchParams(view);
  const emailExportHref = eventId && canExport ? `/api/exports/events/${eventId}/attendee-emails${viewQuery ? `?${viewQuery}` : ""}` : null;
  const csvExportHref = eventId && canExport ? `/api/exports/events/${eventId}/attendees${viewQuery ? `?${viewQuery}` : ""}` : null;

  function run<R extends ActionResult>(guest: AttendeeRow, action: () => Promise<R>, success: string | ((res: R & { ok: true }) => string)) {
    setBusyId(guest.id);
    startTransition(async () => {
      const res = await action();
      setBusyId(null);
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      showToast(typeof success === "string" ? success : success(res as R & { ok: true }), "success");
      router.refresh();
    });
  }

  const actions: GuestRowActions = {
    // Status actions on a parent or child act on the whole family unless `onlyThisPerson` (docs/FEATURES.md, "Registering children").
    approve: (guest, options) => run(guest, () => approveRsvp({ organisationSlug, rsvpId: guest.id, ...scope, ...onlyThis(options) }), inFamily(guest, options) ? "Family approved" : "Approved"),
    decline: (guest, options) => run(guest, () => rejectRsvp({ organisationSlug, rsvpId: guest.id, ...scope, ...onlyThis(options) }), inFamily(guest, options) ? "Family declined" : "Declined"),
    promote: (guest, options) => run(guest, () => promoteFromWaitlist({ organisationSlug, rsvpId: guest.id, ...scope, ...onlyThis(options) }), inFamily(guest, options) ? "Spots given to the family" : "Spot given"),
    reaccept: (guest, options) =>
      run(guest, () => reacceptRsvp({ organisationSlug, rsvpId: guest.id, ...scope, ...onlyThis(options) }), (res) =>
        res.data?.status === "WAITLISTED" ? "Re-accepted. The event is full, so they are on the waitlist." : "Re-accepted",
      ),
    copyTicket: async (guest) => {
      try {
        await navigator.clipboard.writeText(guest.ticketUrl);
        showToast("Ticket link copied", "success");
      } catch {
        showToast("Could not copy", "error");
      }
    },
    shareAttendanceLink: eventId && canShareAttendanceLink ? (guest) => setLinkGuest(guest) : undefined,
    edit: (guest) => setEditGuest(guest),
    undoCheckIn: eventId && canUndoCheckIn ? (guest) => setUndoGuest(guest) : undefined,
    remove: (guest) => setRemoveGuest(guest),
    openTeams: teamMode && target.kind === "event" ? () => openTab("guests", "teams") : undefined,
    // The dialog searches the event's teams on the server; the move itself is re-checked there.
    moveToTeam: teamMode && target.kind === "event" ? (guest) => setMoveGuest(guest) : undefined,
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <h2 className="text-h4 text-ink">{title}</h2>
          <HelpLink article="guests/guest-list" />
        </div>
        {target.kind === "event" ? (
          <div className="flex flex-wrap gap-2">
            {savedViews ? (
              <SavedViewsMenu
                surface="GUESTS_PEOPLE"
                scope={{ organisationSlug, eventId: target.eventId }}
                params={viewParams}
                onApply={applyView}
                initialViews={savedViews}
                teamMode={teamMode}
              />
            ) : null}
            {/* Downloads need exports.attendees or the event's MANAGE_REGISTRATIONS grant, not only the guest list. */}
            {canExport ? (
              <>
                {emailExportHref && matching > 0 ? (
                  <Button asChild variant="secondary" startIcon={<AtSign />}>
                    <a href={emailExportHref} title="Export emails for every guest matching these filters">Export emails</a>
                  </Button>
                ) : (
                  <Button variant="secondary" startIcon={<AtSign />} disabled title="No guests match these filters">
                    Export emails
                  </Button>
                )}
                {csvExportHref && matching > 0 ? (
                  <Button asChild variant="secondary" startIcon={<Download />}>
                    <a href={csvExportHref} title="Export every guest matching these filters, with their answers">Export CSV</a>
                  </Button>
                ) : (
                  <Button variant="secondary" startIcon={<Download />} disabled title="No guests match these filters">
                    Export CSV
                  </Button>
                )}
              </>
            ) : null}
            <Button variant="primary" startIcon={<Plus />} onClick={() => setManualRsvpOpen(true)}>
              Add guest
            </Button>
          </div>
        ) : null}
      </div>

      {total === 0 && list.rows.length === 0 ? (
        <EmptyState mood="sleepy" title="No guests yet.">
          Registrations appear here as people sign up.{eventId ? " You can also add a guest yourself." : null}
        </EmptyState>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2.5">
            <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-1.5">
              {GUEST_FILTERS.map(({ value, label }) => {
                const on = status === value;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setStatus(value)}
                    className={cn(
                      "inline-flex min-h-[38px] items-center gap-2 rounded-full border px-3.5 text-sm font-semibold transition-colors",
                      on ? "border-primary bg-primary text-on-primary" : "border-line-strong bg-canvas text-ink hover:bg-subtle",
                    )}
                  >
                    <span aria-hidden className={cn("size-2 rounded-full", value === "all" && on ? "bg-on-primary" : FILTER_DOTS[value])} />
                    {label}
                    <span className="opacity-75">{counts[value]}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex w-full min-w-0 flex-wrap gap-2 sm:ml-auto sm:w-auto xl:flex-nowrap">
              <div className="min-w-0 flex-1 sm:w-[160px] sm:flex-none">
                <label htmlFor="guest-kind" className="sr-only">Registration type</label>
                <Dropdown id="guest-kind" value={kind} onChange={(event) => setKind(event.target.value as GuestKindFilter)} className="py-2 sm:text-sm">
                  <option value="all">Everyone</option>
                  <option value="guests">Guests only</option>
                  <option value="users">Signed-in users</option>
                </Dropdown>
              </div>
              {checkInDays ? (
                <div className="min-w-0 flex-1 sm:w-[170px] sm:flex-none">
                  <label htmlFor="guest-day" className="sr-only">Check-in day</label>
                  <Dropdown id="guest-day" value={day} onChange={(event) => setDay(event.target.value)} className="py-2 sm:text-sm">
                    <option value="">Checked in: any day</option>
                    {checkInDays.map((option) => (
                      <option key={option.date} value={option.date}>
                        {`Checked in: ${option.label}`}
                      </option>
                    ))}
                  </Dropdown>
                </div>
              ) : null}
              {showAttendanceFilter ? (
                <div className="min-w-0 flex-1 sm:w-[180px] sm:flex-none">
                  <label htmlFor="guest-attendance" className="sr-only">Attendance confirmation</label>
                  <Dropdown id="guest-attendance" value={attendance} onChange={(event) => setAttendance(event.target.value as AttendeeAttendanceFilter)} className="py-2 sm:text-sm">
                    {ATTENDEE_ATTENDANCE_FILTERS.map((value) => (
                      <option key={value} value={value}>
                        {value === "all" ? "Any attendance reply" : ATTENDANCE_STATE_LABELS[value]}
                        {attendanceCounts && value !== "all" ? ` (${attendanceCounts[value]})` : ""}
                      </option>
                    ))}
                  </Dropdown>
                </div>
              ) : null}
              {target.kind === "event" && groupChoiceQuestions.length > 0 ? (
                <div className="min-w-0 flex-1 sm:w-[200px] sm:flex-none">
                  <label htmlFor="guest-answer" className="sr-only">Answer to a group question</label>
                  <Dropdown id="guest-answer" value={answer} onChange={(event) => setAnswer(event.target.value)} className="py-2 sm:text-sm">
                    <option value="">Any answer</option>
                    {groupChoiceQuestions.map((question) => (
                      <optgroup key={question.id} label={question.label}>
                        {question.options.map((option) => (
                          <option key={option} value={groupAnswerParam(question.id, option)}>
                            {option}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </Dropdown>
                </div>
              ) : null}
              {teamMode ? (
                <div className="min-w-0 flex-1 sm:w-[140px] sm:flex-none">
                  <label htmlFor="guest-team" className="sr-only">Team</label>
                  <Dropdown id="guest-team" value={team} onChange={(event) => setTeam(event.target.value as GuestTeamFilter)} className="py-2 sm:text-sm">
                    <option value="all">Teams and solo</option>
                    <option value="team">In a team</option>
                    <option value="solo">Solo</option>
                  </Dropdown>
                </div>
              ) : null}
              <div className="w-full min-w-0 sm:w-[260px]">
                <label htmlFor="guest-search" className="sr-only">Search guests by name or email</label>
                <SearchInput
                  id="guest-search"
                  placeholder={teamMode ? "Search name, email or team" : "Search name or email"}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onClear={() => setQuery("")}
                  autoComplete="off"
                  className="py-2 sm:text-sm"
                />
              </div>
            </div>
          </div>

          {list.error ? <Callout tone="danger" role="alert">{list.error}</Callout> : null}

          {list.loading === "replace" ? (
            <p role="status" className="text-body-ui text-ink-muted">Loading guests…</p>
          ) : list.rows.length === 0 ? (
            <EmptyState>{view.query ? "No guests match that search." : "No guests in this view."}</EmptyState>
          ) : (
            <ul id={list.listId} aria-label="Guests" aria-busy={list.loading != null} className="flex flex-col gap-2">
              {list.rows.map((guest) => (
                <GuestRow key={guest.id} guest={guest} timeZone={timeZone} now={now} busy={pending && busyId === guest.id} disabled={pending} actions={actions} />
              ))}
            </ul>
          )}

          {list.rows.length > 0 && list.loading !== "replace" ? (
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-ink-secondary">
              <span aria-live="polite">{showingLabel(list.rows.length, Math.max(matching, list.rows.length), matching === 1 ? "guest" : "guests")}</span>
              {list.nextCursor ? (
                <Button size="sm" variant="secondary" loading={list.loading === "more"} loadingLabel="Loading…" onClick={() => void list.loadMore()}>
                  Load more guests
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {manualRsvpOpen && eventId ? <ManualRsvpDialog organisationSlug={organisationSlug} eventId={eventId} fields={registrationFields} onClose={() => setManualRsvpOpen(false)} onAdded={() => router.refresh()} /> : null}

      {moveGuest && eventId ? (
        <MoveToTeamDialog
          organisationSlug={organisationSlug}
          eventId={eventId}
          person={{ rsvpId: moveGuest.id, name: guestDisplayName(moveGuest), teamId: moveGuest.team?.id ?? null }}
          onClose={() => setMoveGuest(null)}
          onMoved={() => router.refresh()}
        />
      ) : null}

      {linkGuest && eventId ? (
        <AttendanceLinkDialog
          organisationSlug={organisationSlug}
          eventId={eventId}
          guest={{ rsvpId: linkGuest.id, name: guestDisplayName(linkGuest), state: linkGuest.attendance?.state ?? null }}
          onClose={(created) => {
            setLinkGuest(null);
            // The guest's badge now reads "No reply" (or keeps their answer).
            if (created) router.refresh();
          }}
        />
      ) : null}

      {editGuest ? (
        <EditRsvpDialog
          organisationSlug={organisationSlug}
          {...scope}
          attendee={editGuest}
          fields={registrationFields}
          onClose={() => setEditGuest(null)}
          onUpdated={() => router.refresh()}
        />
      ) : null}

      <ConfirmationDialog
        open={Boolean(undoGuest)}
        title="Undo check-in?"
        message={`Mark ${undoGuest ? guestDisplayName(undoGuest) : "this guest"} as not checked in?`}
        confirmLabel="Undo check-in"
        destructive={false}
        loading={pending}
        onCancel={() => setUndoGuest(null)}
        onConfirm={() => {
          if (!undoGuest || !eventId) return;
          const guest = undoGuest;
          setUndoGuest(null);
          run(guest, () => undoCheckIn({ organisationSlug, eventId, rsvpId: guest.id }), "Check-in undone");
        }}
      />

      <ConfirmationDialog
        open={Boolean(removeGuest)}
        title={removeChildren.length > 0 ? "Remove family" : "Remove Attendee"}
        message={
          removeChildren.length > 0
            ? `Removing ${removeName} also removes ${namesList(removeChildren.map((child) => child.name))}, registered with them. Remove all ${removeChildren.length + 1} registrations?`
            : `Are you sure you want to remove ${removeName}'s RSVP registration?`
        }
        confirmLabel="Remove"
        loading={pending}
        onCancel={() => setRemoveGuest(null)}
        onConfirm={() => {
          if (!removeGuest) return;
          const guest = removeGuest;
          setRemoveGuest(null);
          startTransition(async () => {
            const res = await deleteRsvp({ organisationSlug, rsvpId: guest.id, ...scope, ...(guest.family?.children.length ? { withChildren: true } : {}) });
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            showToast(
              guest.family?.children.length ? "Family removed" : "Attendee removed",
              "success",
              {
                label: "Undo",
                onClick: () => {
                  startTransition(async () => {
                    const restored = await restoreRsvp({ organisationSlug, undoId: res.data!.undoId });
                    if (restored.ok) {
                      showToast(restored.data?.restoredWithoutParent ? "Attendee restored. Their parent is no longer registered, so they are on their own." : "Attendee restored", "success");
                      router.refresh();
                    } else {
                      showToast(restored.error, "error");
                    }
                  });
                },
              },
              10000,
            );
            router.refresh();
          });
        }}
      />
    </div>
  );
}
