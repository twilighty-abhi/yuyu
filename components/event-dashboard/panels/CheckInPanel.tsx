import Link from "next/link";
import { Download, IdCard, ListChecks, ScanLine } from "lucide-react";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadCheckInDesk } from "@/lib/eventDashboard/checkIn";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { cn } from "@/lib/cn";
import { doorsStatus, seatDots, stationAutoOffNotice, type DoorsTone } from "@/components/event-dashboard/check-in/doors";
import { DoorStationControls } from "@/components/event-dashboard/check-in/DoorStationControls";
import { DailyCheckInSettings } from "@/components/event-dashboard/check-in/DailyCheckInSettings";
import { WalkInSettings } from "@/components/event-dashboard/check-in/WalkInSettings";
import { DoorRegistrationLink } from "@/components/event-dashboard/check-in/DoorRegistrationLink";
import { prisma } from "@/lib/db";
import { DEFAULT_DOOR_OPENS_MINUTES, takesStandaloneWalkIns } from "@/lib/walkInRules";
import { dailyCheckInIneligibility, formatCheckInDate } from "@/lib/checkInDays";
import { NoPermission } from "./shared";
import { isCustomList, loadCheckInLists, type CheckInListView } from "@/lib/eventDashboard/checkInLists";
import { SessionCheckInSettings } from "@/components/event-dashboard/check-in/SessionCheckInSettings";
import { ManageCheckInListsDialog } from "@/components/checkin/ManageCheckInListsDialog";
import { HelpLink } from "@/components/help/HelpLink";

const DOORS_CHIP: Record<DoorsTone, string> = {
  upcoming: "bg-warning-bg text-warning-fg",
  live: "bg-success-bg text-success-fg",
  ended: "bg-muted text-ink-secondary",
  cancelled: "bg-danger-bg text-danger-fg",
};

const DOOR_RULES = [
  { dot: "bg-success-solid", title: "Going:", body: "scan and they are in." },
  { dot: "bg-warning-solid", title: "Waitlist:", body: "the desk asks before letting them in (Override)." },
  { dot: "bg-danger-solid", title: "Waiting for approval, declined, or a wrong ticket:", body: "blocked, with the reason shown." },
] as const;

const cardClass = "flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-canvas p-5";

