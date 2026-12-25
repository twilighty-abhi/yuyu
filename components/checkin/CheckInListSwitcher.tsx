import { NavTabs } from "@/components/ui/tabs";
import { ManageCheckInListsDialog, type ManagedCheckInList } from "@/components/checkin/ManageCheckInListsDialog";
import { SessionDeskPicker } from "@/components/checkin/SessionDeskPicker";
import type { SessionListGroup } from "@/lib/sessionCheckIn";

/*
 * "Entry" (the venue door, unchanged) plus the event's open custom check-in
 * lists, as link tabs so each list has its own address (`?list=<id>`). Events
 * with volunteer shifts add "Crew shifts" (`?mode=shifts`, docs/VOLUNTEER_SHIFTS.md).
 * Events tracking sessions add the session picker and room mode
 * (docs/SESSION_CHECK_IN.md), since a programme can have dozens of sessions.
 */
export function CheckInListSwitcher({ deskPath, lists, selectedId, manage, shifts, sessions }: {
  deskPath: string;
  lists: Array<{ id: string; name: string; collected: number; eligible: number }>;
  selectedId: string | null;
  manage: { organisationSlug: string; eventId: string; lists: ManagedCheckInList[]; perDayAvailable?: boolean; canManageStation?: boolean } | null;
  /** The Crew shifts tab, when the event has shifts; `active` while it is open. */
  shifts?: { active: boolean } | null;
  /** Session lists grouped by room, and the rooms for room mode; absent when the event tracks no sessions. */
  sessions?: { groups: SessionListGroup[]; rooms: Array<{ id: string; name: string }>; selectedListId: string | null; selectedRoomId: string | null; timeZone: string } | null;
}) {
  const sessionActive = Boolean(sessions?.selectedListId || sessions?.selectedRoomId);
  return (
    <div className="flex flex-col gap-3">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 flex-1">
        <NavTabs
          label="Check-in list"
          items={[
            { href: deskPath, label: "Entry", active: selectedId === null && !shifts?.active && !sessionActive },
            ...lists.map((list) => ({
              href: `${deskPath}?list=${encodeURIComponent(list.id)}`,
              label: (
                <span className="inline-flex max-w-[16rem] items-baseline gap-1.5" title={list.name}>
                  <span className="min-w-0 truncate">{list.name}</span>
                  <span className="shrink-0 text-caption font-semibold text-ink-muted">
                    {list.collected}/{list.eligible}
                  </span>
                </span>
              ),
              active: selectedId === list.id,
            })),
            ...(shifts ? [{ href: `${deskPath}?mode=shifts`, label: "Crew shifts", active: shifts.active }] : []),
          ]}
        />
      </div>
      {manage ? (
        <div className="shrink-0">
          <ManageCheckInListsDialog organisationSlug={manage.organisationSlug} eventId={manage.eventId} lists={manage.lists} perDayAvailable={manage.perDayAvailable} canManageStation={manage.canManageStation} />
        </div>
      ) : null}
    </div>
    {sessions && (sessions.groups.length > 0 || sessions.rooms.length > 0) ? (
      <SessionDeskPicker deskPath={deskPath} groups={sessions.groups} rooms={sessions.rooms} selectedListId={sessions.selectedListId} selectedRoomId={sessions.selectedRoomId} timeZone={sessions.timeZone} />
    ) : null}
    </div>
  );
}
