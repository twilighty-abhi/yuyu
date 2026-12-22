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
- **The event's days** run from the operating day of the start to the
  operating day just before the end (`eventCheckInDays`), each labelled like
  "Day 2 · Sun 7 Mar". At most 31 (`MAX_CHECK_IN_DAYS`).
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
  checked in on days this change would remove. …"). If an edit makes the
  event a single day and nobody has a day check-in, the setting is switched
  off with the edit.

## Surfaces

<!-- Refined as each surface lands; see "Status" below. -->

### Check-in desk

The desk and organiser lookup take an optional day. A day picker in the desk
header defaults to today and is remembered per device; a banner warns when
the chosen day isn't today. Results say which day they apply to, and
"Already checked in" refers to that day.

### Door station

The PIN station never accepts a day from the browser: the server always uses
today's operating day (clamped to the event's days), so a public device can't
back-date or pre-date entry.

### Offline

The offline roster records the event's days and each person's day
check-ins. A queued check-in carries the day chosen when it was scanned; an
older queued item without one gets its day from its scan time when it syncs.
A roster saved before the setting was turned on asks to be downloaded again.

### Check-in lists

A list can be tied to one event day (`CheckInList.eventDay`), so "Lunch" can
become one list per day. On a per-day event, "requires entry check-in" means
entry on the list's day, or on today for a list without a day.

### Mobile API, live ticket, reports, exports and webhooks

Planned per the design: an optional `day` in mobile check-in requests,
per-day stats and guest check-ins; per-day state on the live ticket; per-day
report metrics; one CSV column per day; and a `day` on check-in webhooks for
per-day events only.

## Status

Built: the days library, the schema, day-aware check-in and undo, the setting
and the `updateEvent` guard. The surface sections above describe the design;
see [CHANGELOG](../CHANGELOG.md) for what has shipped.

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

## Testing

- `tests/unit/check-in-days.test.ts`: operating days, clock changes,
  midnight-crossing events, day start, the 31-day cap, clamping, invalid time
  zones.
- `tests/integration/daily-check-in.db.test.ts`: two devices scanning the
  same person on the same day, Day 1 and Day 2 both counting, undoing Day 1
  while Day 2 exists, an undo racing a scan, unchanged rows for events without
  the setting, the setting's backfill and turn-off rules, and the
  `updateEvent` guard.
- `tests/e2e/daily-check-in.spec.ts`: a two-day event checked in on Day 1 and
  Day 2 at the desk, with an undo on Day 2 leaving Day 1 intact.