export async function CheckInPanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, organisation, now } = ctx;
  const checkInHref = `/dashboard/${organisation.slug}/event/${event.id}/check-in`;
  if (!permissions.canCheckIn) {
    if (!permissions.canManageCheckInLists) return <NoPermission>You do not have permission to operate check-in.</NoPermission>;
    // EDIT_DETAILS co-organisers set up the lists; scanning stays with CHECK_IN.
    const lists = (await loadCheckInLists(event.id)).filter(isCustomList);
    return (
      <div className="flex flex-col gap-5">
        <CheckInSettingsCard ctx={ctx} />
        <CheckInListsCard organisationSlug={organisation.slug} eventId={event.id} lists={lists} checkInHref={null} canManage dailyCheckIn={event.dailyCheckIn} canManageStation={permissions.canManageCheckInStation} />
        <NoPermission>Checking guests in needs the check-in permission.</NoPermission>
      </div>
    );
  }

  const [desk, allLists] = await Promise.all([loadCheckInDesk(ctx), loadCheckInLists(event.id)]);
  // Session lists (docs/SESSION_CHECK_IN.md) live in the desk's session picker, not here.
  const lists = allLists.filter(isCustomList);
  const doors = doorsStatus({ start: event.startDateTime, end: event.endDateTime, timezone: event.timezone, now, cancelled: event.status === "CANCELLED" });
  const { seats, lit } = seatDots(desk.checkedIn, desk.confirmed);
  const autoOffNotice = stationAutoOffNotice({ pinSet: desk.stationPinSet, expired: desk.stationExpired, offAt: desk.stationAutoOffAt, end: event.endDateTime, timezone: event.timezone, now });

  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="checkin-desk-title" className="yy-dark-band flex flex-col gap-7 rounded-2xl bg-[var(--yy-inverse-surface)] p-6 text-ink sm:p-7 lg:flex-row lg:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <span className={cn("inline-flex items-center gap-2 self-start rounded-full px-3 py-1 text-overline", DOORS_CHIP[doors.tone])}>
            {doors.tone === "live" ? <span aria-hidden className="size-2 rounded-full bg-success-solid" /> : null}
            {doors.label}
          </span>
          <h2 id="checkin-desk-title" className="font-display text-[30px] font-extrabold leading-[1.05] tracking-[-0.02em] text-ink sm:text-[34px]">
            Check-in desk
          </h2>
          <p className="max-w-[560px] text-body-ui text-ink-secondary">
            Scan attendee QR codes from their ticket page, paste ticket URLs, or search by name. Works offline once the guest list is downloaded on that device.
          </p>
          <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap">
            <Button asChild variant="primary" size="lg" className="whitespace-normal">
              <Link href={checkInHref}>
                <ScanLine aria-hidden className="size-5" />
                Open check-in
              </Link>
            </Button>
            <Button asChild variant="secondary" size="lg" className="whitespace-normal bg-transparent text-center">
              <Link href={checkInHref}>
                <Download aria-hidden className="size-5" />
                Download guest list for offline
              </Link>
            </Button>
          </div>
        </div>
        <div className="flex w-full flex-col gap-3 lg:max-w-[320px]">
          <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <span className="font-display text-[48px] font-extrabold leading-none text-ink">{desk.checkedIn}</span>
            <span className="text-[17px] font-semibold text-ink-secondary">of {desk.confirmed} checked in</span>
          </p>
          <div aria-hidden className="grid w-full max-w-[340px] grid-cols-12 gap-1.5">
            {Array.from({ length: seats }, (_, index) => (
              <span key={index} className={cn("aspect-square rounded-full", index < lit ? "bg-brand-marigold" : "bg-brand-dot-off")} />
            ))}
          </div>
        </div>
      </section>

      <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
        <section aria-labelledby="checkin-station-title" className={cardClass}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1">
              <h2 id="checkin-station-title" className="text-h4 text-ink">Door station</h2>
              <HelpLink article="check-in/door-station" />
            </div>
            <Chip size="sm" tone={desk.stationEnabled ? "success" : "neutral"}>{desk.stationEnabled ? "On" : "Off"}</Chip>
          </div>
          <p className="text-sm text-ink-secondary">
            Volunteers without an account open the station link on a phone or tablet and enter the PIN. It permits online check-in only; roster and CSV exports stay in this dashboard.
          </p>
          {autoOffNotice ? <Callout tone="info">{autoOffNotice}</Callout> : null}
          {desk.stationEnabled && event.status !== "PUBLISHED" ? (
            <Callout tone="info">The station link works only while the event is published. Until then it looks like a page that doesn&apos;t exist.</Callout>
          ) : null}
          {desk.stationLocked ? (
            <Callout tone="warning">
              Too many wrong PINs may have locked the station for new devices, for up to an hour. Devices already open keep working.{" "}
              {desk.canManageStation ? "Change the PIN to reopen it now." : "An organisation admin can change the PIN to reopen it now."}
            </Callout>
          ) : null}
          {desk.canManageStation ? (
            <DoorStationControls organisationSlug={organisation.slug} eventId={event.id} stationUrl={desk.stationUrl} enabled={desk.stationEnabled} expired={desk.stationExpired} pinSet={desk.stationPinSet} />
          ) : (
            <p className="text-sm text-ink-muted">Only owners, admins and roles that manage every event can turn the station on, show its PIN, or change it.</p>
          )}
        </section>

        <section aria-labelledby="checkin-rules-title" className={cardClass}>
          <h2 id="checkin-rules-title" className="text-h4 text-ink">At the door</h2>
          <ul className="flex flex-col gap-2.5">
            {DOOR_RULES.map((rule) => (
              <li key={rule.title} className="flex gap-2.5 text-sm text-ink">
                <span aria-hidden className={cn("mt-[7px] size-2 shrink-0 rounded-full", rule.dot)} />
                <span>
                  <strong className="font-semibold">{rule.title}</strong> {rule.body}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <CheckInSettingsCard ctx={ctx} />

        <CheckInListsCard organisationSlug={organisation.slug} eventId={event.id} lists={lists} checkInHref={checkInHref} canManage={permissions.canManageCheckInLists} dailyCheckIn={event.dailyCheckIn} canManageStation={permissions.canManageCheckInStation} className="md:col-span-2 xl:col-span-3" />

        <section aria-labelledby="checkin-attendance-title" className={cn(cardClass, "md:col-span-2 xl:col-span-1")}>
          <h2 id="checkin-attendance-title" className="text-h4 text-ink">Attendance</h2>
          <p className="text-sm text-ink-secondary">
            Download who registered and who arrived, with check-in times. Print a name badge for any attendee from the check-in page.
          </p>
          <div className="flex flex-wrap gap-2">
            {desk.canExportAttendance ? (
              <Button asChild size="sm" variant="secondary">
                <a href={`/api/exports/events/${event.id}/attendees`}>
                  <Download aria-hidden className="size-4" />
                  Export attendance
                </a>
              </Button>
            ) : null}
            <Button asChild size="sm" variant="secondary">
              <Link href={checkInHref}>
                <IdCard aria-hidden className="size-4" />
                Print ID cards
              </Link>
            </Button>
          </div>
          {!desk.canExportAttendance ? <p className="text-caption text-ink-muted">Ask an organisation admin for the full attendance export.</p> : null}
        </section>
      </div>
    </div>
  );
}

/**
 * "Check-in settings": separate check-in for each day (docs/DAILY_CHECK_IN.md)
 * on events that run on several days, or that already have it on, and walk-in
 * entry: by pass scan in an event group (docs/EVENT_GROUPS.md), or at the desk
 * and through the door registration link for individual events outside a
 * group (docs/FEATURES.md, "On-the-spot registration"), and session
 * check-in (docs/SESSION_CHECK_IN.md). Shown to people who can edit the event.
 */
async function CheckInSettingsCard({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, organisation } = ctx;
  const ineligible = dailyCheckInIneligibility(event);
  const showDaily = !ineligible || event.dailyCheckIn;
  // Team events stay registration only.
  const standalone = !event.eventGroupId && event.registrationMode === "INDIVIDUAL";
  const showWalkIns = Boolean(event.eventGroupId) || standalone;
  if (!permissions.canManageCheckInLists) return null;
  const publishedSessions = event.sessions.filter((session) => session.visibility === "PUBLISHED").length;
  // Session check-in is offered once the event has a programme, or while it is on.
  const showSessions = publishedSessions > 0 || event.sessionCheckIn;
  if (!showDaily && !showWalkIns && !showSessions) return null;
  const door = standalone && takesStandaloneWalkIns(event) ? await prisma.eventDoorRegistration.findUnique({ where: { eventId: event.id }, select: { opensMinutesBefore: true, keyCreatedAt: true } }) : null;
  return (
    <section aria-labelledby="checkin-settings-title" className={cardClass}>
      <div className="flex items-center gap-1">
        <h2 id="checkin-settings-title" className="text-h4 text-ink">Check-in settings</h2>
        <HelpLink article={standalone ? "check-in/on-the-spot-registration" : showWalkIns ? "check-in/walk-ins" : showDaily ? "check-in/daily-check-in" : "check-in/session-check-in"} />
      </div>
      {showWalkIns ? (
        <WalkInSettings
          organisationSlug={organisation.slug}
          eventId={event.id}
          entryMode={event.entryMode}
          walkInPlaces={event.walkInPlaces}
          capacity={event.capacity}
          stationCanAdmitWalkIns={event.stationCanAdmitWalkIns}
          stationCanOverrideCapacity={event.stationCanOverrideCapacity}
          canManage={permissions.canManageCheckInStation}
          standalone={standalone}
        />
      ) : null}
      {standalone && takesStandaloneWalkIns(event) ? (
        <DoorRegistrationLink
          organisationSlug={organisation.slug}
          eventId={event.id}
          eventSlug={event.slug}
          on={door != null}
          opensMinutesBefore={door?.opensMinutesBefore ?? DEFAULT_DOOR_OPENS_MINUTES}
          keyCreatedAt={door?.keyCreatedAt.toISOString() ?? null}
          timeZone={event.timezone}
          canManage={permissions.canManageCheckInStation}
        />
      ) : null}
      {showDaily ? <DailyCheckInSettings organisationSlug={organisation.slug} eventId={event.id} enabled={event.dailyCheckIn} dayStartMinute={event.checkInDayStartMinute} ineligibleReason={ineligible} /> : null}
      {showSessions ? (
        <SessionCheckInSettings
          organisationSlug={organisation.slug}
          eventId={event.id}
          enabled={event.sessionCheckIn}
          stationEnabled={event.stationSessionCheckIn}
          publishedSessions={publishedSessions}
          canManageStation={permissions.canManageCheckInStation}
        />
      ) : null}
    </section>
  );
}

function CheckInListsCard({ organisationSlug, eventId, lists, checkInHref, canManage, dailyCheckIn = false, canManageStation = false, className }: {
  organisationSlug: string;
  eventId: string;
  lists: CheckInListView[];
  /** The event has per-day check-in: lists can be made one per day. */
  dailyCheckIn?: boolean;
  /** The desk link, or null when the viewer cannot scan. */
  checkInHref: string | null;
  canManage: boolean;
  /** Organisation `events.manage`: may allow lists at the door station. */
  canManageStation?: boolean;
  className?: string;
}) {
  const open = lists.filter((list) => !list.archived);
  return (
    <section aria-labelledby="checkin-lists-title" className={cn(cardClass, className)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <h2 id="checkin-lists-title" className="text-h4 text-ink">Check-in lists</h2>
          <HelpLink article="check-in/check-in-lists" />
        </div>
        {canManage ? <ManageCheckInListsDialog organisationSlug={organisationSlug} eventId={eventId} lists={lists} perDayAvailable={dailyCheckIn} canManageStation={canManageStation} /> : null}
      </div>
      <p className="text-sm text-ink-secondary">
        Track more than the door: swag, meals or workshops. Each list counts who has collected it, separately from entry check-in.
      </p>
      {open.length === 0 ? (
        <p className="text-sm text-ink-muted">{canManage ? "No lists yet. Add one with Manage lists." : "No lists yet. Organisers with page editing rights can add them."}</p>
      ) : (
        <ul aria-label="Check-in lists" className="flex flex-col divide-y divide-line">
          {open.map((list) => (
            <li key={list.id} className="flex flex-wrap items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold text-ink" title={list.name}>{list.name}</p>
                <p className="text-caption text-ink-muted">
                  <span className="font-semibold text-ink">{list.collected}</span> / {list.eligible} collected
                  {list.requiresEntryCheckIn ? " · after entry check-in" : ""}
                  {list.eventDay ? ` · ${formatCheckInDate(list.eventDay)} only` : ""}
                  {list.stationEnabled ? " · at the door station" : ""}
                </p>
              </div>
              {checkInHref ? (
                <Button asChild size="sm" variant="secondary">
                  <Link href={`${checkInHref}?list=${encodeURIComponent(list.id)}`} aria-label={`Open ${list.name} check-in`}>
                    <ListChecks aria-hidden className="size-4" />
                    Open
                  </Link>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
