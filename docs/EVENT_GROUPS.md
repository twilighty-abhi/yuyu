# Event groups

[Documentation index](README.md)

An event group is a set of one-off events that share one registration. A
two-day tech conference can group its two conference days with each workshop,
a college fest its many small competitions and talks, and a family science
day its gate entry with each hands-on session. Each event in a group is still
a normal Yuyu event with its **own places, waitlist, guest list and
check-in**. The group adds a shared front door: one set of registration
questions now, and one pass per person later.

This page is the design contract. Groups are opt-in: an organisation that
never creates one sees no change, and an event outside a group behaves
exactly as before.

## Status

What ships now (organiser side only):

- Creating, editing and deleting groups, with their settings.
- Adding one-off events to a group as **main entry** or **activity**, and
  removing them.
- Group registration questions, built with the same question builder as
  event forms.
- Rules that keep a grouped event compatible with the group (below).

Pass scanning and publishing (see [Scanning](#scanning) and
[Publishing](#publishing)) ship with pass registration. Until a group is
published, an event in a group **accepts no new registrations at all**: put
an event in a group only when you are setting the group up ahead of opening
it.

## Main entry and activities

Every event in a group has a role (`Event.groupRole`):

| Role | Use it for |
| --- | --- |
| **Main entry** (`MAIN_ENTRY`) | A day or gate that everyone enters through: *Day 1*, *Day 2*, *Main hall*. |
| **Activity** (`ACTIVITY`) | Something inside the group: a workshop, talk, session or contest. |

A group may have any mix, including no main entry at all (a college fest of
independent competitions). The organiser screen lists main entry first, then
activities, each by start time (`compareGroupEvents` in
`lib/core/eventGroups.ts`); the public page will use the same order.

## Settings

All settings default to off, so a new group behaves like a simple shared
sign-up for one person at a time.

| Setting | Default | Limits | Meaning |
| --- | --- | --- | --- |
| `maxPeoplePerBooking` | 1 | 1–20 | How many people one contact may register in one booking. 1 turns off registering others. |
| `collectMinorDetails` | off | | Ask whether each person is a minor, and then require guardian details and consent. |
| `minorAgeLimit` | 18 | 1–25 | People under this age count as minors (age of majority differs by country). |
| `activitiesNeedMainEntry` | off | | Registering for an activity also needs a main-entry event on the same date. |

The limits are enforced by the input schema (`eventGroupInputSchema` in
`lib/validators.ts`) and by CHECK constraints in the database. The settings
are stored now; the registration that applies them comes with passes.

Group details mirror an event's: title, description, cover image (an upload
in the organisation's `event-covers` category), start and end (wall-clock
times read in the group's time zone; end after start), time zone, location
and map link. The address slug is generated from the title, unique within
the organisation, and fixed after creation.

## Group questions

Group questions are asked when people register through the group, in place
of each event's own form. They reuse the question types, limits, ready-made
templates and "show only if" rules of event registration forms
(`lib/registrationFields.ts`; the trigger check is the shared
`resolveShowIfRule`). Each question also says who answers it
(`EventGroupField.askPer`):

- **Each person** (`PERSON`, the default): asked once for every person in a
  booking, such as a T-shirt size or dietary needs.
- **Once per booking** (`BOOKING`): asked once, of the contact, such as a
  phone number to reach the family or the group.

A question's internal key is generated from its text and stays fixed, so
answers keep pointing at the same question. Up to 100 questions per group.
Questions such as school, class, company or age group are ordinary questions
an organiser adds; nothing is built in.

## Registration on grouped events

A grouped event shows registration as closed everywhere outside the group:
its public page and embed hide the sign-up form, and the mobile API reports
`registrationOpen: false` with the reason "Registration for this event is
through its event group." (`registrationClosedReason` in
`lib/core/registrationWindow.ts`). Any attempt that still reaches the server
is refused under the `Event` row lock. The organiser's **Add events** picker
warns before adding a published event, because its sign-ups close at once.

## Who can manage groups

Organisation **owners and admins** only, like creating events
(`canManageEvents`). Members and event co-organisers, whatever their grants,
cannot open or change groups. On a grouped event's dashboard they see only
that registration runs through an event group, without its name or the
event's role; owners and admins see both and a link to the group. Creating a group also needs a verified email
address. The Server Actions in `app/actions/event-groups.ts` authenticate,
check the role, rate limit (`create` for new groups, `action` for the rest),
and call the cores in `lib/core/eventGroups.ts`.

Every core is scoped by the caller's organisation: a group, event or
question id from another organisation behaves exactly like an unknown one
("Event group not found.", "Event not found.").

## Which events can join

`groupIneligibility` in `lib/eventGroupRules.ts` decides, and the dashboard
shows the same reason next to each event it offers. An event can join when it:

| Rule | Why |
| --- | --- |
| is not already in a group | An event belongs to at most one group. |
| is not cancelled and has not ended | There is nothing left to register for. |
| uses individual registration | Team registration has its own units and join links; it stays as it is for hackathons. |
| is **Public** or **Hidden link** | Invite-only and approval-required events decide sign-ups per person, which a shared registration can't do yet. |
| has no registrations (crew tickets don't count) | Those people registered without the group; their answers and tickets don't fit it. Crew never use places, so they can stay. |
| has no registration questions of its own | Questions belong to the group, so answers live in one place. |

Recurring series need no rule: their dates are `EventInstance` rows, not
events, so they can never be added. At most 200 events per group.

## What is locked once an event is grouped

While an event is in a group, the server refuses:

- **New registrations through the event itself** (`reserveRsvp` in
  `lib/rsvpCore.ts`): the public form, `POST /api/rsvp`, the embed, the
  mobile API and an organiser's manual add all answer "This event is part of
  an event group. Register through the group instead." People will register
  through the group once passes exist.
- **Restoring a deleted registration** from Undo
  (`restoreRsvpForUser` in `lib/core/rsvpAdmin.ts`).
- **Adding its own registration questions**
  (`upsertEventRegistrationField` in `app/actions/registration-form.ts`).
- **Switching to team registration, invite-only or approval required**
  (`updateEvent` in `app/actions/event.ts`). The event form greys these
  options out with a note.

Everything else is unchanged: details, capacity, publishing, the event page,
crew, check-in, emails and reports. The event dashboard shows which group the
event belongs to. Cloning a grouped event makes an ordinary, ungrouped copy.

## Removing events and deleting a group

- **Remove an event** from its group: allowed while it has no registrations
  other than crew. It becomes an ordinary event again, keeping everything
  else. Once people have registered through the group, it can't leave.
- **Change an event's role** between main entry and activity: always
  allowed.
- **Delete a group**: allowed while none of its events has registrations
  other than crew. Its events are detached (they stay, as ordinary events)
  and its questions are deleted with it.

## Data model

| Model / field | Meaning |
| --- | --- |
| `EventGroup` | One group: organisation, title, `slug` (unique per organisation), description, cover, start/end, time zone, location, map link, `isPublished` (set by publishing), and the four settings above. Cascades from `Organisation`. |
| `EventGroupField` | A group question: the `EventRegistrationField` columns (key unique per group, label, type, required, sort order, options, help text, placeholder, settings) plus `askPer`. Cascades from the group. |
| `Event.eventGroupId` | The group, or null for every other event. `ON DELETE NO ACTION`: deleting a group detaches its events first. |
| `Event.groupRole` | `MAIN_ENTRY` or `ACTIVITY`; set exactly when `eventGroupId` is. |

Migration `20261222000000_event_groups` is additive. CHECK constraints:
`EventGroup_max_people_range` (1–20), `EventGroup_minor_age_range` (1–25),
`EventGroup_valid_time_range` (end after start) and `Event_group_role_pair`
(role set exactly when the group is). `npm run db:verify` checks the new
tables, columns and constraints.

## Locking

Joining must not race with a registration, a new question or a settings
change on the same event. All of them lock the same `Event` row:

- Adding or removing an event locks the `EventGroup` row, then the `Event`
  row, and re-checks eligibility under both locks.
- Deleting a group locks the group, then every member `Event` row in id
  order.
- `reserveRsvp`, `updateEvent`, the event question builder and Undo restore
  take `SELECT … FOR UPDATE` on the `Event` row before reading
  `eventGroupId`.
- Group question changes and reordering lock the `EventGroup` row.

Locks are always taken group first, then events in id order, so these paths
never deadlock with each other.

## Publishing

Owners and admins publish or unpublish a group from its page
(`setEventGroupPublished` in `lib/core/eventGroups.ts`). Publishing needs at
least one event in the group that is published with a released website, so
the page never opens with nothing to register for. Unpublishing closes the
group page and new bookings only: existing passes keep scanning at every
event they are registered for.

## Scanning

Every place that reads a ticket code uses one resolver,
`lib/core/passScan.ts`:

1. The scanned value is first tried as an ordinary RSVP ticket token, so
   existing tickets behave exactly as before.
2. Otherwise, if it has the pass scan-code shape (`yyp_` plus 160 random
   bits), it is looked up as a `Pass.scanCode` whose group is this event's
   group (and so the same organisation).
3. The pass resolves to this event's own registration for that pass, which
   then goes through the normal status gate and `commitCheckInProjection`.
   The check-in is recorded for this event only; the person's registrations
   at other events of the group are untouched, and a second scan answers
   "Already checked in".
4. A valid pass of this group with no registration for this event answers
   **Not registered for this event** (`NOT_REGISTERED`; 409 on the mobile
   API and the PIN station).
5. An unknown code, and a pass from another group or organisation, get the
   same answer as an unknown ticket, so a scan never reveals whether a pass
   exists elsewhere. Events outside any group never resolve passes.

Where it applies:

| Surface | Where |
| --- | --- |
| Check-in desk and mobile API scan/preview | `resolveRsvpForToken` in `lib/core/checkin.ts` |
| PIN venue station | `previewToken` in `app/api/check-in/station/route.ts` |
| Food, swag and other check-in lists | `checkInToListForUser` in `lib/core/checkinLists.ts` |
| Offline roster | `downloadOfflineCheckInRosterForUser` adds `passScanCode` to pass registrations; `matchOfflineAttendee` in `lib/offline-checkin.client.ts` matches it |
| Printed badges | the desk result's `checkInQrToken` is the pass scan code for a pass registration (`badgeQrValue`) |

Offline rosters saved before this change carry no pass codes (and no
`version`); scanning a pass against one asks the operator to refresh the
roster instead of saying the ticket is unknown. The mobile roster DTO gains
an optional `passScanCode`, handled like `ticketToken`.

The scan code is a bearer value for staff check-in only: it never opens a
page, and it is never logged, audited, or sent to analytics or webhooks.

## Audit

Actions are recorded without personal data: `EVENT_GROUP_CREATED`,
`EVENT_GROUP_UPDATED` (with the four settings), `EVENT_GROUP_DELETED` (with
the number of detached events), `EVENT_GROUP_EVENT_ADDED` and
`EVENT_GROUP_ROLE_CHANGED` (event id and role), `EVENT_GROUP_EVENT_REMOVED`,
`EVENT_GROUP_FIELD_CREATED`, `EVENT_GROUP_FIELD_UPDATED`,
`EVENT_GROUP_FIELD_DELETED`, `EVENT_GROUP_FIELDS_REORDERED`,
`EVENT_GROUP_PUBLISHED` and `EVENT_GROUP_UNPUBLISHED`.

## Planned

These parts are designed but not built. Until they ship, this page is the
only promise.

- **Passes.** One booking per contact email, and one pass per person with
  one QR code that works at every event in the group. Scanning checks the
  person in to that event only; each event keeps its own check-in record.
  The QR, the link to view one pass, and the contact's link to manage the
  booking will be three separate secrets.
- **Public group page and registration.** People register once with the
  group's questions and pick the events they want; all choices save in one
  transaction, and an event that has just filled waitlists only that event.
  One confirmation email per booking, and a lost-pass link by email.
- **Registering others, walk-ins and fast scanning**, using the settings
  above.

## Testing

- Unit: `tests/unit/event-group-rules.test.ts` (eligibility rules, settings
  limits and defaults, event ordering).
- PostgreSQL: `tests/integration/event-groups.db.test.ts` (tenant
  isolation, eligibility under the lock, the grouped-event guards, delete
  and remove rules, questions).
- PostgreSQL: `tests/integration/pass-scan.db.test.ts` (one pass at three
  events, already checked in, `NOT_REGISTERED`, other groups and
  organisations, old tickets, PIN station, lists, offline roster, badges,
  publishing).
- Unit: `tests/unit/offline-pass-match.test.ts` (offline roster matching,
  including rosters saved before pass codes).
