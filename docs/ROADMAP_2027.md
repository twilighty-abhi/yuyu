# Roadmap 2027: action plan

[Documentation index](README.md) · [Future phases](FUTURE_PHASES.md)

**Status: plan only. Nothing on this page is built.** Written 2026-12-24 for the
owner and for the coding agents who will pick up each item. `AGENTS.md` and
`CLAUDE.md` win over this page on process and security. When an item ships,
move its description to [Features](FEATURES.md) and delete it here.

The 22 features the owner chose, grouped into seven phases, and Phase 8, added on 2026-12-25:

| Phase | Theme | Items | Needs |
| --- | --- | --- | --- |
| 1 | Foundations | 1.1 Permission catalogue · 1.2 Unsubscribe and email preferences · 1.3 Bounce and complaint handling | – |
| 2 | Privacy lifecycle | 2.1 Personal data registry · 2.2 Self-service account deletion · 2.3 Retention policies | 1.2 |
| 3 | Reach | 3.1 Event structured data · 3.2 Calendar feeds · 3.3 Follow an organisation · 3.4 Speaker and sponsor share kits | 1.2, 2.1 |
| 4 | Programme | 4.1 Personal agenda · 4.2 Session check-in · 4.3 "Now and next" screen · 4.4 Call for speakers · 4.5 Speaker portal | 1.1, 2.1, 3.2 |
| 5 | Venue day | 5.1 On-the-spot registration · 5.3 Apple and Google Wallet passes · 5.4 Push notifications | 1.2, 4.1 |
| 6 | People | 6.1 Volunteer shifts · 6.2 Sponsor portal · 6.3 Custom roles and per-action permissions | 1.1, 2.1 |
| 7 | Integrations | 7.1 Machine API writes and wider reads · 7.2 Google Sheets and Notion sync | 1.1, 2.1 |
| 8 | AI assistants | 8.1 Agent reference for email templates · 8.2 MCP server for organisations | 1.2, 7.1 |

Phases 1 and 2 come first because every later feature sends email, holds
personal data or adds a permission, and they make those three things uniform.
After phase 2, phases 3 to 7 can run in any order or in parallel except for the
dependencies in the table. Items inside a phase are independent unless an item
says otherwise.

Sizes: **S** one PR, **M** one or two PRs, **L** two or three PRs, **XL** four
or more PRs. Every PR is its own `feat/<name>` branch from `main`.

---

## 0. Rules for every item

1. **Generic and opt-in.** Any organisation can use it; an organisation that
   never turns it on sees no change. No organisation-specific code or wording.
2. **Free events only.** None of these features takes money. The sponsor portal
   tracks deliverables and leads, never payments or invoices.
3. **Mutations in `lib/core/`**, thin Server Actions, route handlers and mobile
   routes on top. Zod at every boundary, imported from `@/lib/zod`.
4. **Migrations are additive.** New enum values go in the rollback notes of
   `docs/PRODUCTION_RELEASE.md`. Name migrations so they sort after the latest
   one in `prisma/migrations/`. Check the lock each statement takes.
5. **New email kinds** get a category (item 1.2), go in `BULK_OUTBOX_KINDS` when
   an organiser sends them to an audience, and go in a new
   `OUTBOX_KINDS_ADDED_AFTER_1_1` list (create it once, in the first phase-1 PR).
   Each organisation email gets a catalogue kind and a Standard preset in
   `lib/emailTemplates/*`.
6. **No new automatic bulk sends.** Mail to an audience is sent only when an
   organiser presses a button. Mail that answers something the person just did
   (a receipt, a confirmation, a link they asked for) may be automatic.
7. **Bearer values** (portal links, feed links, wallet tokens, booth codes,
   push tokens) are random, at least 128 bits, stored as SHA-256 digests where
   the link only needs checking, never logged, audited, put in webhooks or
   shown in errors.
8. **Personal data contract.** Every new table that holds personal data
   registers itself in the personal data registry (item 2.1): what goes in the
   personal export, what account deletion does, what retention does. Until 2.1
   ships, write the answers in the PR description.
9. **Permissions** go through the catalogue (item 1.1). A new event grant is a
   new `EventPermission` value with a rollback note and a row in
   `docs/PERMISSIONS.md`.
10. **Done means documented**: `docs/FEATURES.md`, the matching design-contract
    doc where one exists, `/help` articles in `content/help/`, `docs/ROUTES.md`,
    `docs/SECURITY.md` for new boundaries, `docs/DECISIONS.md` for deliberate
    choices, `CHANGELOG.md`, the super-admin **Adoption** page
    (`lib/featureAdoption.ts`), and the mobile OpenAPI and fixtures when the
    mobile API changes.
11. **Checks**: lint, `npx next typegen && npx tsc --noEmit`, unit, integration
    on a disposable database, build, and the relevant production-mode e2e specs.
    Public routes, tokens and permissions also need the cross-tenant and
    wrong-role tests listed in `docs/TESTING.md`.

---

## Phase 1: Foundations

### 1.1 Permission catalogue (custom roles, part A) · M

