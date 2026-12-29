# Separate check-in for each day

[Documentation index](README.md)

An event that runs over several days can check people in once **per day**
instead of once for the whole event: someone who came on Day 1 is scanned
again at the door on Day 2, and each day keeps its own count, history and
undo. It suits a weekend conference, a three-day fest or a two-evening
festival. The setting is off by default; single-day events, and multi-day
events that leave it off, check in exactly as before.

This page is the design contract; [Features](FEATURES.md) summarises the
shipped behaviour. For running the doors, see the help article
[Separate check-in for each day](../content/help/check-in/daily-check-in.mdx).

## Scope

- One-off events only (`Event`); recurring series occurrences already have
  one date each.
- Entry check-in only. Custom check-in lists are separate (each list can be
  tied to one day; see [Check-in lists](#check-in-lists)).
- Works with event-group passes: a pass QR resolves to the person's
  registration on the event being scanned ([Event groups](EVENT_GROUPS.md#scanning)),
  then the day rules below apply. Each event in a group decides for itself
  whether it checks in per day.

## Data model

Migration `20261225000000_daily_check_in` (additive):

| Model / field | Meaning |
| --- | --- |
| `Event.dailyCheckIn` | The setting, default `false`. |
| `Event.checkInDayStartMinute` | When a new check-in day starts, in minutes after local midnight in the event's time zone. Default 240 (04:00); the `Event_check_in_day_start_range` CHECK keeps it in 0–720 (00:00 to 12:00). |
| `RsvpDayCheckIn` | One entry check-in for one registration on one day: `eventId`, `rsvpId`, `day` (a `DATE`), `checkedInAt`, `actorUserId` (set null when the user is deleted), `source`. Unique on (`rsvpId`, `day`), so a person can't be checked in twice on the same day; cascades from `Event` and `RSVP`. The `RsvpDayCheckIn_known_source` CHECK allows the entry sources plus `enable-backfill`. |
| `CheckInEvent.day` | Nullable. The day a check-in or undo applied to; `NULL` for whole-event check-ins, which is every row written before this feature and every row on events without the setting. |
| `CheckInList.eventDay` | Nullable. Ties a custom check-in list to one event day. |

`RSVP.checkedInAt` keeps its meaning of "has come in": on a per-day event it
is the time of the earliest day check-in still on record, set when the first
day row is created and recalculated when a day is undone (`NULL` when none
are left). Everything that reads it (the cancel guard, team rules, broadcasts,
dashboards, certificates, older apps) keeps working unchanged. "Checked in
today" is never stored on the registration, so nothing resets overnight.

## Days

`lib/checkInDays.ts` works out the days; it has no server imports, so the
offline client uses the same rules.

- **Operating day.** A calendar date in the event's time zone that begins at
  `checkInDayStartMinute`. With the default 04:00, someone scanned at 01:30
  after an evening session counts for the evening before. Days come from
  wall-clock parts, never from adding 24 hours, so clock changes can't shift
  them (`operatingDayOf`).
- **The event's days** run from Day 1, the local calendar date the event
  starts on, to the operating day just before the end (`eventCheckInDays`),
  each labelled like "Day 2 · Sun 7 Mar". At most 31 (`MAX_CHECK_IN_DAYS`).
  An event that starts before the day-start time (02:00 with the default
  04:00, or 09:00 with days starting at 10:00) gets no phantom Day 1 on the
  previous date: early scans that day clamp to Day 1.
- **Eligibility.** The setting can be turned on only when the event has 2 to
  31 days (`dailyCheckInIneligibility`): "The event runs on one day." or "The
  event runs on more than 31 days." An event that crosses midnight once, such
  as 18:00 to 02:00, is still one day with the default day start.
- **Today.** `currentCheckInDay` clamps to the event: before Day 1 counts as
  Day 1, so early arrivals work, and after the last day counts as the last
  day.
- **Choosing a day.** `resolveCheckInDay(event, requestedDay)` returns `null`
  for events without the setting (whole-event check-in), today when no day is
  requested, and refuses a day the event doesn't have ("Pick a day of this
  event.").
- **No future days.** A check-in for a day after today's operating day is
  refused ("You can't check in for a future day."): on the desk and mobile
  against the current time, and in offline sync against the item's scan
  time. Viewing, searching and undoing a day are not limited.

## Check-in and undo

`commitCheckInProjection` and `commitUndoCheckInProjection`
(`lib/checkInMutations.ts`) take an optional `day`. Without it they behave
exactly as before.

- **Check in for a day.** In one transaction: lock the registration row and
  re-check its status, insert the day row (`ON CONFLICT DO NOTHING`), and only
  when a row was inserted move `RSVP.checkedInAt` to the earliest day and
  write a `CheckInEvent` with the day. Two devices scanning the same person on
  the same day queue on the row lock: exactly one gets "Checked in", the other
  "Already checked in" with that day's time. Day 1 and Day 2 are independent.
- **Undo a day.** Lock the registration, delete that day's row, recalculate
  `RSVP.checkedInAt` from the days left, and write a `CheckInEvent` undo with
  the day. Undoing Day 2 never touches Day 1.
- **After commit only.** The live ticket update and the `checkin.created` /
  `checkin.undone` webhooks are published after the transaction commits, and
  only for a real change.
- **Inside another transaction.** `commitCheckInProjectionTx` and
  `commitUndoCheckInProjectionTx` run inside a caller's transaction and return
  an `afterCommit()` callback to call once it has committed.
- **Settings re-checked in the commit.** The day is resolved before the
  transaction, so both commits first read the event's per-day setting, dates,
  time zone and day start under `FOR KEY SHARE`. Turning the setting on or
  off and editing the event take the same Event row `FOR UPDATE` (every
  writer of these columns does, explicitly), so a scan that
  raced them either commits first (and the change then sees its row) or
  waits and finds the mode or day no longer fits. It then writes nothing and
  returns `settings-changed`, shown as "Check-in settings changed. Try
  again." on the desk, the station, the mobile API (409 `CONFLICT`) and as a
  failed offline sync item that stays queued. `FOR KEY SHARE` does not
  conflict with the `FOR NO KEY UPDATE` an event-group booking holds while it
  counts places, so a door scan never waits for a booking.
- **Webhook day.** The `day` on `checkin.created` / `checkin.undone` is fixed
  at commit time from the locked event, so a later setting or date change
  can't drop or renumber it.

## The setting

**Check-in → Check-in settings → Separate check-in for each day**, with
**New day starts at**. Changing it needs the event's **Edit details** grant
(owners and admins always have it); `setDailyCheckInForUser` in
`lib/core/checkInDays.ts` runs under the `Event` row lock and is audited as
`EVENT_DAILY_CHECK_IN_UPDATED` (enabled, day start, number backfilled).

- **Turning it on** is allowed only for eligible events. If people already
  checked in, each existing check-in is copied to the day it happened
  (`source = enable-backfill`); nothing else changes.
- **Turning it off** is allowed only while nobody has a check-in after Day 1
  ("People have checked in on later days, so separate check-in for each day
  can't be turned off."). The Day 1 rows are then removed, since
  `RSVP.checkedInAt` already holds that time.
- **Changing the day start** is refused if an existing day check-in would
  fall outside the new days.
- **Editing the event.** In `updateEvent`, under the same lock
  (`eventDayCheckInGuard`): a change of dates or time zone that would leave a
  day check-in outside the event's days is refused ("People have already
  checked in on days this change would remove. …"). So is one that would
  remove a day an active (not archived) check-in list is tied to ("A
  check-in list is tied to a day this change would remove. …"). If an edit
  makes the event a single day and nobody has a day check-in, the setting is
  switched off with the edit.

## Surfaces

### Check-in desk

The desk and organiser lookup take an optional `day` (a `YYYY-MM-DD` in the
desk URL as `?day=`). **Checking in for** with an **Event day** picker sits
above the scanner: it defaults to today, each device remembers its last
choice for the event only until the operating day changes (a choice of today
isn't stored, and a `?day=` link doesn't stick past its day), and a warning
stays up while the desk is on a day that isn't today. Results name the day ("Checked in · Day 2 · Sun 7 Mar"),
"Already checked in" refers to that day only, and the counts show the chosen
day plus **Any day**. **Recent check-ins** and **Undo** work per day; undoing
a day with no check-in says "This attendee is not checked in on {day}."

### Door station

The PIN station never accepts a day from the browser: a request that sends
one is refused with 400, and the server always uses today's operating day
(clamped to the event's days), so a public device can't back-date or
pre-date entry. Its results and stats are for today. It undoes only today's
check-in, and only one a station made in the last 10 minutes (the day row's
`source` and `checkedInAt`).

### Offline

The offline roster carries the event's days, the roster's own day and each
person's check-in per day; each row's `checkedInAt` is that day's check-in,
so an older app only blocks same-day repeats. A queued check-in keeps the
day the desk was on when it was scanned; an older queued item without one
gets its day from its scan time when it syncs. Duplicates are removed per
person and day. A roster saved before the event's check-in changed asks for
the roster to be downloaded again before going offline. A queued check-in
scanned before a later undo of the same person and day (in `CheckInEvent`)
is not applied: it comes back in `failed` with "This check-in was undone
after it was scanned offline…" and is also in `completedMutationIds`, so
the web desk drops it from its queue and shows the reason (the mobile route
leaves it out of `completedMutationIds`, so the apps keep it with the
reason). The scan time is the device's clock: one a few minutes fast can let
a replay through that was scanned just before an undo, and a slow one can
refuse a real scan made just after an undo.

### Check-in lists

`CheckInList.eventDay` ties a list to one day. **Create one for each day**
in **Manage lists** makes "Lunch · Day 1", "Lunch · Day 2" and so on. On a
per-day event, **Only after entry check-in** means entry on the list's day,
or on today for a list without a day.

### Mobile API

Contract 1.1.0 ([Mobile API](MOBILE_API.md)): an optional `day` in
check-in, preview, undo, lookup and sync requests (old apps send none and
get today), the check-in day in results, per-day stats, the event's days on
the organiser event, and guests' per-day check-ins.

### Live ticket

For per-day events, the ticket status and live-event routes report today's
check-in and add `day` and `days` (each day's date, number and check-in
time). Other events return exactly what they did before. Channels stay keyed
by registration id.

### Reports, exports and APIs

- The post-event report keeps "checked in" as everyone who came on any day
  and adds a count per day.
- The attendee CSV keeps **Checked In At** (first entry) and adds one column
  per day, `Check-in: Day 2 (2027-03-07)`. **Checked In At** stays a UTC ISO
  time, byte-for-byte as before; the day columns are in the event's time zone
  with its offset (`2027-03-07T09:30:00+05:30`), so each matches the day it
  names. A custom list whose name would repeat a day column's header is
  exported as `Check-in: … (list)`.
- The machine API attendee list (with attendance) and the personal data
  export include per-day check-ins for per-day events.
- **Guests → People** can filter checked in or not checked in for one day
  (`day=` in the URL and in saved views); a day the event no longer has is
  ignored.

### Webhooks

`checkin.created` and `checkin.undone` gain `day` (date and number) for
per-day events only; other events' payloads are unchanged
([Webhooks](WEBHOOKS.md)).

### Walk-ins

A walk-in at an event group's event (docs/EVENT_GROUPS.md, "Walk-in entry")
is checked in for the desk's chosen day or the station's today, with the
same future-day refusal, inside the transaction that creates it. Undoing a
walk-in's day removes the walk-in registration only when no other day's
check-in is left.

### Undo snapshots

Deleting a registration or a team keeps its day check-ins in the undo
snapshot. Restoring checks them against the event as it is now: only days
the per-day event still has come back; a check-in left with no day (the
dates moved, or the event switched to per-day after the delete) gets one row
for the day its time falls on (`enable-backfill`); `RSVP.checkedInAt` becomes
the earliest kept day. An event without per-day check-in gets no day rows and
keeps the whole-event check-in.

## Status

Built on `feat/daily-check-in`: the days library, the schema, day-aware
check-in and undo, the setting and the `updateEvent` guard, and every
surface above.

## Security

- Every day query is scoped by the event id from the authorised context (a
  check-in grant or a station proof). The day row takes its `eventId` from
  the registration row itself.
- A requested day is a strict `YYYY-MM-DD` that must be one of the event's
  days. The door station never accepts a day from the client.
- Offline check-ins stay inside the event's operating window, so nothing can
  be back-dated outside the event.
- Days are dates of an event the caller can already see; they are not
  personal data. Realtime channels stay keyed by registration id and never
  carry ticket tokens.
- A scan on any day takes the registration's check-in code, or the ticket
  token of a QR issued earlier
  ([Ticket check-in codes](SECURITY.md#ticket-check-in-codes)); the day
  never changes which codes are accepted.

## Testing

- Unit: `check-in-days` (operating days, clock changes, midnight-crossing
  events, day start, the 31-day cap, clamping, invalid time zones),
  `check-in-day-picker` (remembered days, labels, day-start choices, day
  inputs, per-day list names), `offline-daily-check-in` (stale rosters,
  today in the event's zone, per-day queue de-duplication, old queue items),
  and `daily-check-in-surfaces` (webhook payloads, ticket state, the guest
  day filter).
- PostgreSQL: `daily-check-in.db.test.ts` (two devices on the same day, Day 1
  and Day 2, undo races, unchanged rows without the setting, the setting's
  rules and the `updateEvent` guard), `daily-check-in-desk.db.test.ts` (desk
  check-in, picked days, lookup, Recent and undo per day, and the station
  never taking a day), `daily-check-in-mobile.db.test.ts` (per-day roster and
  sync, the mobile fields), and `daily-check-in-surfaces.db.test.ts`
  (webhooks, ticket, report, CSV columns, guest filter, machine API, export
  and undo snapshots).
- Browser: `tests/e2e/daily-check-in.spec.ts`, a group pass holder checked in
  on Day 1 and Day 2 at the desk, with an undo on Day 2 leaving Day 1 intact.
