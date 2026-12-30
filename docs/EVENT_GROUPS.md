# Event groups

[Documentation index](README.md)

An event group is a set of one-off events that share one registration. A
two-day tech conference can group its two conference days with each workshop,
a college fest its many small competitions and talks, and a family science
day its gate entry with each hands-on session. Each event in a group is still
a normal Yuyu event with its **own places, waitlist, guest list and
check-in**. The group adds a shared front door: one registration with one
set of questions, and one **pass** per person whose QR code is meant to work
at every event in the group.

This page is the design contract. Groups are opt-in: an organisation that
never creates one sees no change, and an event outside a group behaves
exactly as before.

## Status

Everything on this page is built:

- Creating, editing and deleting groups, with their settings, cover image,
  accent colour and questions; adding one-off events as **main entry** or
  **activity**.
- The public group page at `/{orgSlug}/g/{groupSlug}`, registering through
  it, one pass per person with its own QR code, the pass page, the booking's
  manage page, one confirmation email per booking, and lost-pass recovery.
- [Registering children](#registering-children): with **Allow registering
  children** on, a parent registers themself and their own children in one
  form, each child with their own pass, places and events, and can print
  every pass at once. Registering other adults ("Me and others", the legacy
  **People per booking**) is no longer offered; bookings made that way keep
  working.
- [Publishing](#publishing), [short links](#short-links), and [scanning](#scanning) pass QR codes at the
  check-in desk, the PIN door station, check-in lists, offline check-in and
  the mobile API, with the [main-entry note](#main-entry-note).
- The [organiser side of bookings](#organiser-side-of-bookings) (**Check in
  all**, booking columns and filters), [walk-in entry](#walk-in-entry),
  [fast scan mode](#fast-scan-mode), [removing personal
  details](#removing-personal-details) after a group ends, and [group
  analytics](#group-analytics), [page visits](#page-visits) and
  [registration form](#registration-form) counts on the group's dashboard
  page.
- Rules that keep a grouped event compatible with the group, and the
  `PASS_REQUIRED` refusal for registrations that bypass the group.

Until a group is published, the public group page and lost-pass form answer
"not found" to everyone except the organisation's owners and admins, who see
an unpublished group as a preview and can register on it to try the flow. An
event in a group **accepts no registrations outside the group**: its own
public page links to the group page once the group is published (or says no
registration is needed at a walk-in-only event), and keeps a closed
registration card while the group is unpublished, so a hidden group is never
revealed.

## Main entry and activities

Every event in a group has a role (`Event.groupRole`):

| Role | Use it for |
| --- | --- |
| **Main entry** (`MAIN_ENTRY`) | A day or gate that everyone enters through: *Day 1*, *Day 2*, *Main hall*. |
| **Activity** (`ACTIVITY`) | Something inside the group: a workshop, talk, session or contest. |

A group may have any mix, including no main entry at all (a college fest of
independent competitions). The organiser screen lists main entry first, then
activities, each by start time (`compareGroupEvents` in
`lib/core/eventGroups.ts`), and the public group page uses the same order.

## Settings

All settings default to off, so a new group behaves like a simple shared
sign-up for one person at a time.

| Setting | Default | Limits | Meaning |
| --- | --- | --- | --- |
| `allowChildren` | off | | A parent may also register their own children in the same booking ([Registering children](#registering-children)). |
| `maxChildrenPerRegistration` | 3 | 1–10 | The most children one parent may add. |
| `maxPeoplePerBooking` | 1 | 1–20 | **Legacy.** How many people one contact could register ("Me and others"). No longer shown in the dashboard or accepted for new bookings; kept so old values and bookings stay readable. Saving the group form leaves it unchanged. |
| `collectMinorDetails` | off | | Ask whether each person is a minor, and then require guardian details and consent. |
| `minorAgeLimit` | 18 | 1–25 | People under this age count as minors (age of majority differs by country). |
| `activitiesNeedMainEntry` | off | | Registering for an activity also needs a main-entry event on the same date. |

The limits are enforced by the input schema (`eventGroupInputSchema` in
`lib/validators.ts`) and by CHECK constraints in the database. The settings
apply when people register through the group (see [Registering
children](#registering-children)).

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

An "each person" question has one more setting, **Also ask children**
(`settings.askChildren`, off by default; dropped for "once per booking"
questions). Only questions with it ticked are asked of the children a parent
registers ([Registering children](#registering-children)), so a question
meant for adults, such as "Which best describes you?" with *Professional*
among its answers, is never put to a child. The flag is kept out of
`settingsForType`, so event forms and the mobile API never carry it.

A question's internal key is generated from its text and stays fixed, so
answers keep pointing at the same question. Up to 100 questions per group.
Questions such as school, class, company or age group are ordinary questions
an organiser adds; nothing is built in.

## Bookings and passes

When someone registers through a group they create a **booking**
(`PassBooking`): the contact's name and email (normalised to lower case) and
the answers to "once per booking" questions. Each person in the booking gets
a **pass** (`Pass`): their name, their answers to "each person" questions,
guardian details when the group asks for them, and a QR code. A contact
email has at most one booking per group (unique on
`(eventGroupId, contactEmail)`).

Every event a pass is registered for is an ordinary `RSVP` on that event
with `passId` set, so the event's places, waitlist, guest list, check-in,
broadcasts and reports all see it. A pass registration's `attendeeKey` is
`pass:<passId>` (a CHECK constraint enforces it), not `guest:<email>`, so
the people in one booking can share the contact's email without weakening
the one-registration-per-person rule of ordinary sign-ups. A pass has at
most one registration per event (unique on `(eventId, passId)`). Crew
tickets never belong to a pass.

### Three separate secrets

A QR code gets photographed and shown to strangers, so it must not open or
change anything. Each pass therefore has three independent random secrets
(`lib/passTokens.ts`):

| Secret | Where it lives | What it allows |
| --- | --- | --- |
| Scan code (`Pass.scanCode`, `yyp_` plus 160 random bits) | The QR code | Check-in by the event's authorised staff only (see [Scanning](#scanning)) |
| View token (`Pass.viewToken`, 256 bits) | The link to one pass, `/pass/{viewToken}` | Seeing that one pass, its QR code and its events, read-only |
| Manage token (256 bits, stored only as `PassBooking.manageTokenHash`, a SHA-256 digest) | The contact's emails, `/pass/manage/{token}` | Adding and cancelling events for everyone in the booking |

None of them is ever logged, written to audit metadata, sent to webhooks or
analytics, or shown in an error. Every value is shape-checked before any
database lookup. A lost manage link is reissued, never recovered: asking for
a new one stores the new link's digest beside the current one (a
`VerificationToken` row, `pass-manage:<bookingId>`, valid for 30 days, at most
five waiting per booking), so a request from someone who only knows the
address never breaks the link the contact holds. Opening a reissued link
shows the booking and changes nothing, so a mail scanner that opens it on
delivery retires nothing. The first change made through it (adding or
cancelling an event, or cancelling a person or the booking) makes it the
booking's link (`PassBooking.manageTokenHash`); the old link and every other
waiting one then stop working. That step locks the booking row before the
waiting links, as issuing a link does, so two waiting links used at once take
turns: the first becomes the link and the second is no longer valid.

## Registering through a group

The public group page (`/{orgSlug}/g/{groupSlug}`, `loadPublicGroup` in
`lib/core/groupPasses.ts`) is **form first**: a compact header in the
group's accent colour (the cover, if any, as a 16:7 banner across the top
shown whole, then organisation, title, dates and place on one or two lines,
and the description folded to two lines behind **More**, `components/group-passes/GroupDescription.tsx`), then
the registration form across the main width, then **Lost your pass?**. There
is no separate events list: the open events are the form's choices
(`GroupRegistrationForm`), main entry first, then activities, each by start
time, each with its type chip (**Main entry** or **Activity**), day and time
range, place, and places left or **Full**. Walk-in-only events are listed
there too as **No registration needed** and can't be chosen. An event is
listed while it is published with a released event page, has not ended and
its registration cutoff has not passed. When no event is open for
registration, the form shows the events as a plain list (no checkboxes) under
"Registration isn't open for any event in this group right now".

Registering (`bookGroupPasses`) takes the contact's name and email, the
group's questions, and the events the person picks:

1. The answers are checked with the same rules as event forms
   (`validateAndNormalizeAnswers`): "once per booking" questions against the
   booking, "each person" questions against the person.
2. With **Collect details for minors** on, the form asks whether the person
   is under the group's age limit. For a minor it requires a parent or
   guardian's name and phone number (any country code; only +91 numbers are
   format-checked, see `lib/phone.ts`), and the contact's
   consent. The consent time and wording version (`GUARDIAN_CONSENT_VERSION`)
   are kept on the booking.
3. With **Activities need main entry** on, every chosen activity needs a
   chosen main-entry event on the same date, counted in the group's time
   zone.
4. Everything is then saved in **one transaction**: the booking, the pass,
   the answers and one registration per chosen event. The chosen `Event`
   rows are locked in id order first (the same lock `reserveRsvp` takes), and
   each event is re-checked as still open and still in this group. If one
   has closed or left the group in the meantime, nothing is saved and the
   person is told which event.
5. Places are counted per event exactly as for ordinary sign-ups. An event
   that has just filled puts this person on **its** waitlist only; the other
   events are unaffected. The reply names any waitlisted events. Events in a
   group are never approval-required, so a pass registration is confirmed or
   waitlisted.
6. One email goes to the contact for the whole booking (below), and a
   `registration.created` webhook fires per registration after the
   transaction commits.

If the email already has a booking in this group, nothing is created and
nothing about the booking is shown. The person sees that the email is
already registered, and a new manage link is emailed to it (reissued as in
[Lost passes](#lost-passes), so the link the contact already holds keeps
working). The reply is the same whether or not an email went out this time
(`EXISTING_BOOKING_REPLY`). A second request racing the first is caught by
the unique constraint and handled the same way.

### Overlapping activities

When two chosen activities overlap in time, the registration form shows a
warning naming them, but still lets the person register for both
(`findOverlappingActivities` in `lib/activityOverlap.ts`, shown by
`components/group-passes/OverlapWarning.tsx`). Only activities are compared,
because a main entry spans the day. Times are compared as instants, so
events in different time zones compare correctly; one activity ending
exactly when another starts is not an overlap; a day-long or multi-day
activity overlaps everything inside it. The manage page's **Add events**
warns the same way when a picked activity overlaps another picked one or
an activity the pass already holds (not a rejected one). The server does
not check overlaps: it is advice, never a refusal. When registering
others, each person's chosen activities are checked separately, including
people with **Same events as me**.

## Registering children

Everyone registers themselves. The only way to register someone else is a
parent registering their own children, on a group with **Allow registering
children** (`allowChildren`) on. A short line at the top of the form then
says "You can register your own children in this form (up to N).", so
parents see it even while the description is folded behind **More**, and
below their own events the form offers **I'm also registering my
child(ren)**. With it off (the default) the form is the one-person form
above. The same rule applies to single events ([Features](FEATURES.md),
"Registering children").

- **The parent gives their details once**: name, email, "once per
  booking" questions, their own "each person" questions and events. Every
  pass registration in the booking carries the parent's email and the
  person's own name.
- **Each child** gets their own pass, marked `Pass.isChild` (false for the
  contact and for everyone on a legacy booking), with a name, the "each
  person" questions marked **Also ask children** (`questionsForChildren` in
  `lib/childRegistration.ts`; a question that shows only for some answers to
  a question children aren't asked is left out too), their own events
  (**Same events as me**, on by default, follows the parent's choice;
  unticking it starts from the parent's choice) and, when the group collects
  minor details, an **Age** in whole years that must be under the group's
  minor age limit (`Pass.age`, CHECK 0–24). Children can be added up to
  `maxChildrenPerRegistration` and removed before registering.
- **Children's answers**: the server validates a child's answers against the
  "once per booking" questions and the questions asked of children only. A
  required question not asked of children is never required of them, and an
  answer sent for a child to such a question is ignored (not saved). The
  guest list, booking details and CSV export leave those cells blank.
- **Guardian**: the parent is never asked for their details again. Each
  child's pass is a minor (`isMinor`) with the parent's name as
  `guardianName`, and the form shows "You're recorded as their parent or
  guardian." When the group collects minor details, the guardian phone is
  the parent's answer to the group's first phone question that always shows
  (`parentPhoneQuestion`; either scope): that question becomes required while
  children are added, and the server reads it from the parent's own answers,
  ignoring any top-level `guardianPhone`. Only a group with no such question
  asks **Your phone number** once (top-level `guardianPhone`). Anything sent
  as a child's own guardian details is ignored. The parent agrees to the
  consent once (`guardianConsentAt` and `consentTextVersion` on the
  booking).
- **Names**: a child with the parent's name, or two children with one name
  (ignoring case and spaces), is refused.
- **Server rules** (`bookGroupPasses`): `people[0]` is the parent and every
  later entry a child; one booking holds at most 11 people (the parent and
  10 children). More than one person on a group with children off is
  refused ("Register one person at a time."), whatever the legacy
  `maxPeoplePerBooking` says, and so is more than `maxChildrenPerRegistration`
  children. Every person counts against the registration limits
  (`rsvpIp`, `rsvpIpDaily`), as well as the registrations against
  `groupBookingPlacesIp`.
- **Size limits**: one booking creates at most 40 registrations (people ×
  their events, `MAX_REGISTRATIONS_PER_BOOKING`) and one person chooses at
  most 20 events (`MAX_EVENTS_PER_PERSON`; also the most the manage page
  adds in one go). Both are refused before any lock, so a public booking
  never holds its events' row locks for long. The action also counts the
  registrations a booking asks for against `groupBookingPlacesIp` (600 a
  minute per client address).
- **Places**: each person takes one place at each event they chose. A
  booking is **never split**: if an event has some places left but fewer
  than the people in this booking who chose it, the whole booking is refused
  before anything is saved, naming the event and the places left
  (`lib/groupBookingPlaces.ts`, checked under the event row locks; the form
  warns first from the places it was shown). An event that is already full
  waitlists everyone in the booking who chose it; their other events are
  unaffected. Bookings that race for the last places lock the same rows in
  the same order, so capacity is never exceeded and a family that no longer
  fits is refused rather than split.
- **A family is one unit at each event** (`lib/familyUnits.ts`): the
  registrations at one event of a booking that holds children. The waitlist
  moves a family up only when all of its waiting members there fit, passing
  it over for the next unit that fits ([Features](FEATURES.md), "Registering
  children"), with one status email to the parent. Legacy bookings without
  child passes move one person at a time, as before.
- **Cancelling** from the manage page: cancelling the contact's place at an
  event also cancels the children's places at that event, after a
  confirmation naming them (`withChildren` on `cancelEventWithManageToken`;
  without it the answer is `HAS_CHILDREN`). A child's place can be cancelled
  on its own. For the contact of a family, **Cancel the whole family**
  (`cancelManyWithManageToken` with the contact's pass) cancels everyone's
  events in the booking, children first; places already checked in stay and
  are listed. On a legacy booking the contact cancels only their own places,
  as before.
- After registering, the form lists every pass with its own link and a
  **Print all passes** link; a one-person booking still opens its pass.
- **One email** goes to the parent with every pass (each with its own
  link) and, for several passes, a **Print all passes** link.

**Legacy "Me and others".** Groups could earlier set **People per booking**
above 1, letting one contact register other adults. The setting is no longer
shown (the dashboard notes that earlier bookings keep working) and new
bookings with other adults are refused, but bookings made that way keep
working unchanged: their passes, manage page (cancel one person or all, the
contact's cancellation never taking the others along), **Print all passes**,
check-in and **Check in all**.

### Print all passes

`/pass/print/{viewToken}.{viewToken}…` (`getPrintPasses`) shows every pass of
one booking on one page, one pass per printed page, with each person's name,
QR code and events, and no site header or footer. The link is built from the
passes' read-only view tokens, never the manage token, so the link (which a
browser may print in the page margin) reveals only what the printed passes
show. Tokens from more than one booking, more than 20, or any unknown token
give "not found". The email and the manage page link to it when the booking
has several passes.

## Organiser side of bookings

### Check in a whole booking

At the signed-in check-in desk, the confirm window for a pass registration
(by QR or search) lists **Also in this booking**: everyone else in the same
booking registered for this event, with their status and whether they have
checked in (on the chosen day for per-day events). `bookingCompanions` on
the desk preview (`loadBookingCompanions` in `lib/core/checkin.ts`) carries
only RSVP ids, names, statuses and check-in state; the mobile DTO does not
include it.

**Check in all** (`checkInBookingForUser`, the `checkInBooking` action)
needs the event's CHECK_IN access, is rate limited once, and checks in the
scanned person and each companion through the ordinary desk commit
(`commitCheckInProjection`), so each person gets their own check-in row,
history entry, live ticket update and webhook, per day for per-day events
(the day rules of [Daily check-in](DAILY_CHECK_IN.md) apply, including the
refusal of future days). It never overrides: anyone not confirmed is
skipped and listed, to be checked in one by one. The loop over the booking
is `checkInBookingInContext`, shared with the PIN door station.

**At the PIN door station** (`app/api/check-in/station/route.ts`):

- The `previewToken` answer for a pass registration carries
  `bookingCompanions` (RSVP id, name, status, checked in today), names
  masked if they are emails (`maskNameForStation`). Never emails, ticket
  tokens or scan codes of the others. A guest found by search
  (`previewRsvp`) gets no companions.
- The `checkInBooking` action takes only `rawInput`, the ticket token or
  pass scan code the station scanned or was typed, and derives the booking
  from it, exactly as a scan resolves (`resolvePassScanCode`). It does not
  accept an RSVP id, so the station can't walk bookings by id: it can only
  check in a booking it holds a code for, which it could already check in
  person by person. The day is the station's (today, from the server; the
  body takes no day). Source `venue-station`, no actor, never an override,
  the station's per-device `checkinStation` rate limit once per request.
  The answer is `{ people: [{ rsvpId, displayName, outcome, reason? }],
  scanned }`, where `scanned` is the station's usual result for the scanned
  person only.

**Offline** (`lib/offline-checkin.client.ts`): roster version 4 gives each
pass registration a `bookingKey` (`lib/offlineBookingKey.ts`), a truncated
SHA-256 of the booking id with the event id: the same for everyone in one
booking at one event, different at every other event, and never the
booking id. It is not in the mobile roster DTO. The offline desk lists
**Also in this booking** from the rows sharing the key
(`offlineBookingCompanions`) and **Check in all** queues each confirmed
person not yet checked in or queued for the day as an ordinary offline
check-in (`planOfflineBookingCheckIn`, never forced); sync validates each
entry as usual. Rosters saved before version 4 simply show no companions.
Fast scan is unchanged everywhere: one scan checks in one person.

### Guest list and CSV

For registration managers (organisation owners and admins, or the event's
**Registrations** grant), Guests · People shows on a pass registration who
booked it (**Booked by**, for people other than the contact), **Minor**,
**Walk-in** for someone added at the door (`RSVP.isWalkIn`), and under
**Answers**: the contact's name and email, a child's **Age** when the group
asks for it, the guardian's name and phone for a minor, and the group's answers (the pass's "each person" answers
and the booking's "once per booking" answers), in the group's question
order.

The **Any answer** filter (`answer=<fieldId>|<option>`, `groupAnswerWhere`
in `lib/attendeeListQuery.ts`) lists the group's choice questions (list,
drop-down, multiple choice) and keeps people whose pass, or whose booking,
gave that answer. It is kept in saved views and carried to both exports;
the export audit records only that an answer filter was used, never the
answer.

The attendee CSV of a grouped event appends, after the existing columns:
**Pass holder**, **Booking contact**, **Booking contact email**, **Minor**,
**Parent or guardian**, **Guardian phone**, then one column per group
question, then **Walk-in** (`Yes`/`No`), then **Age** (a child's age, empty
otherwise; `Removed` after personal details were removed). Events outside a
group keep their columns (plus **Child of** and **Parent email** when they
allow registering children, see [Features](FEATURES.md)).

## The pass page

`/pass/{viewToken}` (`getPassView`) shows one person's pass: their name, a
large QR code, and every event they are registered for with its status
(confirmed or waitlisted) and whether they have checked in. The QR stays
visible after check-in. It never shows the manage link, the contact's email
or the other people in the booking. A ticket link (`/ticket/{token}`) for a
pass registration leads to its pass instead of an ordinary ticket.

## The manage page

`/pass/manage/{token}` (`getManageView`) lets the contact add events to a
pass or cancel them later, without typing anything again. It works whether
or not the group is published, because the token itself is the permission.

- **Adding events** (`addEventsWithManageToken`) uses the same locking,
  checks and waitlist rule as registering. With **Activities need main
  entry**, main-entry events the pass already holds count, confirmed or
  waitlisted. Adding events the pass already holds says so instead of
  succeeding silently.
- **Cancelling a main entry** is refused, with **Activities need main
  entry**, while the pass still holds an activity on that day and no other
  main entry for it; cancel the activity first.
- **Cancelling** (`cancelEventWithManageToken`) goes through the ordinary
  cancel path (`cancelRsvpForUser` in `lib/core/rsvpCancel.ts`), so the
  oldest waitlisted person moves up exactly as for any other cancellation.
  A registration that has checked in can't be cancelled.
- **Cancelling one person or the whole booking** (`cancelManyWithManageToken`)
  cancels each of that person's (or everyone's) registrations through the
  same path, activities before main entries so the main-entry rule never
  blocks it. Registrations already checked in, and a main entry a
  checked-in activity still needs, are kept and listed in the reply. The
  request is rate limited once (per manage token and IP), not per
  registration. Passes are never deleted: their links keep working and show
  no events.

## Lost passes

The group page has a "lost your pass?" form (`requestLostPass`). It takes an
email and always gives the same reply (`LOST_PASS_REPLY`: "If that email
has registered for this group, we've sent it a new link to its passes. We
send at most one an hour, …"), whether or not a booking exists. When one
does, a new manage link is emailed. It waits beside the old one until the
first change is made through it, which retires the old link and any other
waiting one (opening it changes nothing); unused, it
stops working after 30 days (`PENDING_PASS_MANAGE_TTL_MS`), and only the five
newest wait (`PENDING_PASS_MANAGE_KEPT`, `lib/passTokens.ts`).
It answers only for published groups. A booking's manage link is reissued
at most once an hour (`MANAGE_LINK_RESEND_MS`), whether asked for here or by
registering again, and both draw on their own limits: `passManageLinkEmail`
(5 an hour per mailbox) and `passManageLinkIp` (100 an hour per address, so a
venue network full of families is not blocked). Neither is shared with
account password resets. A request over the limit gets "Too many attempts",
never the usual reply. Someone who knows an address can therefore send it
only a few emails a day, and never stop the link the contact holds; the reply
here is the same either way. A new link concerns only the manage link: pass
links and QR codes keep working. Registering again with an email that already
has a booking says so on the form (see [Security](SECURITY.md)), with one
reply whether or not a new manage link was emailed this time; the lost-pass
form never reveals a booking.

## Emails

One outbox message of kind `group-booking` per booking event
(`enqueueGroupBooking` in `lib/outbox.ts`), sent to the contact. Its payload
holds only the recipient, the booking id, the raw manage token and why it
was sent: `booked` (the confirmation), `existing` (someone registered again
with this email) or `lost` (a lost-pass request). The email links every
pass in the booking and the manage page, plus the print page when the
booking has several passes (built from view tokens at send time; the
payload is unchanged). At send time the worker re-reads
the booking and drops the message if its manage link no longer works (another
link was used since, or a reissued link expired or was dropped unused), so it
never sends a dead link. The kind is a capability (deleted
after delivery) and is listed in `OUTBOX_KINDS_ADDED_AFTER_1_0`. It is
transactional, not bulk: it is sent ahead of broadcasts.

## Other features with pass registrations

Pass registrations are ordinary registrations, with these differences where
one email can belong to several people:

- **Editing a guest** keeps the attendee key `pass:<passId>`; it is never
  rebuilt from the email (`updateRsvpRegistrationForUser`).
- **Undo after deleting a guest** keeps the pass in the snapshot. The
  registration comes back only onto the same pass, while the event is still
  in that pass's group and the pass has no other registration there.
- **Custom emails** go one per address, so for a pass registration
  `{{name}}` is the booking's contact and `{{ticketLink}}` is the pass page,
  not one person's ticket.
- **Feedback certificates** look the registration up by email. An
  ordinary registration with that email wins; a single pass registration is
  used; with several pass registrations under one email the form asks the
  person to contact the organiser instead of guessing whose certificate it
  is.
- **Ticket links** (`/ticket/{token}`) for a pass registration redirect to
  the pass page.
- **Attendance confirmation** ("Are you still coming?") isn't available for
  events in a group yet: it asks one question per registration and email,
  which doesn't fit people who share a contact's email.
- **Event slugs** `g` and `i` are never generated for events, because
  `/{orgSlug}/g/…` and `/{orgSlug}/i/…` are fixed routes; `pass` is a
  reserved organisation slug.

## Registration on grouped events

A grouped event takes registrations **only** through its group. Its own
public page and embed hide the sign-up form, and the mobile API reports
`registrationOpen: false` with the reason "Registration for this event is
through its event group." (`registrationClosedReason` in
`lib/core/registrationWindow.ts`). From mobile contract 1.3.0 the public event
DTO also carries `eventGroup` (`{ title, url, entry }`) once the group is
published, so the app can link the group page like the web event page does
(docs/MOBILE_API.md, "Event-group link"). Anything that still reaches the server,
`POST /api/rsvp`, the mobile RSVP route, the embed or an organiser's manual
add, is refused under the `Event` row lock with code `PASS_REQUIRED`
(HTTP 409 from `POST /api/rsvp` and the mobile API). The message is "This
event is part of an event group. Register through the group instead.", and
once the group is published it names the group page's path instead, so the
person knows where to go; an unpublished group's address is never revealed. The organiser's **Add events** picker warns before adding a
published event, because its sign-ups close at once.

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

A published group's page lists every live event in it, whatever its
privacy, so adding a live **Hidden link** event to a published group changes
who can find it. `addEventToGroup` therefore also needs `events.publish` in
that case (read under the group and event row locks); drafts, public events
and unpublished groups need only `events.manage`, and publishing a group
already needs `events.publish`.

## What is locked once an event is grouped

While an event is in a group, the server refuses:

- **New registrations through the event itself** (`reserveRsvp` in
  `lib/rsvpCore.ts`): the public form, `POST /api/rsvp`, the embed, the
  mobile API and an organiser's manual add all answer "This event is part of
  an event group. Register through the group instead." with code
  `PASS_REQUIRED`. People register through the group page instead.
- **Restoring a deleted registration** from Undo
  (`restoreRsvpForUser` in `lib/core/rsvpAdmin.ts`).
- **Adding its own registration questions**
  (`upsertEventRegistrationField` in `app/actions/registration-form.ts`).
- **Switching to team registration, invite-only or approval required**
  (`updateEventForActor` in `lib/core/events.ts`). The event form greys these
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
| `EventGroup.accentColor` | Optional `#rrggbb` accent for the public group page and pass pages; null uses Yuyu's default. |
| `PassBooking` | One contact in one group: name, normalised email (unique per group), optional signed-in `userId`, `manageTokenHash` (unique), guardian consent time and wording version. Cascades from the group. |
| `Pass` | One person: booking, group, name, `isChild` (a child the contact registered), `isMinor`, guardian name and phone (a minor's when the group collects minor details; a child's parent), `age` (a child's, when the group collects minor details), `scanCode` and `viewToken` (both unique), order in the booking. Cascades from the booking. |
| `EventGroup.allowChildren`, `EventGroup.maxChildrenPerRegistration` | [Registering children](#registering-children); off and 3 by default. |
| `EventGroup.personalDataRemovedAt`, `PassBooking.dataRemovedAt` | When personal details were [removed](#removing-personal-details); null if never. Migration `20261229000000_privacy_settings`. |
| `EventGroupPageDailyStat`, `EventGroupTrafficSource` | Daily [page visit](#page-visits) totals for the group page, and entry views and bookings per source. Cascade from the group. Migration `20270111000000_event_group_page_analytics`. |
| `EventGroupFormDailyStat`, `EventGroupFormFieldDailyStat` | Daily [registration form](#registration-form) counts for the group page, and per question key. Cascade from the group. Migration `20270116000000_group_form_analytics`. |
| `PassAnswer` | An answer to a group question: booking, field, and `passId` for "each person" questions (null for "once per booking"). Same typed value columns as `RsvpAnswer`. |
| `RSVP.passId` | The pass a registration belongs to, or null. `ON DELETE NO ACTION`: a pass is removed only after its registrations are cancelled. Unique with `eventId`. |
| `Event.entryMode` | `REGISTRATION_ONLY` (default), `WALK_IN` or `BOTH`; see [Walk-in entry](#walk-in-entry). Outside a group it applies to individual events through Add walk-in and the door link ([On-the-spot registration](FEATURES.md#on-the-spot-registration)); an event leaving a group goes back to the default. |
| `Event.walkInPlaces` | `BOTH` only: places held back from online registration (1–1,000,000), or null. |
| `Event.stationCanAdmitWalkIns`, `Event.stationCanOverrideCapacity` | What the PIN door station may do with walk-ins; both default to false. |
| `RSVP.isWalkIn` | Added at the door; default false. In a group, always a pass registration added by a scan; outside a group, added at the desk or through the door link ([On-the-spot registration](FEATURES.md#on-the-spot-registration)). |

Migration `20261222000000_event_groups` is additive. CHECK constraints:
`EventGroup_max_people_range` (1–20), `EventGroup_minor_age_range` (1–25),
`EventGroup_valid_time_range` (end after start) and `Event_group_role_pair`
(role set exactly when the group is). `npm run db:verify` checks the new
tables, columns and constraints.

Migration `20261223000000_group_passes` is additive too: the `PassBooking`,
`Pass` and `PassAnswer` tables, `RSVP.passId` and `EventGroup.accentColor`,
with CHECK constraints `RSVP_pass_attendee_key` (a pass registration's key is
`pass:<passId>`), `RSVP_crew_without_pass` and `EventGroup_accent_color_hex`.

Migration `20270104000000_parent_child_registration` is additive: the
`allowChildren` and `maxChildrenPerRegistration` columns on `Event` and
`EventGroup` (off and 3, CHECKs `Event_max_children_range` and
`EventGroup_max_children_range`, 1–10), `Pass.age` (CHECK `Pass_age_range`,
null or 0–24), `Pass.isChild` (default false), and on `RSVP` (single events,
see [Features](FEATURES.md)) `guardianRsvpId` (`ON DELETE SET NULL`,
indexed, CHECK `RSVP_guardian_child_key`) with the parent snapshot and
consent record `guardianName`, `guardianEmail`, `guardianConsentAt` and
`guardianConsentVersion` (CHECK `RSVP_child_guardian_recorded`: every
`child:` registration has the parent's email and the consent). Every existing
event and group keeps children off, every pass `isChild` false, and
`maxPeoplePerBooking` keeps its value.

Migration `20261230000000_walk_in_entry` is additive: the `EventEntryMode`
enum, the four `Event` columns and `RSVP.isWalkIn`, with CHECK constraints
`Event_walk_in_places_range` (null or 1–1,000,000),
`Event_walk_in_places_mode` (only in `BOTH`) and `RSVP_walk_in_needs_pass`
(a walk-in is always a pass registration, so the pass attendee key and the
no-crew rule above apply to it too). Every existing event stays
`REGISTRATION_ONLY`. `20270204150000_standalone_walk_ins` replaced
`RSVP_walk_in_needs_pass` with `RSVP_walk_in_shape` (a pass registration, or
a registration on an event outside a group that is not crew and not a child),
for [on-the-spot registration](FEATURES.md#on-the-spot-registration).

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
- Registering through a group, and adding events from the manage page, lock
  every chosen `Event` row in one statement ordered by id
  (`FOR NO KEY UPDATE`: exclusive against every path above and walk-ins, but
  not against a check-in's `FOR KEY SHARE`, so the door never waits for a
  booking), count places once per event (two grouped counts), and create
  all the registrations in one statement, in the same transaction. They
  wait up to 10 s for a pool connection and answer "Registration is busy,
  please try again" instead of an error when they can't get one
  (`lib/transactionBusy.ts`).
- Adding events from the manage page and cancelling a pass registration (the
  manage page or the pass's ticket) lock the `Pass` row `FOR NO KEY UPDATE`
  before reading what the pass holds, so "activities need main entry" is
  checked and applied in one transaction (`lib/core/passMainEntry.ts`); the
  ticket's own cancel refuses a main entry an activity still needs.
- A walk-in scan locks the one `Event` row `FOR UPDATE`, counts places and
  creates and checks in the registration in the same transaction. Undoing a
  walk-in's check-in takes the `Event` row `FOR UPDATE` before anything else
  (other check-ins and undos hold it `FOR KEY SHARE`, which only settings
  changes taking `FOR UPDATE` exclude), because it deletes the
  registration and may promote from the waitlist. Walk-in paths take no
  group lock.
- Removing personal details locks the `EventGroup` row, then every member
  `Event` row `FOR SHARE` in id order, before checking that everything has
  ended, so an end-date change (`updateEvent`, `Event` `FOR UPDATE`) either
  commits first and is seen, or waits.

Locks are always taken group first, then events in id order, so these paths
never deadlock with each other.

## Publishing

Owners and admins publish or unpublish a group from its page
(`setEventGroupPublished` in `lib/core/eventGroups.ts`). Publishing needs at
least one **open** event in the group (published, website released, not
ended, sign-ups not closed, and not walk-in only: the same rule as the
public page), so the page never opens with nothing to register for. When **Activities need a main-entry
event** is on, at least one open main-entry event is needed too.
Unpublishing closes the group page, new bookings and lost-pass requests
(which only work on published groups): existing passes keep scanning at
every event they are registered for, and their manage links keep working.

## Short links

A group can have a short link, `/{shortCode}`, like an event's
([Routes](ROUTES.md), `/:shortCode`): the same 7-character code shape, made
and replaced only by owners and admins from the group's dashboard page
(`createEventGroupShortLink` and `regenerateEventGroupShortLink` in
`app/actions/shortLink.ts`, audited as `EVENT_GROUP_SHORT_LINK_CREATED` and
`EVENT_GROUP_SHORT_LINK_REGENERATED`). It redirects to the group page only
while the group is published; for an unpublished group it is the same
not-found as an unknown code, so it never reveals a group's address. It
follows slug changes, regenerating stops the old code at once, and deleting
the group frees it. Events and groups share the one namespace: the actions
never give a group a code an event uses, or the reverse
(`lib/shortLinkResolve.ts` checks events first). The mobile API's
`GET /api/mobile/v1/public/short/:code` resolves event codes only; a group's
code is NOT_FOUND there.

## Page visits

A grouped event registers only through its group, so the group page is where
posters and posts send people. Its visits are counted like an event page's
([Features](FEATURES.md), "Page visits"), without cookies, as daily totals,
and under the same super-admin switch:

- **What is counted.** Views of a published group's page
  (`/{orgSlug}/g/{groupSlug}`), sent by `GroupPageVisitBeacon` as
  `POST /api/visits` with the group id `g` (the body names exactly one of `e`
  or `g`; a strict union refuses both or neither). The beacon is never
  rendered for an owner or admin of the organisation (the people who can
  manage the group), published or preview (`loadGroupPageForViewer` in
  `lib/groupPageViewer.ts`), and the server counts a group only while it is
  published, whatever the browser sends. Do Not Track, Global Privacy
  Control, crawlers, the same-origin rule, the per-address rate limit and the
  always-empty `204` are the same as for events.
- **Entries and sources.** The first view of the group page in a browser tab
  is the entry, with the referring host name or the link's utm values; the
  tab remembers it under its own `sessionStorage` key (`<org>/g/<group>`,
  which can't equal an event's `<org>/<event>` key). A visit that reached the
  group page from another page of this site (such as a grouped event's page)
  counts as a view and its booking as direct.
- **Short links.** A visit through the group's short link is counted at the
  redirect (`recordGroupShortLinkVisit`, after the redirect is sent), only for
  a published group.
- **Bookings.** The registration form sends the remembered source with the
  booking (`visit`, taken off before the strict booking schema), and the
  action credits it with `after()` only when a booking was actually created:
  never for "you already have a booking", a refused booking, a malformed
  source or Do Not Track. **One booking counts as one sign-up**, however many
  people (a parent and children) or events it holds, because the question is
  which posts bring people to register, and a family booking is one decision.
  The group's events get no visit or sign-up counts from the group page.
- **Storage.** `EventGroupPageDailyStat` and `EventGroupTrafficSource`
  (cascading on `EventGroup`, the same CHECKs and 50-sources-a-day cap as the
  event tables), flushed by the same `flushPageAnalytics` pass. Redis keys
  are `yuyu:pa:g:*` with their own queue `yuyu:pa:g:dirty`; event keys are
  unchanged. The visitor hash includes `g:` and the group id, so one person
  on a group and on one of its events counts once on each.
- **Where it shows.** A **Page visits** card on the group's dashboard page
  (owners and admins only, as the page is): views, visitors, the share of
  entries that booked, short-link visits, the 30-day chart and the sources
  with their bookings. Organisation analytics adds the group pages of the
  groups that any event in the chosen period belongs to (a group counts in a
  period when one of its events started in it; its visits are all-time, like
  the events' own).

## Registration form

The events in a group register through the group's form, so their own
**Registration form** and **Where people stop** cards would stay empty. The
group page's form is counted instead, the same way as an event's form
([Features](FEATURES.md), "Registration form"), under the same super-admin
switch (**Count page visits and registration form use**), into the group's
own tables rather than any one event's, because one booking can cover several
events.

- **Steps.** Opened, started, needed a fix (Register was pressed and the
  form's own checks flagged questions), sent, then **new booking** (and how
  many of those came from a phone), **already registered**, or refused
  (registration closed, an answer had a problem, too many attempts, or
  something else), and left the form without booking, with the last and the
  furthest question touched. "Already registered" is counted apart from new
  bookings, so a repeat request never inflates the completion rate. **One
  booking request counts once**, however many people (a parent and
  children) or events it holds, as for [page visits](#page-visits). The
  funnel's first step, page views, comes from the group page's visit
  counts.
- **What is sent.** Browser steps go to `POST /api/form-events` with the
  group id `g` instead of the event id `e`. Only question keys
  (`EventGroupField.key`, `q:<key>`) and fixed built-in codes are sent and
  stored, never anything typed. The built-in parts of the group form are
  name (`b:name`), email (`b:email`), event choice (`b:events`), the minor
  or adult question (`b:minor`), guardian details (`b:guardian`), the
  parent's phone (`b:phone`), guardian consent (`b:consent`) and children
  (`b:children`). **Every child's part of the form shares the one
  "Children" entry**, never one per child; a group question asked of a
  child keeps its own question key. No cookie is read or set.
- **Outcomes** (sent, new booking, already registered, refused) come from
  the group booking action. The tracking data is taken off before the
  booking is checked, and counting is best effort, so it can never block or
  change a registration.
- **Who is not counted.** The organisation's owners and admins, previews of
  an unpublished group, crawlers, browsers with Do Not Track or Global
  Privacy Control, and everyone while the super-admin switch is off.
- **Storage.** `EventGroupFormDailyStat` (per group and UTC day) and
  `EventGroupFormFieldDailyStat` (per group, day and question key: left
  here, furthest reached, needed a fix), cascading on `EventGroup`, with the
  same CHECKs and 250-keys-a-day cap as the event tables. Counters are
  batched in Redis under their own keys (`yuyu:fga:`, apart from the event
  form's `yuyu:fa:`) and added to PostgreSQL by the scheduler once a minute,
  as for events.
- **Where it shows.** Two cards, **Registration form** and **Where people
  stop**, on the group's dashboard page next to the [group
  analytics](#group-analytics) (owners and admins only, as the page is).
  Questions where fewer than 3 people stopped or needed a fix are added up
  under "Other questions", as on the event cards. A grouped event's own
  Analytics tab shows a short note pointing to the group's page for its
  registration form numbers.

## Scanning

Every place that reads a ticket code uses one resolver,
`lib/core/passScan.ts`:

1. The scanned value is first tried as an ordinary registration's code
   (`scannedTicketWhere`): its check-in code (`RSVP.scanCode`, `yyp_t_`…),
   or the ticket token that QR codes issued earlier hold
   ([Ticket check-in codes](SECURITY.md#ticket-check-in-codes)), so
   existing tickets behave exactly as before.
2. Otherwise, if it has the pass scan-code shape (`yyp_` plus 160 random
   bits) and is not a ticket's check-in code, it is looked up as a
   `Pass.scanCode` whose group is this event's group (and so the same
   organisation).
3. The pass resolves to this event's own registration for that pass, which
   then goes through the normal status gate and `commitCheckInProjection`.
   The check-in is recorded for this event only; the person's registrations
   at other events of the group are untouched, and a second scan answers
   "Already checked in".
4. A valid pass of this group with no registration for this event answers
   **Not registered for this event** (`NOT_REGISTERED`; 409 on the mobile
   API and the PIN station), except at an event that takes walk-ins, where
   the desk and an allowed station offer to add them (see [Walk-in
   entry](#walk-in-entry)).
5. An unknown code, and a pass from another group or organisation, get the
   same answer as an unknown ticket, so a scan never reveals whether a pass
   exists elsewhere. Events outside any group never resolve passes.

Where it applies:

| Surface | Where |
| --- | --- |
| Check-in desk and mobile API scan/preview | `resolveRsvpForToken` in `lib/core/checkin.ts` |
| PIN venue station | `previewToken` in `app/api/check-in/station/route.ts` |
| Food, swag and other check-in lists | `checkInToListForUser` in `lib/core/checkinLists.ts` |
| Offline roster | `downloadOfflineCheckInRosterForUser` adds `passScanCodeHash` (SHA-256) to pass registrations (the raw `passScanCode` only in the mobile roster, deprecated); `matchOfflineAttendee` in `lib/offline-checkin.client.ts` matches the hash of the scan |
| Printed badges | the desk result's `checkInQrToken` is the pass scan code for a pass registration, and the registration's own check-in code otherwise (`badgeQrValue`); never the ticket token |

Offline rosters saved before this change carry no pass codes (and no
`version`); scanning a pass against one asks the operator to refresh the
roster instead of saying the ticket is unknown. The mobile roster DTO gains
an optional `passScanCode`, handled like `ticketToken`. Since roster version
5 (mobile contract 1.4.0) rows carry `ticketTokenHash` and `passScanCodeHash`
instead: the web desk receives only the hashes and hashes each scan with Web
Crypto before matching; the mobile roster keeps the raw pass code,
deprecated. Roster version 6 (mobile contract 1.12.0) adds `scanCodeHash`,
the hash of an ordinary registration's check-in code, and no roster carries
a ticket token ([Ticket check-in codes](SECURITY.md#ticket-check-in-codes)).

Offline check-in: a cancelled registration is not in the offline roster, so
a pass whose registration for this event was cancelled shows "This pass isn't
in the offline roster" offline, where the online desk shows the cancellation.
A roster records whether the event is in a group (`isGrouped`), so offline
pass codes at events outside any group are answered like unknown tickets.

The scan code is a bearer value for staff check-in only: it never opens a
page, and it is never logged, audited, or sent to analytics or webhooks.

### Main-entry note

When a pass is scanned or checked in at an **activity**, staff see a small
note, **Not checked in at main entry today**, if the group has a main
entry running today and that pass has no check-in there today
(`lib/core/mainEntryNote.ts`, rules in `lib/mainEntryNoteRules.ts`). The
note never blocks or delays entry, and it appears whether or not
**Activities need main entry** is on.

- **Today** is the calendar date in the group's time zone. A main entry
  runs on every date from the date it starts to the date it ends, in that
  zone. Only published main entries count.
- A main entry with per-day check-in ([DAILY_CHECK_IN.md](DAILY_CHECK_IN.md))
  counts only today's day check-in, using its own operating day (the day a
  scan there would record). Any other main entry counts its one
  whole-event check-in.
- Groups with no main entry today, main-entry events themselves, events
  outside a group and tickets without a pass never show the note, and cost
  no extra query. Otherwise it is one indexed query, limited to this
  organisation, this group and this pass.
- It appears on the desk's confirm dialog and result panel (scan and
  search), on the PIN station (its response gains only this one boolean
  about other events), and as the optional `notAtMainEntryToday: true` on
  mobile `CheckInResult` and `CheckInPreview` (contract 1.2.0,
  [MOBILE_API.md](MOBILE_API.md)). Offline scans and check-in lists don't
  show it, and offline rosters gain nothing.

## Walk-in entry

Open events need no registration: the host scans each pass at the door, and
each scan adds the person to the event and checks them in. Core in
`lib/core/walkInEntry.ts` (admission) and `lib/core/walkInSettings.ts`
(settings), rules in `lib/walkInRules.ts`.

### Settings

On the event's **Check-in** tab, **Check-in settings**, for events in a group
only (people carry a pass only there):

| Setting | Default | Who | Meaning |
| --- | --- | --- | --- |
| **Entry** (`entryMode`) | Registration only | organisation owners and admins (a co-organiser's **Edit details** grant is not enough) | `REGISTRATION_ONLY`: a scan never adds anyone. `WALK_IN`: no online registration; the group page shows "No registration needed" and the form doesn't offer the event. `BOTH`: online registration and walk-ins. |
| **Places held for walk-ins** (`walkInPlaces`) | none | same | `BOTH` only, below the capacity. Online registration stops at `capacity - walkInPlaces`. |
| **Door station can add walk-ins** | off | organisation owners and admins (like the station itself) | Lets the PIN station add walk-ins. |
| **Door station can add walk-ins when full** | off | same | Lets the station override capacity; needs the switch above. |

An event outside a group is always registration only, whatever its stored
mode (`effectiveEntryMode`), so leaving a group switches walk-ins off.
Changes are audited (`EVENT_ENTRY_MODE_UPDATED`,
`EVENT_STATION_WALK_INS_UPDATED`) and take the `Event` row lock.

### Places

- Walk-ins use any free place up to `Event.capacity` (unlimited when there
  is none). Confirmed places count every confirmed registration except crew.
- In `BOTH`, an online registration (group page or manage page) waits when
  the event is full **or** the confirmed registrations that are not walk-ins
  have reached `capacity - walkInPlaces`. The group page shows the smaller
  of the two as places left. Walk-ins never use up the online share, and
  online registrations never use the held places.
- `reserveRsvp` needs no change: grouped events take registrations only
  through the group (`PASS_REQUIRED`).
- **Staff confirmations.** Promoting from the waitlist, approving,
  re-accepting and Undo restore of an online registration follow the same
  online rule as registration (`lib/eventPlaces.ts`, used by
  `confirmRsvpWithinCapacity` and `hasCapacityToRestoreConfirmedRsvp`),
  so the held places stay for the door; the refusal reads "Event is still at
  capacity, or only places held for walk-ins are left." Door actions (a
  walk-in, or confirming a waitlisted pass at the door) use any free place up
  to the capacity, and restoring a deleted walk-in counts only the capacity.
- **Automatic promotion.** When a confirmed place is freed (a cancellation,
  including the pass manage page, or an undone walk-in), the oldest
  waitlisted registration is confirmed only when the event has a free place
  and, in `BOTH`, the online share has room (`promoteOldestWaitlistedTx`). A
  capacity override can leave more people confirmed than the capacity; then
  a cancellation promotes nobody until the count is back below it.
- **Editing the capacity.** `updateEvent` refuses only *lowering* the
  capacity below the confirmed places, so an event over capacity after an
  override can still be edited. In `BOTH` with places held for walk-ins,
  the capacity must stay above `walkInPlaces` (and can't be removed): "This
  event holds 5 places for walk-ins, so its capacity must be more than 5.
  Lower the places held for walk-ins in Check-in settings first."

### Admitting a pass at the door

`admitWalkIn` runs in one transaction under `SELECT … FOR UPDATE` on the
`Event` row:

1. Re-read the entry settings, and resolve the code as this group's pass
   (another group or organisation: the unknown-ticket answer).
2. An existing confirmed registration is simply checked in (whatever the
   mode), so a repeat scan, or a second device, answers "Already checked
   in" and never creates a second registration (`(eventId, passId)` is also
   unique).
3. Otherwise walk-ins must be allowed (`WALK_IN`/`BOTH`; at the station also
   `stationCanAdmitWalkIns`) and the event published, or the answer stays
   **Not registered for this event**.
4. Count confirmed places. With room: create a `CONFIRMED` registration
   with `isWalkIn = true` (or confirm a waitlisted one, which keeps
   `isWalkIn = false`) and check it in through `commitCheckInProjectionTx`
   in the same transaction. Full: answer **Full: 20 of 20 places taken.**
   (`CAPACITY_FULL`) and write nothing.
5. An override past capacity is allowed at the signed-in desk only for
   registration managers: organisation owners and admins, or a
   collaborator with `MANAGE_REGISTRATIONS` on the event (as well as the
   `CHECK_IN` grant that opens the desk). The role and grant are re-read
   under the same `Event` lock, so an override from anyone else is answered
   **Full** and nothing is written. Desk staff with only `CHECK_IN` add
   walk-ins while there is room and see **Full** without the override
   button. At the station an override needs `stationCanOverrideCapacity`
   (unchanged). It is recorded as
   `EVENT_WALK_IN_CAPACITY_OVERRIDE` (event id, places taken, capacity,
   whether by the station) in the same transaction.
6. After commit: `registration.created` (or `registration.status_changed`
   for a waitlist confirmation), then the live ticket update and
   `checkin.created`. If the check-in can't be written (per-day settings
   changed mid-scan), the whole transaction rolls back.

Per-day events ([DAILY_CHECK_IN.md](DAILY_CHECK_IN.md)) check the walk-in
in for the desk's chosen day or the station's today, with the same
future-day refusal as other check-ins.

Surfaces: the desk calls `previewWalkIn`/`admitWalkIn`
(`app/actions/checkin.ts`) when a scan answers `NOT_REGISTERED`, or when the
preview of a waitlisted pass carries `walkInPromotion`; the PIN station has
the `previewWalkIn` and `admitWalkIn` actions (409 `NOT_REGISTERED` when not
allowed, 409 `CAPACITY_FULL` with `placesTaken` and `capacity`). The mobile
API is unchanged: it still answers `NOT_REGISTERED` and never adds walk-ins.

### Undo

Undoing the check-in of a walk-in registration (`isWalkIn`) also deletes the
registration once no check-in is left (on per-day events, no day), which
frees the place. This happens inside the undo transaction
(`commitUndoCheckInProjectionTx`), so the desk, station and mobile undo all
behave the same, except that the PIN door station undoes only check-ins a
station made in the last 10 minutes and deletes only walk-ins a station
added in that time (an older walk-in keeps its registration); it is audited as `EVENT_WALK_IN_REMOVED` and raises
`registration.status_changed` (`CANCELLED`) after commit. Undoing a
registration made online, or confirmed from the waitlist at the door, keeps
the registration. In events that take online registration (`BOTH`, or a
walk-in left behind after switching to registration only) the freed place
then moves the waitlist, as a cancellation does, within the online share
("Automatic promotion" above), raising `registration.status_changed`
(`CONFIRMED`) for the promoted registration. In `WALK_IN` events the freed
place is for the next person at the door.

### Offline

Walk-ins need a connection, because places are counted under the lock. The
offline roster carries `walkIns`; offline, scanning a pass that isn't in the
roster at such an event says "Walk-ins need a connection" and nothing is
queued. Registered people still check in offline as before.

## Fast scan mode

A per-device switch, **Fast scan**, on the signed-in desk and the PIN door
station (off by default; stored in the browser's `localStorage`, never on
the server). When it is off, the desk works exactly as before.

- **No confirm tap.** Each scan (camera or typed code) makes one call:
  `fastScan` (`fastScanForUser` in `lib/core/checkin.ts`) at the desk, the
  station's `fastScan` action at the station. A ticket, or a pass registered
  here, is checked in as a confirmed preview would be. At an event that takes
  walk-ins (and, at the station, only with **Door station can add
  walk-ins**) a pass goes through `admitWalkIn`, so it is added, confirmed
  from the waitlist or checked in under the Event lock. Fast scan **never**
  uses the waitlist override or the capacity override: those stay in the
  normal flow, so a host must turn fast scan off to let someone in past a
  full event.
- **Results.** A large result for about a second (`FAST_SCAN_RESULT_MS`),
  then "Ready to scan": **Checked in** (green), **Added and checked in**
  (dark), **Already checked in** (grey), **Full** with the count (red),
  **Not registered** (marigold) and **Not checked in** with the reason. Each
  has its own icon, words, tone and vibration pattern, so the status never
  relies on colour alone; the result is an `aria-live` status. Sound can be
  muted with the **Sound** switch (also per device); the entrance animation
  only runs under `prefers-reduced-motion: no-preference`.
- **Repeats.** The same scanned code is ignored for a few seconds
  (`FAST_SCAN_REPEAT_MS`), and scans are ignored while a result is on screen
  or a request is in flight, so one badge held up isn't read again and
  again. A typed code is never held back.
- **Count.** The event name and a live count stay on screen: "18 of 20
  checked in", against the capacity at events that take walk-ins and the
  confirmed guests otherwise, from the server's numbers plus this device's
  own scans until the next refresh.
- **Undo.** **Undo last scan** undoes the last check-in this device made in
  fast scan (the ordinary undo, so a walk-in's registration is removed and
  its place freed).
- **Offline** (desk only): registered guests check in from the saved list
  and queue as usual; a pass that isn't in the list says walk-ins need a
  connection, and nothing is queued. Offline check-ins have no Undo until
  they sync.
- ID card printing is skipped in fast scan; the badge flow needs the normal
  flow.

Rules in `components/checkin/fastScan.ts` (unit tested); the screen is
`components/checkin/FastScanStatus.tsx`.

## Audit

Actions are recorded without personal data: `EVENT_GROUP_CREATED`,
`EVENT_GROUP_UPDATED` (with the four settings), `EVENT_GROUP_DELETED` (with
the number of detached events), `EVENT_GROUP_EVENT_ADDED` and
`EVENT_GROUP_ROLE_CHANGED` (event id and role), `EVENT_GROUP_EVENT_REMOVED`,
`EVENT_GROUP_FIELD_CREATED`, `EVENT_GROUP_FIELD_UPDATED`,
`EVENT_GROUP_FIELD_DELETED`, `EVENT_GROUP_FIELDS_REORDERED`,
`EVENT_GROUP_PUBLISHED`, `EVENT_GROUP_UNPUBLISHED` and
`EVENT_GROUP_PERSONAL_DATA_REMOVED` (counts only). Walk-in entry adds
`EVENT_ENTRY_MODE_UPDATED`, `EVENT_STATION_WALK_INS_UPDATED`,
`EVENT_WALK_IN_CAPACITY_OVERRIDE` and `EVENT_WALK_IN_REMOVED`.

## Removing personal details

Once a group is over, its owners and admins can delete the personal details
collected through it that are not needed for attendance records
(`removeGroupPersonalData` in `lib/core/groupPersonalData.ts`; **Remove
personal details** at the foot of the group's page, behind a confirmation).

| Removed | Kept |
| --- | --- |
| Each pass's minor flag (`isMinor` becomes false), guardian name, guardian phone and a child's age | Bookings with the contact's name and email, passes and their names and QR codes |
| Each booking's guardian consent time and wording version | Every registration, its status and check-in time |
| Every answer to the group's questions (`PassAnswer`), per person and per booking | Check-in history, per-day check-ins and check-in list records, so attendance counts and reports don't change |

Rules:

- **Only after the end.** It is refused until both the group's end and the
  end of its last event have passed ("You can remove personal details once
  the group and all its events have ended.").
- **Owners and admins, one organisation.** The gate of every group action
  plus `guests.removeData`, which no custom role holds, and a sign-in within
  the last 10 minutes (`reauthRequired`); others don't see the button. A
  group of another organisation is "Event group not found."
- **One transaction under the group row lock** (`FOR UPDATE`), which also
  waits for any booking in flight.
- **Idempotent.** Running it again removes nothing more, says so, and keeps
  the first removal time.
- **Says what it removed**: how many people's minor and guardian details,
  consent records and answers.
- **Marks the data as removed.** `EventGroup.personalDataRemovedAt` records
  when (shown on the group page) and each booking gets
  `PassBooking.dataRemovedAt`, so the personal data export reports
  `personalDetailsRemovedAt` and `isMinor: null` ("no longer known") rather
  than blanks that look as if nothing was ever asked. Guests · People
  (**Personal details: Removed on …**) and the attendee CSV (**Minor**:
  `Removed`) do the same; any new place that shows these fields must too.
- **Audited without personal data**: `EVENT_GROUP_PERSONAL_DATA_REMOVED`
  with the three counts.

It is an organiser's action, never automatic, and no migration removes
anything. The privacy page's optional children's section (super-admin
settings, see [Configuration](CONFIGURATION.md#privacy-page)) describes this
step to the people registering.


An organisation [retention policy](RETENTION.md) goes further, on a
schedule: after the chosen period it anonymises each booking (contact, the
people on it, ages, guardian details and answers) and its pass registrations
through the personal data registry, counting from the group's end. Events in a
group follow the group and cannot set their own shorter period.
## Group analytics

The group's dashboard page (`/dashboard/:orgSlug/groups/:groupId`, owners and
admins only, like the rest of the page) has a **How the group is going**
section (`components/event-groups/GroupAnalyticsSection.tsx`). The loader,
`loadGroupAnalytics` in `lib/eventGroupAnalytics.ts`, finds the group inside
the organisation (another organisation's group id gives nothing, and the
page is a 404) and aggregates everything in PostgreSQL; the pure helpers
are in `lib/eventGroupAnalyticsMetrics.ts`. It shows:

| Part | What it counts |
| --- | --- |
| Key numbers | Bookings (with the average people per booking), passes, places taken (with the average events per pass) and walk-ins (with their share of places). |
| **From pass to activity** | Every pass, then passes checked in at a main entry, then those of them also checked in at an activity. A group without a main entry goes straight to passes checked in at an activity; one without activities stops at the main entry. Passes holding no place right now (every place cancelled, or walk-in only so far) are counted beside it. |
| **Walk-ins and pre-booked** | Confirmed places added at the door by a pass scan (`RSVP.isWalkIn`) against places registered online, and how many of those pre-booked places were checked in. |
| **Bookings over time** | Bookings and passes per day by when they were created, in the group's timezone, from the first booking day to the last (runs of days once the span passes 28 columns). |
| **People per booking** | Bookings by how many passes they hold: 1, 2, 3, 4, 5 or more. |
| **Children and minors** | Passes marked `isChild` and `isMinor`, and children's ages (`Pass.age`) in buckets 0–4, 5–9, 10–14, 15–17, 18 or over, and "age not given". |
| **Each event** | Every member event: places taken against capacity (with the share full), waitlist, pre-booked places, walk-ins, check-ins, and for an activity its **uptake**: the share of passes holding a main-entry place that also hold a place at the activity. Each title links to the event's Analytics tab. |
| **Check-ins per day** | Check-ins at main entries and at activities per day in the group's timezone. A per-day check-in event counts each operating day (`RsvpDayCheckIn`); any other event counts the day of `RSVP.checkedInAt`. |

Rules:

- **Counts only.** The loader never selects names, contact emails, scan
  codes, view or manage tokens, guardian details or answers.
- **Small groups are hidden.** In people per booking, children, minors and
  age buckets, a count of 1–4 shows as "fewer than 5", so a bucket never
  points at one or two people. Totals already on the page (passes, places
  per event) are shown as they are.
- **Crew are left out** everywhere. **Draft and cancelled events** are
  listed in the events table, marked "not in totals", and left out of every
  total, the funnel, uptake and check-ins per day. Bookings, passes,
  children and ages belong to the group and are counted whatever their
  events' status.
- **Current numbers, not history.** Cancelling a place deletes its
  registration, so cancellations can't be counted; the section says so.
  Waitlist and places are as they are now.
- **After personal details are removed** ([Removing personal
  details](#removing-personal-details)), bookings, passes, places and
  check-ins are still counted; the card says minor flags and ages may no
  longer be.
- Each query is bounded by the group: at most 200 member events, one row
  per pass for the funnel, and at most 731 days of bookings and check-ins.

## Planned

Nothing else is planned for event groups right now.

## Testing

- Unit: `tests/unit/event-group-rules.test.ts` (eligibility rules, settings
  limits and defaults, event ordering), `tests/unit/pass-tokens.test.ts`
  (secret formats and shape checks), `tests/unit/group-pass-guards.test.ts`
  (409 `PASS_REQUIRED`, reserved slugs, private `/pass/` pages) and
  `tests/unit/group-pass-pages.test.ts` (ticket redirect, no attendance
  confirmation on grouped events).
- PostgreSQL: `tests/integration/event-groups.db.test.ts` (tenant
  isolation, eligibility under the lock, the grouped-event guards, delete
  and remove rules, questions), `tests/integration/group-passes.db.test.ts`
  (booking, places and waitlist under concurrent registrations, repeat
  emails, lost passes, the pass and manage pages),
  `tests/integration/group-booking-children.db.test.ts` (a parent and
  children per booking, limits, names and consent, children off, never
  splitting a booking, races for the last places, ages and the parent's
  phone, legacy multi-adult bookings, cancelling one person or the whole
  booking, print links, tenant isolation) and
  `tests/integration/group-pass-guards.db.test.ts` (`PASS_REQUIRED`, reserved
  slugs, guest edits, Undo, feedback, attendance confirmation).
- PostgreSQL: `tests/integration/group-personal-data.db.test.ts` (removing
  personal details: roles, tenant isolation, refused before the end, what is
  removed and kept, idempotence, audit, the personal data export).
- PostgreSQL: `tests/integration/pass-scan.db.test.ts` (one pass at three
  events, already checked in, `NOT_REGISTERED`, other groups and
  organisations, old tickets, PIN station, lists, offline roster, badges,
  publishing).
- PostgreSQL: `tests/integration/walk-in-entry.db.test.ts` (10
  simultaneous scans for 5 places admit exactly 5, double scans, the full
  answer and audited override, only registration managers overriding at
  the desk, waitlist confirmation, `BOTH` quota,
  registration-only refusal, tenant isolation, undo freeing the place, per-day
  walk-ins, the PIN station switches, settings permissions, publishing).
- Unit: `tests/unit/walk-in-rules.test.ts` (place rules) and
  `tests/unit/fast-scan.test.ts` (fast scan results, repeats, count).
- PostgreSQL: `tests/integration/fast-scan.db.test.ts` (tickets and passes
  without a confirm step, walk-ins until full with no override, no waitlist
  override, isolation, undo, the PIN station).
- End to end: `tests/e2e/walk-in-entry.spec.ts` (a host with only the PIN
  link fills an open event) and `tests/e2e/fast-scan.spec.ts` (the same in
  fast scan mode, with the count, Full, Undo and the per-device switch).
- Unit: `tests/unit/offline-pass-match.test.ts` (offline roster matching,
  including rosters saved before pass codes).
- Unit: `tests/unit/activity-overlap.test.ts` (overlap rules: touching
  ends, time zones, day-long and multi-day activities) and
  `tests/unit/main-entry-note.test.ts` (which main entries run today, per-day
  main entries). PostgreSQL: `tests/integration/main-entry-note.db.test.ts`
  (desk, PIN station and mobile API; checked in or not, per-day main entry,
  no main entry today, other groups, organisations and passes).
- End to end: `tests/e2e/event-groups.spec.ts` (the organiser screens) and
  `tests/e2e/group-passes.spec.ts` (registering on the group page, the pass,
  a waitlist for one full activity, cancelling from the manage link) and
  `tests/e2e/group-booking-children.spec.ts` (the form-first page at 390 and
  1280 px; a parent registers two children with different activities; three
  passes and the print page).
- Unit: `tests/unit/group-booking-places.test.ts` (the never-split rule and
  print links) and `tests/unit/booking-guest-list.test.ts` (the answer
  filter).
- PostgreSQL: `tests/integration/booking-checkin.db.test.ts` (Check in all
  with one record per person, per day, no override, permissions and tenant
  isolation; the guest list details, the answer filter and the CSV
  columns) and `tests/integration/booking-checkin-anywhere.db.test.ts`
  (Check in all at the PIN station: companions only for a scanned pass, the
  booking only from a scanned code, waitlist skipped, today's day, tenant
  isolation, no tokens or emails of the others; the offline booking key).
- Page visits: `tests/unit/page-analytics.test.ts` (the `e`/`g` body union,
  group store keys and counts kept apart from events),
  `tests/unit/short-link-resolve.test.ts` (a group short link visit counted
  after the redirect, never for an unpublished group),
  `tests/unit/group-booking-visit-credit.test.ts` (the visit is stripped
  before booking and credited once, only for a created booking),
  `tests/integration/group-page-analytics.db.test.ts` and
  `tests/e2e/group-page-visits.spec.ts`.
- Registration form: `tests/unit/form-analytics.test.ts` (the group body,
  the group form's built-in codes, children as one `b:children`, booking
  outcomes), `tests/unit/form-funnel-tracker.test.ts` (group storage keys,
  nothing per child stored),
  `tests/integration/group-form-analytics.db.test.ts` and
  `tests/e2e/group-form-funnel.spec.ts`.
- Unit: `tests/unit/offline-booking-check-in.test.ts` (booking key,
  offline companions and queueing). End to end:
  `tests/e2e/station-check-in-all.spec.ts` (one scanned pass, Check in all,
  three checked in).
- Unit: `tests/unit/event-group-analytics.test.ts` (small-count
  suppression, uptake, fill, walk-ins against pre-booked places, the
  funnel, the bookings timeline). PostgreSQL:
  `tests/integration/event-group-analytics.db.test.ts` (organisation
  scoping, crew and cancelled events left out, walk-ins, children and age
  buckets, days in the group's timezone, per-day events, no names, emails or
  secrets). End to end: `tests/e2e/group-analytics.spec.ts` (an owner opens
  the group page and sees the section).

## Known limits

- **Crew and pass registrations.** Adding a crew member checks for an
  existing registration by `guest:<email>` and by account, not by pass. If
  a booking's contact email is added to a grouped event's crew, that person
  gets a crew ticket as well as their pass registration. Organisers can
  remove one of them.
- **Lock order.** Every path that writes pass registrations takes a share
  lock on the `EventGroup` row before locking events (`lockGroupShared` in
  `lib/core/groupPasses.ts`), the same group-then-events order as the
  organiser's group actions, so they never deadlock.
- **Question rules.** A "show only if" rule may only depend on a question
  asked of the same people (each person, or once per booking); a question
  others depend on can't change who answers it. Registration judges
  visibility over all group questions together, so older questions with a
  cross-scope rule still work.