**Built** on `feat/permission-catalogue`: `lib/permissionCatalogue.ts`,
described in [Permissions](PERMISSIONS.md#organisation-permission-catalogue)
and [Features](FEATURES.md#organisations-and-permissions); choices in
[Decisions](DECISIONS.md). Later items add their permissions there.

### 1.2 Unsubscribe and email preferences · L

**Status: part 1 built** (`feat/email-preferences`): categories, `EmailPreference`,
the email key, the token, the headers, `POST /api/email/unsubscribe`,
enforcement at delivery and `{{unsubscribeUrl}}` are described in
[Email preferences](EMAIL_PREFERENCES.md). Part 2 (`feat/email-preferences-ui`)
is the preferences page, Account → Email preferences, the skipped count on the
broadcast confirmation and the organiser's marker and CSV column.

**Problem.** Guests can't stop event or organisation emails, and Gmail and
Yahoo require one-click unsubscribe for bulk senders. Follower emails (3.3) and
push (5.4) need the same preference model.

**Categories** (`lib/email/categories.ts`, every outbox kind mapped; a test
fails on an unmapped kind):

| Category | Examples | Can opt out? |
| --- | --- | --- |
| `essential` | sign-in, password reset, verification, ticket, registration status, event cancelled or moved | No |
| `event_messages` | organiser broadcasts, attendance confirmation, results announcement, speaker and volunteer messages | Yes, per event or the whole organisation |
| `org_announcements` | new events from an organisation you follow (3.3) | Yes, per organisation |

**Data.**
- `EmailPreference`: `emailKey` (HMAC-SHA256 of the normalised address with a
  domain-separated key from `MFA_ENCRYPTION_KEY`, so the table is not a mailing
  list), `organisationId`, `eventId` (nullable = whole organisation),
  `category`, `optedOutAt`. Unique on `(emailKey, organisationId, eventId, category)`.
- No row per email sent. Unsubscribe links carry a signed, versioned token
  `{emailKey, organisationId, eventId, category, issuedAt}` that never expires
  (unsubscribing must always work) and reveals nothing.

**Surfaces.**
- `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
  headers on every non-essential email (RFC 8058), pointing at
  `POST /api/email/unsubscribe` (no login, rate limited, idempotent, answers the
  same for any valid token).
- `/email/preferences/:token`: "Stop emails about *this event*", "Stop all
  emails from *organisation*", re-subscribe. No login; it shows the event and
  organisation names only.
- A footer link in every non-essential email. Organisation email templates get
  a `{{unsubscribeUrl}}` `secretUrl` value; `checkEmailTemplate` warns when a
  layout leaves it out, and the sender then appends the built-in footer.
- **Account → Email preferences** for signed-in users (their verified address).
- Enforcement at delivery time in the outbox worker, not at enqueue: an
  opted-out recipient is dropped and counted in `EventBroadcast.skippedCount`.
  The broadcast confirmation step says how many will be skipped.
- Organisers see an "Unsubscribed from event emails" marker on the guest row
  and a CSV column. They never see the token, and can't re-subscribe anyone.

**Privacy.** Preferences are in the personal export and survive account
deletion (an opt-out must outlive the account; it is keyed by HMAC, not the
address).

**Branch** `feat/email-preferences` (categories and headers), then
`feat/email-preferences-ui`.

### 1.3 Bounce and complaint handling · L

**Status: part 1 built** (`feat/email-bounces`): send-time SMTP
classification, `EmailSuppression`, the hard, soft and complaint rules,
enforcement at delivery, `EventBroadcast.bouncedCount`, the super-admin Email
page (lookup, removal, rates, alert thresholds) and the organiser's marker
are described in [Bounce handling](EMAIL_BOUNCES.md). Parts 2
(`feat/email-bounce-mailbox`) and 3 (`feat/email-provider-events`) add the
other two sources and record through `lib/core/emailSuppressions.ts`.

**Problem.** Mail to dead addresses keeps being sent, which harms the
instance's sender reputation, and spam complaints are invisible.

**Sources** (each optional, configured by the super-admin):
1. **SMTP rejections at send time.** A permanent, recipient-specific 5xx
   (for example `550 5.1.1`) creates a hard-bounce suppression. Already visible
   to the worker; only the classification is new.
2. **Bounce mailbox (IMAP).** Most self-hosters, including the current
   production instance on Gmail SMTP, get bounces as DSN emails, not webhooks.
   The envelope sender becomes `bounces+<outboxId>.<hmac>@<bounce domain>`
   (VERP; needs a catch-all or plus-addressing mailbox). The scheduler polls the
   mailbox, parses DSNs (RFC 3464) and complaint reports (ARF, RFC 5965), and
   matches them to the outbox row. Credentials are write-only and encrypted
   like SMTP.
3. **Provider webhooks** at `POST /api/email-events/:provider` for SES (SNS
   signature check), Postmark, SendGrid, Mailgun and Brevo, each verifying its
   signature; unknown providers are a 404.

**Data.** `EmailSuppression`: `emailKey` (same HMAC as 1.2), `reason`
(`HARD_BOUNCE`, `SOFT_BOUNCE`, `COMPLAINT`, `MANUAL`), `organisationId` for
complaints, `expiresAt` for soft bounces, `source`, `createdAt`.
`EventBroadcast.bouncedCount`; a late bounce moves one from delivered to bounced.

**Rules.**
- Hard bounce: no more non-essential mail to that address on the instance.
  Essential mail the person asked for (password reset, sign-in link) is still
  attempted, because they may have fixed their mailbox.
- Three soft bounces in 7 days: suppressed for 7 days.
- Complaint: opted out of all non-essential mail from that organisation, and
  counted against the organisation.
- Super-admin **Email** page: look up an address (typed in, never listed),
  remove a suppression, bounce and complaint rates per organisation, and an
  operational alert when the complaint rate passes 0.3% or the bounce rate
  passes 5% in a day.
- Organisers see an "Email bouncing" marker on the guest and fix the address
  with the existing edit. They never see bounce message bodies.

**Branch** `feat/email-bounces` (classification, table, SMTP source),
`feat/email-bounce-mailbox`, `feat/email-provider-events`.

---

## Phase 2: Privacy lifecycle

### 2.1 Personal data registry · M

**Shipped** (`feat/personal-data-registry`): see
[Personal data registry](PERSONAL_DATA.md) and [Features](FEATURES.md).
Every later item adds its models to `lib/personalData/registry.ts`; 2.2 and
2.3 call `anonymiseRegistrations`, `anonymiseBookings` and `deleteForUser`
from `lib/personalData/run.ts`, and 2.3 adds its retention scope next to
`eventGroup`.

### 2.2 Self-service account deletion · L

**Flow** (Account → Security → **Delete account**):
1. Re-authenticate (password or Google) and the TOTP code if MFA is on.
2. **Blockers**, listed with links: sole owner of an organisation that has
   other members (transfer ownership first); sole owner of an organisation
   with no other members (offer to delete it too, with the typed-name
   confirmation); an open judging review (submit or leave).
3. Confirmation that lists what happens. Sign-in stops at once
   (`sessionVersion` bump, mobile sessions and push devices revoked), and an
   email to the address says deletion runs in **7 days** with a **Keep my
   account** link. A scheduler job deletes after the grace period.

**What deletion does** (through the registry):
- Upcoming registrations are cancelled through `lib/core/rsvpCancel.ts`, so the
  waitlist, team handover and family rules apply. Crew tickets are removed and
  the organisers told. Registrations made with the same verified address while
  signed out are included.
- Past registrations are **anonymised**, not deleted: name becomes "Deleted
  person", the email is replaced with an unusable placeholder, answers, notes
  and attendance replies are deleted, `userId` cleared. Event counts and
  analytics stay correct.
- Audit events keep their rows with the actor cleared ("Removed account", the
  existing pattern). Judge scores stay, shown as "Removed account".
- Memberships, sessions, accounts, MFA, saved views, drafts, followers, agenda
  items and push devices are deleted.
- Email preferences and suppressions stay (keyed by HMAC).

**Guests without an account.** `/my-data` takes an email and mails a one-hour
link (same answer whether or not the address is known) to a page that lists
that address's registrations and lets the person cancel them or remove their
details from past ones.

**Correction.** Change the account email with verification of the new address.

**Super-admin.** A list of pending deletions and the ability to start one on a
support request, audited.

**Branch** `feat/account-deletion`, `feat/guest-data-requests`.

### 2.3 Retention policies · M

**Shipped** (`feat/retention-policies`): see
[Retention policies](RETENTION.md) and [Features](FEATURES.md). Off by
default (open question 10, recommended option accepted). Owners choose a
period for guests' personal details, with registration answers and feedback
free text optionally sooner; one event can go sooner; the super-admin can cap
every organisation and limit the audit log. A daily job emails owners 14 days
before any removal and anonymises through the registry's `policy` handlers in
batches, including event groups and series dates.

---

## Phase 3: Reach

### 3.1 Event structured data · S

**Built** on `feat/event-structured-data`: see
[Features](FEATURES.md#structured-data-for-search-engines) and
[Decisions](DECISIONS.md) (2026-12-25).

### 3.2 Calendar feeds and "Add to calendar" · M

**Built** in `feat/calendar-feeds` (see [Features](FEATURES.md#calendar-feeds) and [Decisions](DECISIONS.md)). The personal feed lists confirmed registrations; 4.1 adds starred sessions (hook: `loadPersonalFeed` in `lib/calendarFeeds.ts`, reusing `calendarUid("session", id)`).

- **Add to calendar** on the event page, ticket and confirmation: Google and
  Outlook links and an `.ics` download (reusing `lib/calendarInvite.ts`).
- **Organisation feed** `/:orgSlug/calendar.ics` (also offered as `webcal://`):
  published, publicly listed events and series dates, one month back to twelve
  ahead, with `ETag` and cache headers.
- **Programme feed** `/:orgSlug/:eventSlug/schedule.ics` with published sessions.
- **Personal feed**: Account → Registrations → **Subscribe in your calendar**,
  `/cal/:token.ics` with confirmed registrations (and starred sessions after
  4.1). The token is random, stored as a digest, rotatable and revocable. It
  links to event pages, **never ticket links**.
- Stable `UID`s. Add `Event.calendarSequence`, incremented when the time,
  place or status changes, so calendar apps update.

**Branch** `feat/calendar-feeds`.

### 3.3 Follow an organisation · M

**Data.** `OrganisationFollower`: `organisationId`, `userId` (nullable),
normalised `email`, `confirmedAt`, `source` (org page, event page,
confirmation), `createdAt`; unique on `(organisationId, email)`.

**Following.** A **Follow** button on the organisation page and event page and
a tick box on the registration confirmation ("Hear about future events from
*organisation*"). Signed-in, verified users follow at once. Everyone else gets a
confirmation email first (double opt-in), so nobody can sign up someone else.

**Telling followers.** When a public, listed event goes Live, the publish
dialog offers **Email *N* followers about this event**. It is the organiser's
choice, at most once per event, and also available later from the Emails tab.
Kind `follower-new-event`, category `org_announcements`, in
`BULK_OUTBOX_KINDS`. Invite-only, approval-only unlisted and hidden events never
notify.

**Organisers** see the follower count and growth (organisation analytics), not
the list of addresses (see open question 2).

**Elsewhere.** Mobile API follow and unfollow; followers in the personal export
and account deletion; Account → Organisations lists who you follow.

**Branch** `feat/org-followers`.

### 3.4 Speaker and sponsor share kits · M

**Built** in `feat/share-kits` (see [Features](FEATURES.md#share-kits) and [Decisions](DECISIONS.md)). Emailing a sponsor's kit to its contacts shipped with 6.2 part 1 (`feat/sponsor-portal`); emailing a speaker's kit waits for their email address from 4.5 (hook: `shareKitEmailRecipient` in `lib/shareKits.ts`).

- Images made with the existing `lib/og` renderer in three sizes: square
  1080×1080, story 1080×1920, and 1200×627. Speaker: photo, name, session
  title, event, date ("I'm speaking at …"). Sponsor: logo ("Proud partner of
  …"). Attendee: event card ("I'm going to …"), never with the QR or, unless
  they choose, their name.
- Ready-to-copy post text and a tracked link:
  `utm_source=speaker&utm_medium=social&utm_campaign=sp-<speakerId>` (sponsors
  `sn-<sponsorId>`), counted by the existing page-visit sources.
- Routes `/api/share-kit/{speaker|sponsor}/:id?format=` serve only published
  speakers and sponsors of published events, otherwise the shared 404.
- The speaker and sponsor rows in **Event page** get **Share kit** (download,
  copy link, email it to them once their email exists from 4.5 or 6.2).
- Analytics: **Sign-ups by speaker and sponsor links**.
- Organisers can turn kits off and choose a background.

**Branch** `feat/share-kits`.

---

## Phase 4: Programme

### 4.1 Personal agenda · M

- **Data.** `AgendaItem`: `rsvpId`, `sessionId`, `createdAt`; unique pair,
  cascades with either.
- A star on the schedule and session pages. Guests with a registration save to
  the server (from their ticket page or signed in); other visitors star in
  `localStorage` and are offered to keep it when they register.
- **My agenda** on the ticket page and in Account → Registrations, with clash
  warnings that include live delays, and the sessions in the personal calendar
  feed (3.2).
- Organisers see "142 starred" per session in the schedule editor, to pick room
  sizes.
- Mobile API: read and change the agenda.
- Push for changes to starred sessions comes with 5.4.

**Branch** `feat/personal-agenda`.

### 4.2 Session check-in · L

Built on custom check-in lists instead of a new mechanism.
- `CheckInList.sessionId` (nullable, unique, cascade). **Track attendance at
  sessions** in Check-in settings creates a list for each published session
  (and for new ones), with *requires entry check-in* on by default.
- The desk's list switcher groups session lists by room and time.
- **Room mode**: a device set to a room checks scans into whichever session is
  running there (from 15 minutes before to the end, delays included).
- Lists at the PIN door station, limited to the lists the organiser allows.
- Mobile API endpoints for list check-in (today lists are web-only), which also
  closes that gap in `FUTURE_PHASES.md`.
- Analytics: attendance per session, against starred.

Not in v1: per-session places, offline list check-in.

**Branch** `feat/session-check-in`, `feat/check-in-lists-mobile`.

### 4.3 "Now and next" screen · S

**Shipped** on `feat/now-next-screen`: see [Features](FEATURES.md#now-and-next-screen)
and [Decisions](DECISIONS.md) (2026-12-25).

### 4.4 Call for speakers · XL

**Status: part 1 built** (`feat/speaker-call`: the data model, the reserved
`REVIEW_PROPOSALS` grant, call settings, formats, questions, the public form,
the manage link and the receipt; see [Call for speakers](SPEAKER_CALL.md)).
Review and decisions below are still to do.

**Data.**
- `SpeakerCall` (one per event): status (draft, open, closed), `opensAt`,
  `closesAt`, intro text, **anonymous review** switch, proposals per person.
- `SpeakerCallFormat`: name, length in minutes (talk 30, workshop 90,
  lightning 5).
- Questions reuse the registration question builder (a form owned by the call).
- `SpeakerProposal`: title, abstract, details, format, level, status (draft,
  submitted, withdrawn, accepted, waitlisted, rejected, confirmed, declined by
  speaker), submitter name, email, `userId`, `manageTokenHash`, the
  `EventSpeaker` and `EventSession` it became.
- `ProposalSpeaker` for co-speakers; `ProposalAnswer`.
- `ProposalReview`: reviewer, score 1–5, private comment, recommendation.

**People.**
- New event grant `REVIEW_PROPOSALS` (enum value, rollback note): sees
  proposals and reviews only, nothing else. Owners and admins run the call.
- A reviewer never sees a proposal they are a speaker on (as in judging).
- Anonymous review hides speaker names from reviewers.

**Flow.**
1. Public page `/:orgSlug/:eventSlug/call-for-speakers` with the form. Signed
   in, or by email with a link to keep editing (`/proposal/:token`).
2. `proposal-received` receipt (automatic: the person just submitted).
3. Review: list with filters, average score, number of reviews, comments, CSV.
4. Organisers set decisions, then press **Send decisions** (never automatic):
   accepted, waitlisted and rejected emails from editable templates.
5. An accepted speaker confirms from the email, which creates a draft
   `EventSpeaker` and opens the speaker portal (4.5).
6. Accepted proposals wait in an **Unscheduled** tray in the schedule editor;
   placing one creates its `EventSession` (sessions need a time and track).

**PRs.** `feat/speaker-call` (call and public form), `feat/proposal-review`,
`feat/proposal-decisions` (decisions, confirmation, schedule tray).

### 4.5 Speaker portal · L

- `EventSpeaker.email` (nullable, private, never public) and a portal token
  (digest).
- **Invite to portal** (organiser, by hand) emails `/speaker/:token`. Signed-in
  speakers whose verified email matches also see **Account → Speaking**.
- Speakers edit name, headline, bio (sanitised), photo (normal image pipeline)
  and links. The organiser chooses whether edits go live at once or wait for
  review (pending changes in `EventSpeakerRevision`).
- Per session: confirm, see room and time, upload slides. Slides are PDFs up to
  25 MB in private storage, served as downloads with a sandbox CSP, and become
  session resources.
- Organiser-defined private questions (travel, AV needs, dietary).
- The speaker's share kit (3.4).
- Organisers see each speaker's progress: invited, opened, profile complete,
  slides uploaded, confirmed.
- Speaker tickets: see open question 5.

**Branch** `feat/speaker-portal`.

---

## Phase 5: Venue day

### 5.1 On-the-spot registration · M

**Built** on `feat/standalone-walk-ins`: see
[Features](FEATURES.md#on-the-spot-registration) and
[Decisions](DECISIONS.md) (2026-12-25). Overrides at the desk stay with
registration managers, as the owner decided for group walk-ins.

Walk-ins existed only inside event groups. This brings them to standalone
events, reusing `lib/walkInRules.ts` and `lib/core/walkInEntry.ts`.
- `entryMode` and `walkInPlaces` allowed on standalone individual events.
- **Add walk-in** at the desk: name, optional email, and the questions the
  organiser marked **Ask at the door**. Under the `Event` row lock with the
  capacity check; override with the `CHECK_IN` grant, audited. The person is
  confirmed, checked in and, with an email, sent their ticket.
- **Door registration QR**: the organiser shows a QR whose link
  (`/:orgSlug/:eventSlug/door?k=…`) works only from a set time before the start
  to the end. Guests register on their phone even after online registration
  closed (places permitting) and show the ticket at the desk.
- The station's existing `stationCanAdmitWalkIns` switch applies.
- Not in v1: team events, children, offline walk-ins. Mobile API: an add
  walk-in endpoint.

**Branch** `feat/standalone-walk-ins`.

### 5.3 Apple and Google Wallet passes · L

**Version 1 built** on `feat/wallet-passes` (instance settings, static passes,
buttons, confirmation email, per-child passes, venue coordinates): see
[Features](FEATURES.md#wallet-passes) and [Wallet passes](WALLET_PASSES.md).
Version 2 (live updates) below is still to do.

- **Instance settings** (super-admin, write-only, encrypted): Apple pass type
  ID, team ID, signing certificate and key, WWDR certificate; Google Wallet
  issuer ID and service account. Without them the buttons don't show.
- **Add to Apple Wallet** and **Save to Google Wallet** on the ticket page, the
  group pass and the confirmation email, for confirmed tickets only.
- The pass holds the same QR value as the ticket, the event, date, place,
  the organisation, the event colour and cover; children's tickets each get
  their own pass.
- **v1**: static passes, re-download for changes.
- **v2**: live updates. Apple: the PassKit web service (device registration,
  latest pass) with a per-pass authentication token (digest) and APNs pushes
  when the time or place changes, the ticket is cancelled (voided) or checked
  in. Google: patch the pass object.
- Optional venue coordinates on the event (`latitude`, `longitude`) so the pass
  appears on the lock screen near the venue.

**Branch** `feat/wallet-passes`, `feat/wallet-pass-updates`.

### 5.4 Push notifications · L

- **Channels**: web push (VAPID, through the installed web app's service
  worker), Android (FCM HTTP v1), iOS (APNs token auth). Instance settings,
  encrypted.
- **Data.** `PushSubscription`: `userId` or `rsvpId` (guests without an account
  can allow push from their ticket page), `mobileSessionId` (cascade, so "sign
  out everywhere" removes it), platform, encrypted endpoint or token,
  `lastSuccessAt`, `failureCount` (removed after repeated failures).
- **What is pushed**: registration approved or off the waitlist; event
  cancelled or moved; a starred session moved or delayed (4.1); an organiser
  **Send push** next to broadcasts (category `event_messages`, organiser
  action); a new event from a followed organisation (3.3); for organisers, new
  sign-ups awaiting approval (a digest).
- Preferences use the categories from 1.2, per channel.
- Its own queue (`PushMessage`, turn-taking by organisation like email),
  outside the email send rate. Payloads have short text and a deep link, never
  tokens.
- Mobile API: register and remove a device, OpenAPI and fixtures. The Android
  and iOS app changes are planned separately in their repositories.

**Branch** `feat/push-web`, `feat/push-mobile`.

---

## Phase 6: People

### 6.1 Volunteer shifts · L

**Built** on `feat/volunteer-shifts`: see [Volunteer shifts](VOLUNTEER_SHIFTS.md)
and [Features](FEATURES.md#volunteer-shifts); choices in
[Decisions](DECISIONS.md) (2026-12-25). Volunteer certificates with an
`{{hours}}` merge tag remain for later. The original plan:

Builds on crew (`docs/CREW.md`).
- **Data.** `CrewShift`: title, role, place, start, end, people needed,
  description. `CrewShiftAssignment`: shift, crew member, status (assigned,
  signed up, cancelled), check-in and check-out times, hours override.
- **Organisers**: a shift board by day and role, coverage ("needs 6, has 4"),
  clash warnings, meals per day from shifts, hours report and CSV.
- **Crew**: **My shifts** on their crew ticket, and signing up for open shifts
  when the organiser allows it.
- **Shift check-in**: scanning a crew ticket in shift mode at the desk marks
  their current shift.
- Emails: **Send shift schedule** to crew (by hand); a shift-change notice when
  an organiser edits an assigned shift (with a "notify" tick box).
- New event grant `MANAGE_VOLUNTEERS` for volunteer coordinators.
- Later: volunteer certificates with an `{{hours}}` merge tag.

**Branch** `feat/volunteer-shifts`.

### 6.2 Sponsor portal · XL

**Part 1 built** in `feat/sponsor-portal`: contacts with a portal link,
profile revisions with approval, deliverables, the `MANAGE_SPONSORS` grant
and emailing the share kit (see [Sponsor portal](SPONSOR_PORTAL.md),
[Features](FEATURES.md#sponsor-portal) and [Decisions](DECISIONS.md)). Staff
passes, lead capture and the sponsor report remain.

- **Contacts.** `EventSponsorContact`: name, email, portal token (digest).
  **Invite to portal** emails `/sponsor/:token`.
- **Profile**: sponsors edit logo, description and website; changes wait for
  organiser approval (`EventSponsorRevision`).
- **Deliverables**: an organiser-defined checklist with due dates and uploads
  (for example "Banner logo, vector, by 10 January").
- **Staff passes**: sponsors name their booth staff, up to a number the
  organiser sets, who get confirmed tickets outside capacity
  (`RSVP.sponsorId`).
- **Lead capture, attendee-initiated.** Each sponsor has a booth QR
  (`boothCode`). An attendee scans it, sees "Share your name and email with
  *Sponsor*?", chooses what to share and confirms. `SponsorLead` records the
  registration, the fields shared, consent time and text version. Attendees
  can withdraw from their ticket page. Sponsors see and export their leads in
  the portal. **The ticket QR is never used for leads**, because it is a bearer
  secret.
- **After the event**: a sponsor report with section views, website clicks
  (through a counted `/out/sponsor/:id` redirect), booth scans and leads.
- New event grant `MANAGE_SPONSORS`. The privacy policy and terms need an
  update for sharing data with sponsors.

**PRs.** `feat/sponsor-portal` (contacts, profile, deliverables),
`feat/sponsor-staff`, `feat/sponsor-leads`, `feat/sponsor-report`.

### 6.3 Custom roles and per-action permissions (part B) · L

**Built** on `feat/custom-roles`: `OrganisationRole`, `CollaboratorPreset`,
`lib/core/organisationRoles.ts` and **Settings → Roles**, described in
[Permissions](PERMISSIONS.md#custom-roles) and
[Features](FEATURES.md#organisations-and-permissions); choices in
[Decisions](DECISIONS.md).

---

## Phase 7: Integrations

### 7.1 Machine API writes and wider reads · L

**Built (first part):** the reads without personal data, `series:read`,
`programme:read`, `teams:read` and `feedback:read`, the event's
`registrationMode` and `eventGroup`, the per-route rate-limit bucket and the
machine-API OpenAPI contract with its test ([API](API.md), [Features](FEATURES.md)).
Everything below that is not listed here is still planned.

**Reads**, each behind its own scope: series and dates (`series:read`),
sessions and speakers (`programme:read`), teams (`teams:read`), registrations in
every status (`registrations:read`), contact details (`participants:contact:read`),
answers by question key with the field list (`participants:answers:read`),
feedback aggregates without free text (`feedback:read`), and check-in changes
since a cursor (`checkins:read`).

**Writes**:
- `POST /api/v1/events/:id/registrations` through `reserveRsvp`, so capacity,
  waitlist, approval and duplicate rules hold; `notify` decides the
  confirmation email (`registrations:write`).
- Cancel, approve, reject and promote through `lib/core/*`
  (`registrations:manage`).
- Check in and undo (`checkins:write`).
- Create and edit draft events, limited fields (`events:write`); publishing
  needs `events:publish`.
- Grouped events refuse registration writes with `PASS_REQUIRED`.

**Infrastructure**: `ApiIdempotencyKey` (client, key, request hash, stored
response without secrets, 24-hour expiry) for every write; rate limits per
client; every write audited with the API client as actor; webhooks fire as
usual; a machine-API OpenAPI spec with contract tests like the mobile one.
Ticket links are not returned (open question 8).

**Branch** `feat/api-v1-reads`, `feat/api-v1-writes`.

### 7.2 Google Sheets and Notion sync · XL

**Framework shipped** (`feat/integrations-framework`): see
[Integrations](INTEGRATIONS.md) and [Features](FEATURES.md). Settings →
Integrations, the four tables, encrypted credentials, dirty marking, the
worker with turn-taking and quotas, Resync, disconnect and the audit and
outside-retention warnings are in place; the Google Sheets and Notion adapters
plug into `lib/integrations/adapters.ts` through the interface in
`lib/integrations/adapter.ts` and save connections with
`saveIntegrationConnection`. The bullets below remain the plan for those two
PRs.

- Settings → **Integrations** (owners and admins).
- `IntegrationConnection`: organisation, provider, account label, encrypted
  tokens, scopes, who connected it, status.
- **Google**: OAuth with the `drive.file` scope only (files Yuyu creates or the
  owner picks), using the instance Google client with the Sheets API enabled.
- **Notion**: OAuth with an instance Notion app, or an internal integration
  token pasted by the owner.
- `IntegrationSync` per event: target (sheet, or Notion database), chosen
  columns (name, email, status, checked in, team, each answer, …), last sync,
  status, last error. `IntegrationSyncRow` maps each registration to its row or
  Notion page.
- Registration and check-in changes mark a sync dirty. A scheduler worker
  pushes batches every minute (turn-taking by organisation) within Google's and
  Notion's quotas; **Resync** rewrites everything. A removed registration
  deletes its row or archives its page.
- This sends personal data to another service: owners and admins only, columns
  chosen explicitly, audited with the column names, and the screen says that
  data in the sheet is outside Yuyu's retention and deletion. Disconnecting
  revokes the token.

**PRs.** `feat/integrations-framework`, `feat/sync-google-sheets`,
`feat/sync-notion`.

---

## Phase 8: AI assistants

Added by the owner on 2026-12-25.

### 8.1 Agent reference for building email templates · S

**Status: built** (`feat/agent-email-template-guide`): [Agent references](agents/README.md),
[email templates](agents/email-templates.md), `npm run docs:agents` and
`npm run email-template:check`.

**Problem.** `docs/EMAIL_TEMPLATES.md` explains the organisation email
templates to people. AI agents (coding agents working on Yuyu, and assistants
connected through MCP in 8.2) need a precise, self-contained reference so the
templates they draft pass `checkEmailTemplate` and render well in mail clients.

**Scope.**
- `docs/agents/email-templates.md`, written for agents: the template syntax and
  blocks (`lib/emailTemplates/blocks.ts`, `engine.ts`), every kind with its
  values, samples and required value (from `catalog.ts`), what the sanitiser
  keeps and strips (`sanitize.ts`), `secretUrl` values and why they must stay
  links, `{{unsubscribeUrl}}` and the footer fallback (1.2), the layout and
  content split, mail-client rules (table layout, inline styles, 600 px width,
  images with `alt`, dark mode, plain-text part), one worked example per kind
  family, a pre-flight checklist, and how to validate a draft.
- Tables of kinds and values are generated from the catalogue by a script, and a
  unit test fails when the guide and `catalog.ts` disagree, so it cannot drift.
- `docs/agents/README.md` as the index for future agent references, linked from
  `AGENTS.md` and `docs/README.md`. 8.2 serves the guide as an MCP resource.

**Branch** `feat/agent-email-template-guide`.

### 8.2 MCP server for organisations · L

**Goal.** An organisation can connect AI assistants (Claude, ChatGPT, IDE
agents) to Yuyu through the Model Context Protocol, scoped to that one
organisation and to explicit capabilities, using the same core as the machine
API (7.1) so every rule still holds.

**Endpoint.** `POST /api/mcp` (Streamable HTTP transport, stateless, JSON
responses; no server-sent sessions needed in v1) built with the official
`@modelcontextprotocol/sdk`. The organisation always comes from the
credential, never from a tool argument.

**Per organisation.** Settings → **AI assistants (MCP)**, owners only: off by
default; when on, the owner picks which tool groups are allowed. Disabling it
refuses every MCP call at once. The page shows the server URL, setup steps for
common clients and recent use (counts only).

**Authentication, part A.** A machine API credential (7.1) whose client has the
new `mcp:use` scope plus the scopes of the tools it calls. Tools are listed
only when the credential has their scope and the organisation allows their
group, so an assistant never sees tools it cannot call.

**Tools, part A (read).** `list_events`, `get_event`, `list_series_dates`,
`get_programme`, `list_teams`, `get_feedback_summary`, `list_registrations`,
`get_registration_counts`, `list_check_ins`, each a thin wrapper over the
`lib/api/v1` read functions with the same DTOs (never tokens or ticket links),
annotated `readOnlyHint`. Pagination uses the API cursors. **Resources**: the
8.1 email template guide and the organisation's event list. Errors use MCP
tool errors with the API's codes, never stack traces.

**Tools, part B (write).** Over the 7.1 write core: `create_registration`,
`cancel_registration`, `approve_registration`, `reject_registration`,
`promote_from_waitlist`, `check_in`, `undo_check_in`, `create_draft_event`,
`update_draft_event`, `publish_event`, plus email templates:
`list_email_template_kinds`, `get_email_template`, `validate_email_template`
(runs `checkEmailTemplate`, no side effects) and `save_email_template_draft`
(saves, never activates; an owner or admin activates it in the app). Write
tools are annotated `destructiveHint` where they change state, take an
idempotency key, are audited with the API client as actor and are rate limited
like API writes.

**Authentication, part C (OAuth for connectors).** Hosted assistants connect
with OAuth 2.1 instead of a pasted credential: protected resource metadata
(RFC 9728), authorization server metadata (RFC 8414), dynamic client
registration (RFC 7591) with redirect URI validation, authorization code with
PKCE (S256 only), short-lived access tokens and rotating refresh tokens stored
as digests. The consent screen makes the member pick **one** organisation where
MCP is on and shows the scopes; MFA is required when the account has it. The
assistant then acts as that member: every call is checked against the member's
current permissions (catalogue, custom roles) intersected with the granted
scopes, so removing a member or a role takes effect at once. Account →
**Connected apps** lists and revokes grants; the organisation's MCP page lists
connected members and lets the owner revoke them. Registered clients are
cleaned up when unused.

**Security.** Tool descriptions and results are data, never instructions to
the server; inputs are Zod-validated; no tool returns bearer values; personal
data tools need the same scopes as the API (`participants:contact:read`, …);
the personal data registry covers grants and registered clients; cross-tenant
and wrong-scope tests for every tool; the MCP endpoint has the API's
rate limits and fail-closed Redis behaviour.

**PRs.** `feat/mcp-server` (endpoint, settings, part A),
`feat/mcp-write-tools` (part B), `feat/mcp-oauth` (part C).

---

## Open questions for the owner

Answer these before starting the phase named. Each answer goes into
`docs/DECISIONS.md`. The recommendation is the first option.

1. **Follower emails (3.3)**: the organiser chooses at publish (recommended),
   or they go automatically when an event goes Live?
2. **Follower list (3.3)**: organisers see the count only (recommended), or can
   download follower addresses?
3. **Past registrations on account deletion (2.2)**: anonymise (recommended),
   or delete?
4. **Deletion grace period (2.2)**: 7 days (recommended), or immediate?
5. **Speaker tickets (4.5)**: confirmed speakers get a ticket outside capacity
   like crew (recommended), or register like everyone else?
6. **Sponsor leads (6.2)**: attendee-initiated only (recommended), or also a
   separate opt-in "lead QR" on badges that sponsor staff scan?
7. **Push for guests without accounts (5.4)**: allowed from the ticket page
   (recommended), or signed-in users only?
8. **Ticket links in the machine API (7.1)**: never (recommended), or behind a
   separate `tickets:issue` scope for integrators who send their own tickets?
9. **Bounce source for production (1.3)**: the current instance sends through
   Gmail SMTP, so the bounce mailbox is the path that works today. Is a
   catch-all or plus-addressed mailbox available, or will production move to a
   provider with webhooks?
10. **Retention default (2.3)**: off until an owner turns it on (recommended),
    or 24 months by default for new organisations? *Answered: off
    (recommended option accepted by the owner, 2026-12-25).*
