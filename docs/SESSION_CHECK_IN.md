# Session check-in

[Documentation index](README.md)

Session check-in (roadmap 4.2) records who came to each programme session:
a talk, a workshop, a panel. It is built on [custom check-in lists](FEATURES.md#tickets-and-check-in)
rather than a new mechanism: every published session gets an ordinary list
with `CheckInList.sessionId` set, and the desk, room mode and the PIN door
station check guests into those lists. It is off by default; an event that
never turns it on sees no change.

This page is the design contract; [Features](FEATURES.md) summarises the
shipped behaviour. For running the doors, see the help article
[Session check-in](../content/help/check-in/session-check-in.mdx).

## Scope

- One-off events with a programme (`EventSession`), like custom lists.
- Signed-in desks (web and the Yuyu app, see [Mobile API](#mobile-api)) and
  the PIN door station.
- Not in this version: places per session, and offline list check-in.

## Data model

Migration `20270208180000_session_check_in` (additive; see its header for
the locks):

| Column | Meaning |
| --- | --- |
| `Event.sessionCheckIn` | "Track attendance at sessions". Off by default. |
| `Event.stationSessionCheckIn` | "Door station can check in to sessions" (room mode at the station). Off by default. |
| `CheckInList.sessionId` | The session a list tracks; nullable, unique, `ON DELETE CASCADE` from `EventSession`. Null for an organiser's own list. |
| `CheckInList.stationEnabled` | One of the organiser's own lists the station may use. CHECK `CheckInList_station_custom_only` keeps it false on session lists. |

- `CheckInList_eventId_active_name_key` (unique open names per event,
  ignoring case) now covers organisers' own lists only, because session
  titles repeat ("Lunch" on two days).
- The list source CHECKs accept `venue-station` for check-ins made at the PIN
  door station, as `CheckInEvent` already does.
- Session lists keep `sortOrder` 0 and sort by their session's time; they
  are not counted in the 30-list cap for organisers' lists. An event can
  track up to 500 sessions (`MAX_SESSION_CHECK_IN_LISTS`); earliest sessions
  first, and the switch says when some were left out.

## Keeping lists in step

`syncSessionCheckInLists` (`lib/core/sessionCheckIn.ts`) is the only writer
of session lists. Under the `Event` row lock (the same lock list creation
takes), it makes each session list match:

| Session | Switch on | Switch off |
| --- | --- | --- |
| Published, no list | create the list, **Only after entry check-in** on | nothing |
| Published, list | open (restore if archived), name = title | archive |
| Draft or hidden | archive | archive |
| Deleted | the list and its check-ins go with it (cascade) | same |

- The name is the session title cut to 60 characters (`sessionListName`).
- It runs when the switch changes and after `saveSession` (create, rename,
  publish, hide). A failed run after a programme change is logged without
  detail and caught up by the next change or switch.
- Archiving never deletes a check-in; restoring brings them back.
- Organisers never rename, archive, restore or reorder a session list by
  hand (`SESSION_LIST_MANAGED`). They may turn **Only after entry check-in**
  off or on for one session, on its desk.

## Room mode

In Yuyu a programme track is the room, stage or stream
([Decisions](DECISIONS.md), 2026-12-25), so room mode works on a track.
A device set to a room (`?room=<trackId>`) sends each scan to the session
running there now, worked out on the server from its clock and the
programme on every scan:

- A session's window runs from `ROOM_LEAD_MINUTES` (15) before its live
  start to its live end. Live times carry delays through the track as on
  the programme page (`lib/eventProgram.ts`), and a session that runs over
  stays open until it really ends, as on the "Now and next" screen.
- Only published sessions with an open list count. Delays are carried
  through all of a track's published sessions.
- When two windows overlap (the lead-in of the next session while the
  previous one finishes, or two sessions planned at once), the session that
  starts latest wins; ties go to the smaller session id (`pickRoomSession`).
- With nothing open, the scan is refused with `NO_SESSION` and the name of
  the next session.

## Door station

The PIN door station reaches only what an organisation admin
(`events.manage`) allowed: organisers' own lists with **At the door
station**, and the session running in a room when **Door station can check
in to sessions** is on. `POST /api/check-in/station/lists`:

- the same station proof, published-event and 7-day auto-off rules, generic
  `401`, same-origin JSON guard, and per-device `checkinStation` rate limit
  as `/api/check-in/station`;
- `checkIn` with a `listId` or a `trackId` and a scanned or typed ticket or
  pass code only, never an RSVP id, so the station cannot add people it
  found by name;
- `undo` with a `listId` and `rsvpId`, only on a list the station may use, and only a check-in a station made in the last 10 minutes (`source = venue-station`); any other answers 409 with the station's undo refusal;
- the waitlist Override only with the station's override switch;
- answers with the list, the guest's name (the station scanned their own
  code), the time and the session title; no email, ticket token or answers.

## Mobile API

Mobile contract 1.9.0 ([Mobile API](MOBILE_API.md#check-in-lists-and-rooms-contract-190))
brings lists and room mode to the Yuyu app, for people with `checkIn` (the
event's `CHECK_IN` access), through the same cores as the web desk:

- `GET …/check-in/lists` (`loadCheckInDeskListsForUser`): the organiser's
  own open lists in their order, then open lists of published sessions by
  live start, each with collected / eligible counts and, for a session list,
  its room and live times; and each room with tracked sessions, with the
  session open there when the response was made and the next one. Archived
  lists are left out, as on the web desk.
- `POST …/check-in/lists/:listId` (`checkInToListForUser`), `…/undo`,
  `…/lookup` and `…/guests`: one list, with every rule of the web list desk
  (entry first, waitlist Override, the duplicate answer, archived lists
  read-only).
- `POST …/check-in/rooms/:trackId` (`checkInToRoomForUser`): room mode. The
  app says only which room it is in; the server picks the session for every
  scan as above and names it in the result. Nothing open is `NO_SESSION`
  (409) with the next session's title.

Check-ins from the app are recorded as `mobile-scan` (a scanned or typed
code) or `mobile-manual` (a guest picked by search, and undo) on the list
record and its history, as the list sources already allowed; no new source
value or migration. Setting up lists, the session
switch and the station switches stay on the web. Responses carry names,
counts, times and the guest's email and status, never a ticket token or
pass code.

## Permissions

| Action | Who |
| --- | --- |
| Turn session check-in on or off | `events.manage`, or the event's `EDIT_DETAILS` grant (as managing lists) |
| **Only after entry check-in** on a session | the same |
| Station switches (sessions, a list at the station) | `events.manage` only |
| Check guests in to a session or room (web desk and Yuyu app) | `events.manage`, `guests.manage` or the event's `CHECK_IN` grant (as entry) |
| Session attendance on Analytics | `canViewAnalytics` |

## Analytics

**Session attendance** on the Analytics tab
(`lib/eventDashboard/sessionAttendance.ts`): per open session list, or
archived one with check-ins, the guests checked in; when personal agendas
are on for the event, also how many starred the session and how many of
those were checked in (declined registrations left out). Counts only.

Session lists stay out of the **Check-in lists** cards, **How the door ran**
and **Live now**, which describe organisers' own lists. The attendee export
adds a `Session: <title>` column per session list after the organisers'
lists, in programme order (a repeated title gets " (2)").

## Personal data

No new table and no new personal field. Session list check-ins are
`CheckInListRecord` and `CheckInListEvent` rows, already in the
[personal data registry](PERSONAL_DATA.md) and treated like any list
check-in: left out of the personal export as the event's own records, kept
with an anonymised registration, deleted with a deleted registration, and
an actor cleared when a staff account is deleted. Station check-ins have no
actor. `CheckInList` itself stays non-personal (an organiser's list, now
possibly named after a session).
