import type { ListCheckInResultData, ListLookupRow } from "@/lib/core/checkinLists";
import type { CheckInDeskLists, DeskRoomSession, RoomCheckInResultData } from "@/lib/core/sessionCheckIn";
import type { ListRosterPage } from "@/lib/eventDashboard/checkInLists";
import { checkInListsDtoSchema, listCheckInResultSchema, listGuestSchema, listLookupDtoSchema, listRosterDtoSchema } from "@/lib/mobile/schemas";

/*
 * Mobile DTOs for check-in lists and room mode (contract 1.9.0,
 * docs/SESSION_CHECK_IN.md). Every field is copied explicitly and parsed
 * through a strict schema, so nothing the core adds later (a ticket token, a
 * pass code) can reach the app by accident.
 */

const roomSession = (session: DeskRoomSession | null) =>
  session ? { listId: session.listId, sessionId: session.sessionId, title: session.title, startDateTime: session.start, endDateTime: session.end, opensAt: session.opens } : null;

export function toCheckInListsDto(data: CheckInDeskLists) {
  return checkInListsDtoSchema.parse({
    generatedAt: data.generatedAt,
    lists: data.lists.map((list) => ({
      id: list.id,
      name: list.name,
      requiresEntryCheckIn: list.requiresEntryCheckIn,
      eventDay: list.eventDay,
      collected: list.collected,
      eligible: list.eligible,
      session: list.session
        ? { id: list.session.id, trackId: list.session.trackId, trackName: list.session.trackName, startDateTime: list.session.start, endDateTime: list.session.end }
        : null,
    })),
    rooms: data.rooms.map((room) => ({ id: room.id, name: room.name, current: roomSession(room.current), next: roomSession(room.next) })),
  });
}

export function toListCheckInResult(data: ListCheckInResultData | RoomCheckInResultData) {
  const room = "sessionId" in data ? data : null;
  return listCheckInResultSchema.parse({
    listId: data.listId,
    listName: data.listName,
    rsvpId: data.rsvpId,
    displayName: data.displayName,
    email: data.email,
    status: data.status,
    alreadyCheckedIn: data.alreadyCheckedIn,
    checkedInAt: data.checkedInAt,
    entryCheckedInAt: data.entryCheckedInAt,
    message: data.message,
    ...(room ? { session: { id: room.sessionId, title: room.sessionTitle } } : {}),
  });
}

const toListGuest = (row: ListLookupRow) => ({
  rsvpId: row.rsvpId,
  displayName: row.displayName,
  email: row.email,
  status: row.status,
  entryCheckedInAt: row.entryCheckedInAt,
  listCheckedInAt: row.listCheckedInAt,
});

export function toListLookupDto(rows: readonly ListLookupRow[]) {
  return listLookupDtoSchema.parse({ rows: rows.map((row) => listGuestSchema.parse(toListGuest(row))) });
}

export function toListRosterDto(page: ListRosterPage) {
  return listRosterDtoSchema.parse({
    guests: page.rows.map((row) => ({ ...toListGuest(row), eligible: row.eligible })),
    nextCursor: page.nextCursor,
    counts: page.counts ? { all: page.counts.all, collected: page.counts.collected, notCollected: page.counts.notCollected } : null,
  });
}
