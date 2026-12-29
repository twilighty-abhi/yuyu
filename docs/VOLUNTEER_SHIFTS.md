# Volunteer shifts

[Documentation index](README.md) · [Event crew](CREW.md)

Volunteer shifts build on the [event crew](CREW.md): organisers plan who on
the crew works when and where, crew see their shifts on their crew ticket
(and, when allowed, sign up for open ones), the check-in desk checks crew in
to their current shift, and the organiser gets coverage, clash warnings,
meals per day and an hours report. Roadmap item 6.1. This page is the design
contract; [Features](FEATURES.md#volunteer-shifts) summarises the behaviour
and the [help centre](/help/guests/volunteer-shifts) explains it to organisers.

Nothing changes for an event until someone adds a shift: the Crew shifts tab
at the desk, My shifts on crew tickets and the shift emails all depend on it.

## Scope

- One-off events only, like crew: a shift belongs to an `Event`, and only
  that event's crew members can be put on it. Series and occurrences have no
  shifts, and a series grant can never carry `MANAGE_VOLUNTEERS`.
- Shifts are about the crew. Guests never see shifts, and attendee
  registrations, capacity and entry check-in are never changed by them.
- Free events only: there is no pay, rate or cost anywhere.

## Data model

| Model / field | Meaning |
| --- | --- |
| `CrewShift` | `title` (1–120), `role` (≤120, groups the board), `place` (≤160), `description` (≤1000, plain text), `startsAt`, `endsAt`, `peopleNeeded` (1–500). CHECKs: `endsAt > startsAt` and at most 24 hours later; `peopleNeeded` 1..500. Cascades with the event. At most 500 per event (checked under the `Event` row lock). |
| `CrewShiftAssignment` | `shiftId`, `crewMemberId`, `eventId`, `status` (`ASSIGNED`, `SIGNED_UP`, `CANCELLED`), `checkedInAt`, `checkedOutAt`, `hoursOverrideMinutes` (0–1440), `removedByOrganiserAt` (set when an organiser took the person off). Unique per (shift, crew member). CHECKs: a check-out needs a check-in and is not before it; the override is 0..1440; only a `CANCELLED` row can be marked as removed by an organiser. |
| `Event.crewShiftSignupEnabled` | Crew may sign up for open shifts from their crew ticket. Default `false`. |
| `EventPermission.MANAGE_VOLUNTEERS` | The new co-organiser grant (below). |

Both foreign keys of `CrewShiftAssignment` carry `eventId`
(`(shiftId, eventId) → CrewShift(id, eventId)` and
`(crewMemberId, eventId) → EventCrewMember(id, eventId)`), so a shift and a
crew member of different events can never be paired, whatever the
application does. Removing a crew member (or their crew ticket) deletes
their assignments; deleting a shift deletes its assignments.

`CANCELLED` rows stay, so the board shows who was taken off (by an
organiser, `removedByOrganiserAt` set) and who withdrew (themselves); they
never count towards coverage, clashes, meals or hours. Assigning someone
again revives the row with its times and removal cleared. Crew can't sign
back up for a shift an organiser took them off, and it is left out of their
Open shifts, so a removal is never undone from the crew ticket.

## Permissions

| Action | Who |
| --- | --- |
| Guests → Shifts: board, add/edit/delete shifts, assign and take off crew, check in/out and set hours from the board, the sign-up switch, **Send shift schedule**, the hours CSV | Organisation owners and admins, or a co-organiser with `MANAGE_VOLUNTEERS` on the event |
| Check-in desk → **Crew shifts**: scan or search crew, check in, check out, undo a check-in just made, on a shift happening now | Owners and admins, or `CHECK_IN` on the event (the desk's own rule) |
| Crew ticket → **My shifts**: sign up for an open shift, withdraw a shift they signed up for | The crew ticket's holder (the ticket token is the capability); an account-linked crew ticket also needs that account signed in |

Grants are exact: `MANAGE_REGISTRATIONS` does not manage shifts and
`MANAGE_VOLUNTEERS` does not manage the guest list. Adding, editing and
removing crew members stays in Guests → Crew with `MANAGE_REGISTRATIONS`,
because it issues tickets and can turn a guest's registration into a crew
ticket (see [Decisions](DECISIONS.md), 2026-12-25). A volunteer coordinator
with only `MANAGE_VOLUNTEERS` sees crew names, emails and crew roles in the
assign list and the hours CSV, and food preferences only as grouped counts.

Every core in `lib/core/crewShifts.ts` resolves the event inside the
organisation named by the caller and re-scopes every shift, assignment and
crew member id to that event, so ids from another event or tenant are "not
found". An event outside the organisation, or one the caller cannot open at
all, answers "Event not found."; a member without the grant gets "You do not
have permission…". The hours CSV answers every refusal with the same empty
`404`.

`MANAGE_VOLUNTEERS` is web-only for now, like `JUDGE`: the mobile API leaves
it out of `GET /me` collaborations, and a grant made only of web-only
permissions opens no mobile organiser route.

## The board (Guests → Shifts)

- Shifts grouped by the local day they start on (event time zone), then by
  role (blank roles last as "Other shifts"), each in start order, with a day
  filter when there is more than one day.
- **Coverage** on each shift: "4 of 6" (short), "6 of 6" (full) or
  "7 of 6" (over). Organisers may assign more people than a shift needs.
- **Clash warnings**: an active assignment that overlaps another active
  assignment of the same crew member is marked "Clash" on both shifts and in
  the assign list ("Clashes"). Back-to-back shifts do not clash. Organisers
  may still double-book; crew signing themselves up are refused.
- **Meals per day**: one meal for each crew member with an active shift
  starting that day, however many shifts they work, with food preferences
  grouped as on Guests → Crew.
- **Hours**: per crew member, scheduled hours (the sum of their active
  shifts) and recorded hours. A shift's recorded hours are the organiser's
  override when set, otherwise check-in to check-out; checked in but never
  checked out counts until the shift's scheduled end (or now, while it is
  running). **CSV** downloads the same report
  (`GET /api/exports/events/:eventId/crew-hours`; name, email, crew role,
  shifts, scheduled hours, recorded hours, shifts with recorded hours; every
  cell spreadsheet-safe; audited as `EVENT_CREW_HOURS_EXPORTED` with the row
  count).
- Shift times must fall within the event, or up to three days before
  (set-up) or after (pack-down) it.

## Crew ticket: My shifts

A confirmed crew ticket (`/ticket/:token`) shows **My shifts**: the holder's
active shifts with time, place, role, details and their shift check-in. When
the organiser turns on **Crew can sign up for open shifts**, it also lists
**Open shifts**: shifts that have not started and still need people, with the
places left. Only shift details are shown, never who else is on a shift.

- **Sign up** locks the crew member row (`FOR NO KEY UPDATE`, which never
  blocks an organiser's insert), then the shift row (`FOR UPDATE`), and
  refuses when the shift has started, has all the people it needs, or
  overlaps one of the person's own active shifts. Concurrent sign-ups for the
  last place, and one person's concurrent sign-ups for two overlapping
  shifts, each succeed exactly once (`tests/integration/crew-shifts.db.test.ts`).
- **Withdraw** works only for a shift the person signed up for themselves,
  before it starts and before any check-in, while the event is not
  cancelled. It does not need the sign-up switch: turning sign-up off stops
  new sign-ups, not withdrawals. Shifts an organiser assigned stay
  put: the ticket asks them to contact the organisers.
- Both are rate limited per client address and per ticket (`action` bucket,
  the ticket fingerprinted) and audited (`EVENT_CREW_SHIFT_SIGNED_UP`,
  `EVENT_CREW_SHIFT_WITHDRAWN`, shift id only).

## Check-in desk: Crew shifts mode

Events with at least one shift get a **Crew shifts** tab beside Entry and the
check-in lists (`…/check-in?mode=shifts`). Scanning a crew ticket (or picking
a crew member from search) does, in order:

1. a running shift they are checked in to and not out of: shows it with
   **Check out**;
2. a shift that is running, or starts within the hour, with no check-in:
   checks them in to it (the earliest);
3. a shift they never checked out of that ended within four hours: shows it
   with **Check out**;
4. otherwise nothing changes, and the desk names their next shift.

Guest tickets are refused ("not a crew ticket"), as are tickets of other
events, without naming anyone. Shift mode never changes entry check-in, and
entry check-in never changes shifts. Desk scans use the per-operator
`checkinUser` limit and are audited (`EVENT_CREW_SHIFT_CHECKED_IN` with
`surface: "desk"`). Check-in and check-out are conditional updates, so a
repeated scan keeps the first time; a check-out is never recorded before its
check-in.

The desk changes only a shift happening now (`deskMayChangeShiftAttendance`
in `lib/crewShifts.ts`, checked by `setShiftAttendance` for
`surface: "desk"`): check in from an hour before the shift starts until it
ends, check out while it runs or up to four hours after it, and **Undo** a
check-in within ten minutes of it, before a check-out. Anything else from
the desk (undoing an older check-in, undoing a check-out) is refused with
"The check-in desk can only check crew in or out of a shift happening now.
Ask a volunteer coordinator to change it from the Shifts board." The board
(`MANAGE_VOLUNTEERS`) corrects check-ins, check-outs and hours at any time.

## Emails

Both are sent only because an organiser asked, never automatically:

- **Send shift schedule** queues one `crew-shift-schedule` email to every
  crew member with an active shift that has not ended (after a confirmation
  that names how many). It is in `BULK_OUTBOX_KINDS`. Crew whose schedule
  from an earlier press is still `PENDING` or `PROCESSING` are skipped (the
  presses serialise on the event row) and the result names how many; the
  event as a whole may send it 3 times an hour (`crewShiftScheduleEvent`),
  whoever presses.
- **Shift changed**: saving a shift with **Email the crew on this shift**
  ticked queues one `crew-shift-change` email per active assignment, only
  when the title, role, place, time or details changed and the shift has not
  ended. A change to the people needed sends nothing.

Payloads hold the address and ids only. At delivery the worker
(`lib/crewShiftEmails.ts`) reads the shifts as they are then, and drops the
message when the crew member, shift or assignment is gone or cancelled, the
crew member's address changed, the event was cancelled, the shift is over, or
the message's organisation is not the event's. The email links the crew
ticket (a bearer link read at delivery, never stored in the payload, only as
a whole `href` and as text). Both kinds have organisation email templates
(group **Crew**, Standard and Short presets; values `{{shifts}}` /
`{{shift}}`, `{{changes}}`, `{{ticketUrl}}`) and are listed in
`OUTBOX_KINDS_ADDED_AFTER_1_1`. The `crewShiftEmail` rate limit (20 an hour
per organiser and address) covers both. Both are `event_messages`
([Email preferences](EMAIL_PREFERENCES.md)): a crew member who opted out of
the event's or the organisation's emails is dropped at delivery, and the
rest get the `List-Unsubscribe` headers and an unsubscribe footer (templates
may place `{{unsubscribeUrl}}`).

## Personal data

`CrewShift` holds no personal data. `CrewShiftAssignment` is personal through
its crew member and times ([Personal data registry](PERSONAL_DATA.md)): not
in the personal export (the organiser's rota, like the crew card; the crew
ticket itself is exported as a registration), kept when the crew member is
anonymised (the times and hours then name no one), deleted with the crew
member, and kept for the event's lifetime.

## Audit

`EVENT_CREW_SHIFT_CREATED`, `_UPDATED` (with the changed fields and how many
were emailed), `_DELETED`, `_ASSIGNED` (count added, count clashing),
`_UNASSIGNED`, `_CHECKED_IN`, `_CHECKED_OUT`, `_CHECK_IN_UNDONE`,
`_CHECK_OUT_UNDONE` (each with the surface), `_HOURS_SET` (minutes),
`_SIGNUP_CHANGED`, `_SCHEDULE_SENT` (recipient count), `_SIGNED_UP`,
`_WITHDRAWN` and `EVENT_CREW_HOURS_EXPORTED`. Never names, emails or ticket
tokens.

## Later

Volunteer certificates with an `{{hours}}` merge tag, shifts in the mobile
API, and per-day shift check-in summaries are not part of this release.

## Code and tests

Pure rules: `lib/crewShifts.ts`. Core: `lib/core/crewShifts.ts`. Actions:
`app/actions/crew-shifts.ts`. Emails: `lib/crewShiftEmails.ts`,
`lib/email/crewShifts.ts`. UI: `components/event-dashboard/panels/GuestsShifts.tsx`,
`components/event-dashboard/shifts/*`, `components/checkin/ShiftCheckInDesk.tsx`,
`components/ticket/TicketCrewShifts.tsx`. Tests: `tests/unit/crew-shifts.test.ts`,
`tests/integration/crew-shifts.db.test.ts`, `tests/e2e/volunteer-shifts.spec.ts`.
