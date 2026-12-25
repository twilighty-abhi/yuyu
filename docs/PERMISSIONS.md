# Event permissions matrix

[Documentation index](README.md)

Who can see and use each part of the event and series dashboards. The server
is authoritative: every Server Action and route handler named below checks
access itself, and hiding a control is never authorisation (see
[Security](SECURITY.md#authorization-and-tenancy)). The dashboards derive what
they show from one helper, `eventCapabilities` / `seriesCapabilities` in
`lib/eventDashboard/capabilities.ts`, computed server-side in
`lib/eventDashboard/context.ts`, so a control is shown exactly when its action
would be allowed. `tests/unit/event-capabilities.test.ts` pins this table.

## Roles and grants

- **OWNER / ADMIN**: organisation owners and admins. They can do everything on
  this page for every event and series in their organisation.
- **MEMBER**: an organisation member. Members can open every event dashboard
  read-only; they act on an event only through a collaborator grant on it.
- **Collaborator (co-organiser)**: a user (usually not a member) holding an
  `EventCollaborator` grant on one standalone event or one series, with one or
  more exact `EventPermission` values. A grant never implies another, and a
  grant never reaches organisation-level operations. Server checks go through
  `canAccessEvent` (`lib/eventAccess.ts`): OWNER/ADMIN, or the exact grant on
  that event or series. A member who also holds a grant gets the grant.

Grants and invites follow changes to the people behind them:

- Removing a member (`removeMember`) or a member leaving (`leaveOrganisation`)
  ends all their access to the organisation: their `EventCollaborator` grants
  on its events and series, and unused co-organiser invites addressed to
  their email there, are deleted in the same transaction (audited as
  `coOrganiserGrantsRemoved`). The remove dialog says how many co-organiser
  roles end. To keep someone as a non-member co-organiser, invite them again.
- Removing, demoting to member, or the leaving of an owner or admin also
  deletes the unused organisation invite links and co-organiser invites they
  created (`lib/memberInviteCleanup.ts`, audited as `invitesRevoked`).
- Revoking a co-organiser or changing their grants deletes the unused invites
  for their email on that event or series; a new invite replaces earlier
  unused ones for the same email and target, and accepting one retires the
  others. Acceptance refuses an invite created before the grant's last change
  (`EventCollaborator.updatedAt`), so an older invite can neither restore
  revoked access nor widen narrowed grants.

| Grant | Covers |
| --- | --- |
| `EDIT_DETAILS` | Event page content: page settings (tagline, logo, accent, sections, about), highlights, speakers, sponsors, resources, FAQs, venue, and their uploads; creating, renaming, reordering, archiving and restoring custom check-in lists |
| `MANAGE_REGISTRATIONS` | The guest list: approve, decline, give a waitlist place, add a guest, edit and remove (with undo) registrations, the attendee CSV, registration numbers in the header, Overview and Analytics |
| `MANAGE_INVITATIONS` | The event's (or series') invite list: add and remove invited emails |
| `CHECK_IN` | The check-in desk and page: scan, search, preview, check in, undo, offline roster and sync, badge (ID card) printing and saving the event's shared badge design; checking guests into and out of custom check-in lists. The desk reads the whole guest list: search covers every registration (any status, including pending and declined), and the offline roster holds every confirmed, waitlisted and pending registration with its registration answers, ticket link and pass scan code. Grant it only to people you would show the guest list |
| `PUBLISH_AND_SCHEDULE` | The programme: schedule tracks, sessions and live delays (standalone events), the "Now and next" screen notice, and series schedule items. Despite the name, setting an event Live stays with owners and admins, as do "Now and next" display links |
| `JUDGE` | The hackathon judging workspace only ([Hackathon judging](HACKATHON.md)): reading and scoring the submissions the judge may see, with private reviews. Standalone events only. It satisfies no other check, and a non-member whose only grant is `JUDGE` is *judge-only*: the dashboard shows the judging workspace and nothing else (`isJudgeOnly`) |
| `MANAGE_SPONSORS` | The sponsor portal ([Sponsor portal](SPONSOR_PORTAL.md)), shown as **Sponsors** in the grant picker: Event page · Sponsors, sponsor contacts and their portal links, approving or declining sponsors' profile changes (which changes the public sponsor profile), the deliverables checklist, reviewing and downloading what sponsors sent, and emailing share kits. Standalone events only (refused on a series, like `JUDGE`) and web-only (the mobile API ignores it). It satisfies no other check: adding, editing and publishing sponsors in Page & programme stays `EDIT_DETAILS`. The table below has no column for it; it unlocks only the rows marked ⁶ |

## Event dashboard

`/dashboard/:orgSlug/event/:eventId`. "Admin" means organisation OWNER/ADMIN.
"—" means the control is hidden or replaced by a "no permission" note.

| Area and control | Server check | Admin | Member | `EDIT_DETAILS` | `MANAGE_REGISTRATIONS` | `MANAGE_INVITATIONS` | `CHECK_IN` | `PUBLISH_AND_SCHEDULE` | `JUDGE` | All grants |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Open the dashboard | `loadEventDashboard`: membership, or any grant on the event | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Judging only³ | Yes |
| Header: live numbers | page render; `canManageRegistrations` | Yes | — | — | Yes | — | — | — | — | Yes |
| Header: report PDF (after the event) | `GET /api/reports/event/:id`: admin | Yes | — | — | — | — | — | — | — | — |
| Header and Check-in tab: Open check-in | check-in page: `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Overview: readiness "Publish" | `publishEvent`: `canPublishEvents` (admin) | Yes | — | — | — | — | — | — | — | — |
| Overview: cover image item, At a glance "Edit" | `updateEvent`: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: programme item | schedule actions: `PUBLISH_AND_SCHEDULE` | Yes | — | — | — | — | — | Yes | — | Yes |
| Overview: registration-form item | registration-form actions: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: station PIN item | `app/actions/checkin-station.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: sign-ups, approvals ("Waiting for you") | RSVP cores: `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Overview: email item | broadcast core: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: short link create/regenerate | `app/actions/shortLink.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: existing short link (copy only) | none (public link) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | — | Yes |
| Overview: "Embed" shortcut | none (Settings section is admin-only) | Yes | — | — | — | — | — | — | — | — |
| Overview: team card | collaborator actions: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: readiness line "Attendance: N coming · N not coming · N no reply" (counts only, once guests were asked)⁴ | `loadAttendanceReplyCounts` only for `canSendEmails`: admin | Yes | — | — | — | — | — | — | — | — |
| Overview: "See how it went" (ended) | Analytics visibility | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · People: list, filters, ticket links | `loadAttendeesFirstPage` / `loadAttendeesPage` only for `canManageRegistrations` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · People: attendance confirmation badge, note, filter and counts; CSV attendance columns | same list query and attendee CSV route: admin or `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · People (events in a group): **Booked by**, **Minor** and **Walk-in** chips, booking and guardian details, the **Any answer** filter; CSV pass, group-question and **Walk-in** columns | same list query and attendee CSV route: admin or `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · People: approve, decline, give spot, add, edit, remove, undo remove | `lib/core/rsvpLifecycle.ts`, `lib/core/rsvpAdmin.ts`: `canManageRegistrationsFor` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · People: undo check-in | `lib/core/checkin.ts`: `CHECK_IN` | Yes | — | — | — | — | — | — | — | Yes |
| Guests · Teams (TEAM events): list, approve, decline, give spot, rename, move member, delete and undo | `app/actions/team-admin.ts` via `resolveOrganiserEvent` (`lib/core/teams.ts`): `canManageRegistrationsFor` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Crew ([Event crew](CREW.md)): list and food summary, add, edit, show/hide, reorder, remove, photo upload, sign-up link create/rotate/disable | `app/actions/crew.ts` via `resolveOrganiserEvent` (`lib/core/teams.ts`): `canManageRegistrationsFor` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · People: Export CSV / Export emails (current filters) | `GET /api/exports/events/:id/attendees`, `…/attendee-emails`: admin or `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Teams: Export CSV (current filters) | `GET /api/exports/events/:id/teams` via `resolveOrganiserEvent`: admin or `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Invites | `app/actions/invites.ts`: `MANAGE_INVITATIONS` | Yes | — | — | — | Yes | — | — | — | Yes |
| Event page · Details (title, dates, venue, capacity, privacy, discovery, registration window, cover, logo) | `updateEvent`, `uploadEventCoverImage`: admin | Yes | — | — | — | — | — | — | — | — |
| Event page · Page & programme: content editor | `app/actions/event-website.ts`: `EDIT_DETAILS` | Yes | — | Yes | — | — | — | — | — | Yes |
| Event page · Page & programme: **Share kits** settings and each speaker's or sponsor's **Share kit** ([Features](FEATURES.md#share-kits)) | `updateShareKitSettingsForUser` in `lib/core/shareKits.ts`, audited: `EDIT_DETAILS`; the kit images themselves are public for published speakers and sponsors | Yes | — | Yes | — | — | — | — | — | Yes |
| Event page · Sponsors: deliverables checklist, contacts, portal invitations and links, profile change approval, deliverable review, Email share kit ([Sponsor portal](SPONSOR_PORTAL.md))⁶ | `lib/core/sponsorPortal.ts` via `eventWebsiteContextForUser`, audited: admin or `MANAGE_SPONSORS` | Yes | — | — | — | — | — | — | — | Yes |
| Event page · Sponsors: download a sponsor's deliverable file⁶ | `GET /api/events/:eventId/sponsor-files/:submissionId` (`loadSponsorFileForUser`): admin or `MANAGE_SPONSORS`; one empty 404 otherwise | Yes | — | — | — | — | — | — | — | Yes |
| Event page · Page & programme: "Open schedule" | schedule page and actions: `PUBLISH_AND_SCHEDULE` | Yes | — | — | — | — | — | Yes | — | Yes |
| Event page · Registration form | `app/actions/registration-form.ts`: `requireOrgRole(ADMIN)` | Yes | — | — | — | — | — | — | — | — |
| Emails: compose, test, send, history | `lib/core/broadcasts.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Emails: Attendance confirmation card (preview, ask guests, ask newly confirmed guests, remind people who haven't replied, release-on-decline switch)⁴ | `lib/core/attendanceCheck.ts`: admin (`canManageEvents`, exactly as broadcasts) | Yes | — | — | — | — | — | — | — | — |
| Guests · People: **Share attendance link** in a confirmed, non-crew guest's menu (one-off events, before the start)⁴ | `issueAttendanceLinkForUser` in `lib/core/attendanceCheck.ts`: admin (`canManageEvents`, the same rule as sending) | Yes | — | — | — | — | — | — | — | — |
| Check-in: desk, counts, ID cards | `lib/core/checkin.ts`: `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk: badge designer **Save for all desks** (the event's shared badge design; the PIN station only reads it) | `saveBadgeDesignForUser` in `lib/core/badgeDesigns.ts`: `CHECK_IN`, `badgeDesign` rate limit, version check, audited (`BADGE_DESIGN_SAVED`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk (events in a group that take walk-ins): **Add walk-in**, confirm a waitlisted pass while there is room; fast scan's walk-in admission | `admitWalkIn` in `lib/core/walkInEntry.ts` via `lib/core/checkin.ts`: `CHECK_IN` (the PIN station only with the switches below) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk (events in a group that take walk-ins): **Add over capacity** when the event is full (audited) | `admitWalkIn` in `lib/core/walkInEntry.ts`, re-checked under the Event row lock: `CHECK_IN` to reach the desk **and** admin or `MANAGE_REGISTRATIONS`⁵ (the PIN station only with **…when full**) | Yes | — | — | —⁵ | — | —⁵ | — | — | Yes |
| Check-in desk (events in a group): **Check in all** for one booking | `checkInBookingForUser` in `lib/core/checkin.ts`: `CHECK_IN`. The PIN door station's `checkInBooking` action needs the station proof and a scanned code instead (no account), and the offline desk queues one ordinary check-in per person | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk: attendance confirmation badge on a looked-up guest (no note) | `lib/core/checkin.ts`: `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in: check-in lists card, list switcher, scan/search into a list, undo, list guest view | `lib/core/checkinLists.ts` (`checkInToListForUser`, `undoListCheckInForUser`, `lookupListAttendeesForUser`): `CHECK_IN` (`canCheckInToLists`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in: Manage lists (create, rename, reorder, archive, restore, requires entry check-in) | `lib/core/checkinLists.ts` (`createCheckInListForUser`, `updateCheckInListForUser`, `reorderCheckInListsForUser`): `EDIT_DETAILS` (`canManageCheckInLists`) | Yes | — | Yes² | — | — | — | — | — | Yes |
| Check-in desk: search and offline roster (every registration, with answers, ticket links and pass scan codes); mobile guest list and guest detail | `lookupAttendeesForCheckInForUser`, `downloadOfflineCheckInRosterForUser` in `lib/core/checkin.ts`; mobile `GET …/guests`, `…/guests/:rsvpId` (`lib/mobile/permissions.ts`): `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in settings: **Separate check-in for each day** and **New day starts at** ([Per-day check-in](DAILY_CHECK_IN.md)) | `setDailyCheckInForUser` in `lib/core/checkInDays.ts`, under the Event row lock, audited: `EDIT_DETAILS` | Yes | — | Yes | — | — | — | — | — | Yes |
| Check-in: door station PIN on/reveal/rotate/off | `app/actions/checkin-station.ts`: admin + fresh sign-in | Yes | — | — | — | — | — | — | — | — |
| Check-in settings: walk-in **Entry** mode and **Places held for walk-ins** (grouped events; others see them read-only) | `setEntryModeForUser` in `lib/core/walkInSettings.ts`: admin (a co-organiser's `EDIT_DETAILS` is not enough, because it changes who can register and how many places are free) | Yes | — | — | — | — | — | — | — | — |
| Check-in settings: **Door station can add walk-ins** (and **…when full**) | `setStationWalkInsForUser` in `lib/core/walkInSettings.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Check-in: Export attendance | attendee CSV route | Yes | — | — | —¹ | — | — | — | — | Yes |
| Feedback: form, settings, certificate builder | `app/actions/feedback-form.ts`, `app/actions/certificate.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Feedback: responses (paged, `loadFeedbackResponsesPage`) and CSV | `GET /api/exports/events/:id/feedback`: admin | Yes | — | — | — | — | — | — | — | — |
| Feedback: response summary (response rate, responses per day, rating and choice counts, latest written answers) | page render; `canViewFeedbackResponses`: admin; answers only, never joined to registrations (`lib/eventDashboard/feedback.ts`) | Yes | — | — | — | — | — | — | — | — |
| Analytics: numbers (key numbers, funnel, sign-ups, sign-up heatmap, lead time and pace estimate, at the door, check-in list progress, attendance replies and reply times, teams, choice-answer counts) | page render; `canViewAnalytics`; counts only, never names, tokens or typed answers (`lib/eventDashboard/analytics.ts`, `lib/eventDashboard/timing.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: compared with your other events (titles and counts of the organisation's other events) | page render; `permissions.isAdmin` (owner/admin), every query scoped by the organisation id (`lib/eventDashboard/benchmarks.ts`); a collaborator's grant covers this event only, so they don't see it | Yes | — | — | — | — | — | — | — | — |
| Analytics: How the door ran (check-ins and undos, busiest minute, best five minutes, desk / app / station / offline, number of staff, each day, check-in lists) | page render; `canViewAnalytics`; counted in PostgreSQL, no guest data (`lib/eventDashboard/doorOps.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: Who checked people in (check-ins and undos per team member, by name, never email) | page render; organisation owner/admin only (`permissions.isAdmin`, names loaded only then); others with Analytics see the number of people | Yes | — | — | — | — | — | — | — | — |
| Analytics: Live now (`GET /api/events/:eventId/analytics/live`, polled every 15 seconds while visible) | route: session, organisation from the event row, `eventCapabilities(...).canViewAnalytics` (owner/admin or the exact `MANAGE_REGISTRATIONS` grant on the event), `analyticsLive` limit (60 a minute per user), counts only, `private, no-store`; the same empty 404 for every refusal | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: page visits (views, visitors, sources, sign-ups during a visit) | page render; `canViewAnalytics`; daily counts only (`lib/pageAnalytics/read.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: sign-ups, cancellations and the waitlist (registration status history) | page render; `canViewAnalytics`; one event's rows only, counts and durations, never registration ids, names or emails (`lib/eventDashboard/statusHistory.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: registration form (funnel, left without registering, where people stop per question) | page render; `canViewAnalytics`; daily counts per question key only, never answers (`lib/formAnalytics/read.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: report PDF | report route: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: co-organisers (invite, grants, remove, cancel invite) | `app/actions/event-collaborators.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: event address (slug) | `updateEventSlug`: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: clone | `cloneEvent`: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: embed snippets | none (public URLs); admin-only by product rule | Yes | — | — | — | — | — | — | — | — |
| Settings: delete event | `deleteEvent`: admin | Yes | — | — | — | — | — | — | — | — |
| Schedule page (`…/schedule`) | page and `saveSession`/track/delay actions: `PUBLISH_AND_SCHEDULE` | Yes | 404 | 404 | 404 | 404 | 404 | Yes | 404 | Yes |
| Schedule page: "Now and next" notice | `setNowScreenNotice` (`lib/core/nowScreen.ts`): `PUBLISH_AND_SCHEDULE` | Yes | 404 | 404 | 404 | 404 | 404 | Yes | 404 | Yes |
| Schedule page: "Now and next" display link (create, replace, turn off) | `createDisplayLink`/`revokeDisplayLink` (`lib/core/nowScreen.ts`): admin only, never a grant | Yes | 404 | 404 | 404 | 404 | 404 | — | 404 | — |
| Check-in page (`…/check-in`) | page and check-in actions: `CHECK_IN` | Yes | 404 | 404 | 404 | 404 | Yes | 404 | 404 | Yes |
| Judging tab: shown | page render; `canJudge` or `canManageJudging`, and the event uses judging (`eventUsesJudging`) | Yes | — | — | — | — | — | — | Yes | Yes |
| Judging: workspace (submissions to judge, scores, private review, Score next project) | `lib/judgingAccess.ts` `resolveJudgeContext`, `lib/core/judging.ts` (`nextSubmissionForJudge` uses the list's visibility query): admin or `JUDGE`; conflict-of-interest entries hidden | Yes | — | — | — | — | — | — | Yes | Yes |
| Judging: settings, window, rubric, assignments, judging status, Hackathon emails switches | `resolveJudgingOrganiser`: admin (`canManageJudging`) | Yes | — | — | — | — | — | — | — | — |
| Judging: disqualify, reinstate, awards, Adjust for harsh/generous judges, publish and unpublish results | `resolveJudgingOrganiser`: admin | Yes | — | — | — | — | — | — | — | — |
| Judging: Send results email now (`sendResultsAnnouncement`) | `resolveJudgingOrganiser`: admin (same as publishing results); broadcast rate-limit bucket | Yes | — | — | — | — | — | — | — | — |
| Judging: Progress, review target, automatic assignment (preview and apply) | `resolveJudgingOrganiser` (`app/actions/judging-ops.ts`, `lib/core/judgingOps.ts`): admin | Yes | — | — | — | — | — | — | — | — |
| Judging: Submissions and Results Export CSV (current filters) | `GET /api/exports/events/:id/judging`: admin | Yes | — | — | — | — | — | — | — | — |
| Saved views on Guests · People and Teams: apply, save, rename, share, delete own; the URL filters | `app/actions/saved-views.ts` via `resolveSavedViewAccess` (`lib/core/savedViews.ts`): `canManageRegistrationsFor` (Teams: TEAM events) | Yes | — | — | Yes | — | — | — | — | Yes |
| Saved views on Judging · Submissions, Results, Progress | `resolveSavedViewAccess`: admin | Yes | — | — | — | — | — | — | — | — |
| Saved views: delete a view someone else shared | `deleteSavedView`: admin (creators always delete their own) | Yes | — | — | — | — | — | — | — | — |
| Settings: turn submissions on (before the Judging tab appears) | `updateJudgingSettings`: admin | Yes | — | — | — | — | — | — | — | — |

¹ The Check-in tab needs `CHECK_IN`, so this button needs both grants; a
`MANAGE_REGISTRATIONS`-only co-organiser downloads the same CSV from
Guests · People.

² An `EDIT_DETAILS`-only co-organiser sees the Check-in tab's lists card with
**Manage lists** and the counts, but not the desk or scanning, which need
`CHECK_IN`. Lists are set up like page content, ahead of the event, so they
follow `EDIT_DETAILS`; door staff with only `CHECK_IN` scan into the lists
they are given but cannot add, rename or archive them, which keeps one
volunteer from reshaping what every desk tracks. An event outside the
caller's organisation, or one they cannot open at all, answers
"Event not found."; a list of another event answers "List not found.".

³ A non-member whose only grant is `JUDGE` sees the event header and the
judging workspace and nothing else: no tabs, header numbers, page link, or
check-in. A member or a co-organiser with other grants who also holds `JUDGE`
gets the Judging tab next to what their other grants allow.

⁴ Asking guests to confirm attendance emails them, so it follows the
broadcast rule exactly: organisation owners and admins only. No grant covers
emailing guests (`sendEmails` is admin-only on mobile too), so every
collaborator grant, `JUDGE` and "All grants" are refused with "You do not have
permission to email attendees.", and the card is not shown to them. The
guest's own answer page (`/attend/:token`) needs no account: the emailed link
is the only credential (see [Security](SECURITY.md#tokens-and-sensitive-links)).

⁵ Adding someone past capacity decides who gets a place, like approving or
giving a waitlist place, so at the signed-in desk it needs organisation
owner/admin or `MANAGE_REGISTRATIONS` on the event; reaching the desk still
needs `CHECK_IN`, so a collaborator needs both grants. Door staff with only
`CHECK_IN` add walk-ins while there is room and see **Full** without the
override button. `admitWalkIn` re-reads the role and the grant under the
Event row lock, so an override sent anyway is answered **Full** and nothing
is created; an allowed override writes `EVENT_WALK_IN_CAPACITY_OVERRIDE` to
the audit log. The PIN door station keeps its own **…when full** switch.

⁶ `MANAGE_SPONSORS` has no column above: a co-organiser whose only grant
is `MANAGE_SPONSORS` opens the dashboard, sees the Event page tab with
**Sponsors** and "no permission" notes on the other sub-tabs, and nothing
else; **Edit details** alone does not reach the sponsor portal. The
sponsor's own portal (`/sponsor/:token`) needs no account: the emailed link
is the only credential (see [Security](SECURITY.md#tokens-and-sensitive-links)).

A saved view only selects filters inside a list. It is never an access
grant: the list's own check runs first, a shared view is listed only to
people who pass that check on that event, and someone else's private view
reads as missing. Only its creator renames or re-shares a view.

Managing judging (settings, rubric, assignments, disqualification, awards,
results, scores CSV) is deliberately owner/admin only. It is not covered by
`MANAGE_REGISTRATIONS` or any other grant: judging decides the competition's
outcome rather than who attends, so a co-organiser who runs the guest list
cannot rewrite the rubric or publish winners. See
[Hackathon judging](HACKATHON.md#judges).

## Series page

`/dashboard/:orgSlug/series/:seriesId`, driven by `seriesCapabilities` with the
series-level grant. Grants on a standalone event never reach a series, and a
series grant never reaches a standalone event.

| Control | Server check | Admin | Member | `MANAGE_REGISTRATIONS` | `MANAGE_INVITATIONS` | `PUBLISH_AND_SCHEDULE` | Other grants (`JUDGE` cannot be granted on a series) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Open the page | membership, or any grant on the series | Yes | Yes | Yes | Yes | Yes | Yes |
| Series details form, delete series | `updateEventSeriesMeta`, `deleteEventSeries`: admin | Yes | — | — | — | — | — |
| Invites | `addSeriesInvite`, `removeSeriesInvite`: `MANAGE_INVITATIONS` on the series | Yes | — | — | Yes | — | — |
| Schedule items | `app/actions/schedule.ts`: `PUBLISH_AND_SCHEDULE` on the series | Yes | — | — | — | Yes | — |
| Attendees (first occurrence): approve, decline, give spot, edit, remove | RSVP cores: `MANAGE_REGISTRATIONS` on the series | Yes | — | Yes | — | — | — |
| How each date went (going, waitlist, checked in, turnout, signed up ahead) | page render; `canManageRegistrations` on the series; counts only, kept to the series (`loadSeriesOccurrenceStats`, `loadSeriesLeadTimes`) | Yes | — | Yes | — | — | — |
| Occurrence report PDFs | `GET /api/reports/instance/:id`: admin | Yes | — | — | — | — | — |

## Dashboard home and organisation overview

`/dashboard` and `/dashboard/:orgSlug` list every event and series of the
organisations the person belongs to, with title, date, place and programme.
Attendee data on those two pages follows the event dashboard rows above, per
event, through `lib/dashboardAttendeeScope.ts` (built on `eventCapabilities` /
`seriesCapabilities`; `tests/unit/dashboard-attendee-scope.test.ts` and
`tests/integration/dashboard-member-scope.db.test.ts` pin it). The queries are
scoped, so data the person may not see is never loaded.

| Widget | Rule | Admin | Member | `MANAGE_REGISTRATIONS` on the event or series | `CHECK_IN` on the event | Other grants |
| --- | --- | --- | --- | --- | --- | --- |
| Event and series rows: status chip, fill meter, "N going"; past rows "N of M came" and feedback count | `canManageRegistrations` (header live numbers, Analytics) | Yes | — | Yes | — | — |
| Next up: going, capacity meter, sign-ups in the last day, attendee first names | `canManageRegistrations` | Yes | — | Yes | — | — |
| Event day: checked-in and going totals, Arrivals, At the door (names) | `canManageRegistrations` or `canCheckIn` | Yes | — | Yes | Yes | — |
| Event day: On stage now/next | programme (not attendee data) | Yes | Yes | Yes | Yes | Yes |
| Activity: registered, joined the waitlist, asked to join (names) | `canManageRegistrations` | Yes | — | Yes | — | — |
| Activity: checked in (names) | `canManageRegistrations` or `canCheckIn` | Yes | — | Yes | Yes | — |
| Activity: sent feedback (names) | `canViewFeedbackResponses`: admin | Yes | — | — | — | — |
| Stats: sign-ups, check-ins, turnout, feedback counts, and the "N people signed up" greeting sentence | the same rules, counted only over the events the person may see; "—" when there are none | Yes | — | Yes | Check-ins only | — |
| Needs you (pending approvals, drafts), management and check-in links | organisation owner/admin | Yes | — | — | — | — |

## Organisation permission catalogue

Organisation-level rules are named once, in `lib/permissionCatalogue.ts`:
each permission has a stable id, a label and a description, and each
built-in role is a set of permissions (`BUILT_IN_ROLE_PERMISSIONS`). Checks
ask `hasOrgPermission(membership, permission)`; the older helpers in
`lib/permissions.ts` (`canManageEvents`, `canCreateEvent`,
`canPublishEvents`, `canManageWebhooks`, `canManageEmailTemplates`,
`canManageMembers`, `canManageApiAccess`, `canDeleteOrg`) are one-line
wrappers around it. The membership is read from the database for each
request, so a role change applies at once. Collaborator grants
(`EventPermission`, above) are a separate per-event model and are not in the
catalogue; a non-member holds no organisation permission.

**Custom roles** says whether a future custom role (roadmap item 6.3) may
include the permission. Owner-only permissions are never grantable, and
neither is managing co-organisers, because its holder could give themselves
any grant; so no custom role can reach more than an admin.
**Checked today by** names the server checks that enforce the permission now.
Several still call `isOrgAdmin` or `requireOrgRole` directly; those call
sites move to `hasOrgPermission` when custom roles arrive, and until then the
catalogue gives exactly the same answer. Every file with such a direct check
is listed in [Direct organisation role checks](#direct-organisation-role-checks).
`tests/unit/permission-catalogue.test.ts` pins this table to the catalogue,
and `tests/integration/permission-catalogue.db.test.ts` checks it against
the real server checks for every role.

| Permission | Label | Owner | Admin | Member | Custom roles | Checked today by |
| --- | --- | --- | --- | --- | --- | --- |
| `org.view` | See the organisation | Yes | Yes | Yes | Grantable | `requireOrgMembership`/`requireOrgRole(MEMBER)`, `requireOrgDashboardAccess`; members open every event dashboard read-only (`loadEventDashboard`) |
| `org.settings` | Edit organisation profile | Yes | Yes | — | Grantable | `updateOrganisation` (`app/actions/org.ts`), `uploadOrganisationLogo`, `setOrganisationWalletPasses` (`lib/core/organisationWallet.ts`, wallet passes switch), Settings layout `guardOrgRole(ADMIN)` |
| `org.delete` | Delete the organisation | Yes | — | — | Never | `deleteOrganisation`: `canDeleteOrg` and a fresh sign-in |
| `org.transferOwnership` | Hand over ownership | Yes | — | — | Never | Reserved: ownership can't be handed over in the app yet |
| `events.create` | Create events | Yes | Yes | — | Grantable | `createEvent`, `createEventSeries`, `uploadEventCoverImage`: `canCreateEvent`; `createEventGroupAction`: `canManageEvents`. Both check `events.manage` for now, because `canCreateEvent` also guards editing, cloning and deleting events |
| `events.manage` | Manage every event | Yes | Yes | — | Grantable | `canManageEvents`; `canAccessEvent` and `eventCapabilities` (an owner/admin passes every grant check), the same owner/admin bypass in `guardEventPermission` (`lib/dashboardGuards.ts`), the event, check-in and series pages, the live door analytics route and the mobile event context (`lib/mobile/organiser.ts`, whose `isAdmin` flag feeds `eventPermissionsFor` in `lib/mobile/permissions.ts`); `requireOrgRole(ADMIN)` in the registration form, feedback form, certificate and door station actions; `feedbackAccessForUser` (`lib/core/feedbackSettings.ts`, `hasRoleAtLeast(ADMIN)`, also behind the mobile feedback route); walk-in settings `setEntryModeForUser` and `setStationWalkInsForUser` (`lib/core/walkInSettings.ts`); judging saved views (`resolveSavedViewAccess`, `lib/core/savedViews.ts`); `resolveJudgingOrganiser`, and owners/admins as eligible judges (`lib/core/judging.ts`, `lib/core/judgingOps.ts`) |
| `events.publish` | Publish events | Yes | Yes | — | Grantable | `publishEvent`, a non-draft status in `createEvent`/`updateEvent`, the registration window core: `canPublishEvents`; `setEventGroupPublishedAction`: `canManageEvents`; "Now and next" display links (`lib/core/nowScreen.ts`): `isOrgAdmin` |
| `events.collaborators` | Manage co-organisers | Yes | Yes | — | Never | `app/actions/event-collaborators.ts`: `isOrgAdmin` |
| `guests.manage` | Manage guests on every event | Yes | Yes | — | Grantable | `canAccessEvent`/`canManageRegistrationsFor` (`lib/eventAccess.ts`): `isOrgAdmin`, or the event grant; the attendee scope of the dashboard home (`loadAttendeeScope`, `lib/dashboardHome.ts`) and the pending-approval counts in the app shell (`lib/appShell.ts`) |
| `guests.email` | Email guests | Yes | Yes | — | Grantable | `lib/core/broadcasts.ts`, `lib/core/attendanceCheck.ts`: `canManageEvents`; results email: `resolveJudgingOrganiser` |
| `exports.attendees` | Export guest data | Yes | Yes | — | Grantable | `/api/exports/events/:id/*` routes: `isOrgAdmin`, or `MANAGE_REGISTRATIONS` on that event for the attendee and team files |
| `analytics.view` | View analytics | Yes | Yes | — | Grantable | Analytics page `requireOrgRole(ADMIN)`, `/api/exports/orgs/:orgSlug/analytics` and the report PDF routes: `isOrgAdmin`; event comparisons: `permissions.isAdmin` |
| `members.invite` | Invite members | Yes | Yes | — | Grantable | `createOrgInvite`, `revokeOrgInvite`: `isOrgAdmin`; the Members page shows invite links and emails to owners/admins (`isOrgAdmin`) |
| `members.remove` | Remove members | Yes | Yes | — | Grantable | `removeMember`: `isOrgAdmin`; an admin may remove only someone with the Member role (mirrored in `MemberRoleActions`) |
| `members.roles` | Change roles | Yes | — | — | Never | `updateMemberRole`: `canManageMembers` and a fresh sign-in; `removeMember` for an admin target; `MemberRoleActions`. Also, for now, the overview's "Invite people" shortcut (`canInvite={canManageMembers(…)}` in the overview page), which belongs under `members.invite` and moves there with custom roles |
| `webhooks.manage` | Manage webhooks | Yes | Yes | — | Grantable | `app/actions/webhooks.ts`: `canManageWebhooks`; pages `requireOrgRole(ADMIN)`, `guardWebhookEndpoint` |
| `api.manage` | Manage API access | Yes | — | — | Never | `app/actions/api-clients.ts`: `canManageApiAccess` and a fresh sign-in; pages `requireOrgRole(OWNER)`; the API access card in Settings (`role === "OWNER"`) |
| `emailTemplates.manage` | Design emails | Yes | Yes | — | Grantable | `app/actions/email-templates.ts`: `canManageEmailTemplates`; pages `requireOrgRole(ADMIN)` |

Target rules stay next to the check and are not permissions: nobody removes
or changes the owner, an admin removes only members, and invite links always
create members.

## Direct organisation role checks

Files that still test the organisation role directly (`isOrgAdmin`,
`requireOrgRole`, `guardOrgRole`, `hasRoleAtLeast`, a literal
`role === "OWNER"`/`"ADMIN"` comparison, or a `role: { in: ["OWNER", "ADMIN"] }`
query) instead of asking `hasOrgPermission`. This is the migration checklist
for custom roles (6.3): each one moves to the permission named here.
`tests/unit/permission-catalogue.test.ts` scans `app/`, `components/` and
`lib/` and fails when a file with a direct check is missing from this list
or a listed file no longer has one. **none** marks a display label, a
target rule or the helpers themselves, which need no permission.

| File | Permission | What it checks |
| --- | --- | --- |
| `app/actions/account-organisations.ts` | none | Target rule: the only owner cannot leave |
| `app/actions/certificate.ts` | `events.manage` | Certificate settings, `requireOrgRole(ADMIN)` |
| `app/actions/checkin-station.ts` | `events.manage` | Door station, `requireOrgRole(ADMIN)` |
| `app/actions/event-collaborators.ts` | `events.collaborators` | Co-organiser invites and grants |
| `app/actions/feedback-form.ts` | `events.manage` | Feedback form and reading responses |
| `app/actions/media.ts` | `org.settings` | Organisation logo upload |
| `app/actions/membership.ts` | `members.remove`, `members.roles` | Removing members; the target rules for owners and admins |
| `app/actions/org-invites.ts` | `members.invite` | Creating and revoking invite links |
| `app/actions/org.ts` | `org.settings` | Editing the organisation profile |
| `app/actions/registration-form.ts` | `events.manage` | Registration form, `requireOrgRole(ADMIN)` |
| `app/api/events/[eventId]/analytics/live/route.ts` | `events.manage` | Owner/admin bypass of the grant lookup |
| `app/api/exports/events/[eventId]/attendees/route.ts` | `exports.attendees` | Attendee, email and team CSV files |
| `app/api/exports/events/[eventId]/feedback/route.ts` | `exports.attendees` | Feedback CSV |
| `app/api/exports/orgs/[orgSlug]/analytics/route.ts` | `analytics.view` | Organisation analytics CSV |
| `app/api/reports/event/[eventId]/route.ts` | `analytics.view` | Event report PDF |
| `app/api/reports/instance/[instanceId]/route.ts` | `analytics.view` | Occurrence report PDF |
| `app/dashboard/[orgSlug]/(overview)/page.tsx` | `org.settings` | Settings link on the overview |
| `app/dashboard/[orgSlug]/analytics/layout.tsx` | `analytics.view` | `guardOrgRole(ADMIN)` |
| `app/dashboard/[orgSlug]/analytics/page.tsx` | `analytics.view` | `requireOrgRole(ADMIN)` |
| `app/dashboard/[orgSlug]/event/[eventId]/check-in/page.tsx` | `events.manage` | Owner/admin bypass of the `CHECK_IN` grant |
| `app/dashboard/[orgSlug]/event/[eventId]/schedule/page.tsx` | `events.publish` | "Now and next" display link controls (owners and admins only) |
| `app/dashboard/[orgSlug]/groups/[groupId]/page.tsx` | `events.manage` | Event group page |
| `app/dashboard/[orgSlug]/groups/page.tsx` | `events.manage` | Event groups list |
| `app/dashboard/[orgSlug]/members/layout.tsx` | `org.view` | `guardOrgRole(MEMBER)` |
| `app/dashboard/[orgSlug]/members/page.tsx` | `members.invite` | Emails and invite links on the Members page |
| `app/dashboard/[orgSlug]/series/[seriesId]/page.tsx` | `events.manage` | Owner/admin bypass of the series grant |
| `app/dashboard/[orgSlug]/settings/(general)/page.tsx` | `org.settings`, `api.manage` | Settings page; the API access card |
| `app/dashboard/[orgSlug]/settings/api/layout.tsx` | `api.manage` | `guardOrgRole(OWNER)` |
| `app/dashboard/[orgSlug]/settings/api/page.tsx` | `api.manage` | `requireOrgRole(OWNER)` |
| `app/dashboard/[orgSlug]/settings/email-templates/(list)/page.tsx` | `emailTemplates.manage` | `requireOrgRole(ADMIN)` |
| `app/dashboard/[orgSlug]/settings/email-templates/[kind]/page.tsx` | `emailTemplates.manage` | `requireOrgRole(ADMIN)` |
| `app/dashboard/[orgSlug]/settings/layout.tsx` | `org.settings` | `guardOrgRole(ADMIN)` |
| `app/dashboard/[orgSlug]/settings/webhooks/(list)/page.tsx` | `webhooks.manage` | `requireOrgRole(ADMIN)` |
| `app/dashboard/[orgSlug]/settings/webhooks/[endpointId]/page.tsx` | `webhooks.manage` | `requireOrgRole(ADMIN)` |
| `app/join/org/[token]/page.tsx` | none | Display: "as an Admin" wording |
| `app/super-admin/orgs/[orgId]/page.tsx` | none | Display: role chip |
| `app/super-admin/users/[userId]/page.tsx` | none | Display: role chip |
| `components/account/organisations/data.ts` | none | Target rule: the only owner cannot leave |
| `components/chrome/AppShell.tsx` | `events.manage`, `analytics.view`, `org.settings` | Event groups, Analytics and Settings menu items |
| `components/members/MemberRoleActions.tsx` | `members.remove`, `members.roles` | Role and remove buttons |
| `components/members/memberSummary.ts` | none | Display: the "admins" filter |
| `lib/appShell.ts` | `guests.manage` | Pending-approval counts |
| `lib/core/feedbackSettings.ts` | `events.manage` | `feedbackAccessForUser`, web and mobile |
| `lib/core/judging.ts` | `events.manage` | Owners/admins as eligible judges |
| `lib/core/judgingOps.ts` | `events.manage` | Owners/admins as eligible judges |
| `lib/core/nowScreen.ts` | `events.publish` | `createDisplayLink`, `revokeDisplayLink`: owners and admins only, never a grant |
| `lib/core/savedViews.ts` | `events.manage` | Judging saved views |
| `lib/core/walkInSettings.ts` | `events.manage` | `setEntryModeForUser`, `setStationWalkInsForUser` |
| `lib/dashboardGuards.ts` | `events.manage`, `webhooks.manage` | `guardEventPermission` bypass, `guardWebhookEndpoint`; defines `guardOrgRole` |
| `lib/dashboardHome.ts` | `events.manage`, `guests.manage`, `org.settings` | Drafts and management links, attendee scope and pending approvals, logo setup step; also a role label |
| `lib/eventAccess.ts` | `guests.manage`, `events.manage` | `canAccessEvent` owner/admin bypass |
| `lib/eventDashboard/capabilities.ts` | `events.manage` | `eventCapabilities` |
| `lib/eventDashboard/context.ts` | `events.manage` | Owner/admin bypass of the grant lookup |
| `lib/help/access.ts` | none | Which help articles to show |
| `lib/judgingAccess.ts` | `events.manage` | `resolveJudgingOrganiser`, judging access |
| `lib/mobile/organiser.ts` | `events.manage` | Mobile event context and event list; `isAdmin` feeds `lib/mobile/permissions.ts` |
| `lib/permissions.ts` | none | Defines the role helpers |

## Organisation-level screens

Creating events, series and event groups, organisation settings, members and invitations,
API access (`app/actions/api-clients.ts`, owner only), outgoing webhooks, and
deleting the organisation are owner/admin (or owner) operations that no
collaborator grant reaches.

| Control | Server check | Owner | Admin | Member | Collaborator (any grants) |
| --- | --- | --- | --- | --- | --- |
| Settings → Webhooks section and pages | `requireOrgRole(ADMIN)`; others are redirected to the organisation | Yes | Yes | — | — |
| Analytics (`/dashboard/:orgSlug/analytics`) and the sidebar link | segment layout `guardOrgRole(ADMIN)` and the page's own `requireOrgRole(ADMIN)`; every query scoped by the organisation id (`lib/orgAnalytics.ts`); filters only narrow (a group filter is resolved inside the organisation, another organisation's id is ignored); `orgAnalyticsView` soft rate limit | Yes | Yes | — | — |
| Analytics → Download CSV (`/api/exports/orgs/:orgSlug/analytics`) | owner/admin membership, strict filter parsing, `orgAnalyticsExport` rate limit (20 an hour per user), audited (`ORG_ANALYTICS_EXPORTED`: period, basis, zone, filter names and row count, never filter values); empty 404 otherwise | Yes | Yes | — | — |
| Add, edit, delete endpoint; rotate secret; enable/disable | `app/actions/webhooks.ts`: `canManageWebhooks` (`lib/permissions.ts`), `webhookManage` rate limit, audited | Yes | Yes | — | — |
| Send test, Redeliver, delivery log | `app/actions/webhooks.ts`: `canManageWebhooks`, `webhookTest` rate limit | Yes | Yes | — | — |
| Settings → Email templates (list and editor) | `requireOrgRole(ADMIN)`; others are redirected to the organisation | Yes | Yes | — | — |
| Save, reset, preview, send test of an email template | `app/actions/email-templates.ts`: `canManageEmailTemplates` (`lib/permissions.ts`), `emailTemplateManage`/`emailTemplatePreview`/`emailTemplateTest` rate limits, saves, resets and tests audited | Yes | Yes | — | — |
| Event groups ([Event groups](EVENT_GROUPS.md)): create, edit, delete; add, remove and change the role of events; group questions | `app/actions/event-groups.ts`: `canManageEvents`, `create`/`action` rate limits, audited; every core query scoped by organisation | Yes | Yes | — | — |
| Event groups: cover image upload | `uploadEventCoverImage` (`canCreateEvent`, `upload` rate limit), then `updateEventGroupAction` | Yes | Yes | — | — |
| Event groups: publish and unpublish | `setEventGroupPublishedAction` (`setEventGroupPublished`): `canManageEvents`, `action` rate limit, audited | Yes | Yes | — | — |
| Event groups: short link create, regenerate and copy | `createEventGroupShortLink`/`regenerateEventGroupShortLink` in `app/actions/shortLink.ts`: `canManageEvents`, `action` rate limit, audited | Yes | Yes | — | — |
| Event groups: **Remove personal details** (after the group and its events end) | `removeGroupPersonalDataAction` (`lib/core/groupPersonalData.ts`): `canManageEvents`, `action` rate limit, audited with counts only | Yes | Yes | — | — |
| Event groups: **How the group is going** analytics on the group page | the page's `requireOrgRole(ADMIN)`; `loadGroupAnalytics` (`lib/eventGroupAnalytics.ts`) finds the group inside the organisation (another organisation's group is a 404) and returns counts only, with buckets of 1–4 people shown as "fewer than 5" | Yes | Yes | — | — |

Every webhook query includes the organisation, so an endpoint or delivery id
from another organisation is "not found" (a 404 page, or the action error
"Webhook endpoint not found."). See [Organisation webhooks](WEBHOOKS.md). Collaborators who are not members see only the list of events they
co-organise on `/dashboard/:orgSlug`.

## Mobile API

`lib/mobile/permissions.ts` derives `EventPermissions` for `/api/mobile/v1`:
`checkIn` and `schedule` match the web (`CHECK_IN`, `PUBLISH_AND_SCHEDULE`;
reading the programme is open to every organiser of the event, while setting
a live delay needs `schedule`);
`sendEmails`, `manageFeedback` and `manageRegistrationWindow` are admin-only on
both. `manageRegistrations` is still admin-only in the mobile contract, while
the web guest list and the shared RSVP cores now also accept the
`MANAGE_REGISTRATIONS` grant. The flag only hides controls: a mobile client
that calls a guest action for a collaborator with that grant gets the same
result as the web. Aligning the flag is a mobile contract change and is left
for a mobile release. Mobile collaborations list standalone-event grants only.
`judge` mirrors `canJudge` (OWNER/ADMIN or `JUDGE`) on events with submissions
switched on; the mobile judging routes resolve judges with the web's
`resolveJudgeContext`, and a `JUDGE`-only collaborator reaches nothing else
(organiser routes answer `NOT_FOUND`). `MANAGE_SPONSORS` is web-only too:
`GET /me` leaves it out of collaborations, and a collaborator whose grants
are all web-only (`JUDGE`, `MANAGE_SPONSORS`) sees no organiser event
(`hasMobileGrant`). The mobile Teams view and whole-team
actions use the web's `canManageRegistrationsFor` (so the
`MANAGE_REGISTRATIONS` grant works there, unlike the `manageRegistrations`
flag).

## Help centre

The guide at `/help` ([Features](FEATURES.md#help-centre)) is not a
dashboard, but two of its sections follow roles: *Connecting other tools*
(machine API and webhooks) needs an owner or admin role in any organisation,
and *Instance administration* is for the super-admin only
(`lib/help/access.ts`). Every other section is public. Collaborator grants
add nothing here. A section the viewer may not read is a real 404, is left
out of navigation, and is left out of the search index.

## Known gaps

- `EDIT_DETAILS` does not cover the Details form. `updateEvent` writes
  publication status, privacy, discovery listing, capacity and the
  registration window in one action, which are owner/admin decisions, so a
  co-organiser edits page content but not the title or dates. Splitting the
  form would let the grant cover the descriptive fields.
- The registration form questions are owner/admin only; no grant covers them.
- Custom check-in lists are web-only for now: the mobile API, offline check-in,
  the venue station and series occurrences do not reach them. The cores in
  `lib/core/checkinLists.ts` already take a `source` (`mobile-scan`,
  `mobile-manual`) so the mobile API can reuse them unchanged.
