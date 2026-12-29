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
  read-only; they act on an event only through a collaborator grant on it, or
  through their [custom role](#custom-roles): where this page says
  "OWNER/ADMIN", read "holds the organisation permission the control needs"
  (`events.manage` stands in for every grant, `guests.manage` for the guest
  grants; see the catalogue below).
- **Collaborator (co-organiser)**: a user (usually not a member) holding an
  `EventCollaborator` grant on one standalone event or one series, with one or
  more exact `EventPermission` values. A grant never implies another, and a
  grant never reaches organisation-level operations. Server checks go through
  `canAccessEvent` (`lib/eventAccess.ts`): an organisation permission that
  covers the grant (`ORG_PERMISSIONS_COVERING_GRANT`), or the exact grant on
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
  created (`lib/memberInviteCleanup.ts`, audited as `invitesRevoked`). A role
  change or custom role edit deletes only the kind the person can no longer
  create (`revokeInvitesForLostPermissions`): member links with
  `members.invite`, co-organiser invites with `events.collaborators`.
- The same paths stop what the person set up with a permission they no
  longer hold: see [When a member loses access](#when-a-member-loses-access).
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
| `CHECK_IN` | The check-in desk and page: scan, search, preview, check in, undo, offline roster and sync, badge (ID card) printing, saving the event's shared badge design and printing badges in bulk (each badge carries the guest's check-in QR); checking guests into and out of custom check-in lists. The desk reads the whole guest list: search covers every registration (any status, including pending and declined), and the offline roster holds every confirmed, waitlisted and pending registration with its registration answers, ticket link and pass scan code. Grant it only to people you would show the guest list |
| `PUBLISH_AND_SCHEDULE` | The programme: schedule tracks, sessions and live delays (standalone events), the "Now and next" screen notice, and series schedule items. Despite the name, setting an event Live stays with owners and admins, as do "Now and next" display links |
| `MANAGE_VOLUNTEERS` | Volunteer shifts ([Volunteer shifts](VOLUNTEER_SHIFTS.md)): the Guests · Shifts board, adding, editing and deleting shifts, putting crew on shifts and taking them off, shift check-in, check-out and hours from the board, the crew sign-up switch, **Send shift schedule**, shift-change emails and the hours CSV. It reads crew names, emails and crew roles (and food preferences as grouped counts) but does not add, edit or remove crew members (`MANAGE_REGISTRATIONS`). Standalone events only, never on a series; not in the mobile API yet. Not a column in the matrix below: its rows say where it applies⁶ |
| `JUDGE` | The hackathon judging workspace only ([Hackathon judging](HACKATHON.md)): reading and scoring the submissions the judge may see, with private reviews. Standalone events only. It satisfies no other check, and a non-member whose only grant is `JUDGE` is *judge-only*: the dashboard shows the judging workspace and nothing else (`isJudgeOnly`) |
| `REVIEW_PROPOSALS` | Proposal review ([Call for speakers](SPEAKER_CALL.md#reviewing-proposals)), shown as **Review proposals** in the grant picker: the event's proposal list and pages, writing, changing and removing one's own score, recommendation and private comment. Reviewers see submitted and decided proposals they are not a speaker on (never withdrawn ones, never email addresses or EMAIL/PHONE answers, never other reviewers' scores or comments, and no speaker names with anonymous review). Standalone events only (refused on a series, like `JUDGE`) and web-only (left out of the mobile API). It is isolated like `JUDGE`: it satisfies no other check, and a non-member whose grants are only isolated ones including it is *reviewer-only*: the dashboard shows the review link (and the judging workspace if they also judge) and nothing else (`isReviewerOnly`). `events.manage` covers it. Running the call (settings, formats, questions, opening and closing), every review, the averages and the CSV stay with owners and admins (`events.manage`). Not a column in the matrix below: its rows say where it applies⁸ |
| `MANAGE_SPEAKERS` | The speaker portal ([Speaker portal](SPEAKER_PORTAL.md)), shown as **Speakers** in the grant picker: Event page · Speakers, speakers' private email addresses and portal links, the portal settings, approving or declining speakers' profile changes (which changes the public page), the private speaker questions and every speaker's answers, showing or hiding slides and downloading them, sending and removing speaker tickets, and emailing a speaker's share kit. Standalone events only (refused on a series) and web-only (left out of the mobile API). `events.manage` covers it; **Edit details** alone does not reach it. Not a column in the matrix below⁹ |
| `MANAGE_SPONSORS` | The sponsor portal ([Sponsor portal](SPONSOR_PORTAL.md)), shown as **Sponsors** in the grant picker: Event page · Sponsors, sponsor contacts and their portal links, approving or declining sponsors' profile changes (which changes the public sponsor profile), the deliverables checklist, reviewing and downloading what sponsors sent, emailing share kits, and each sponsor's staff passes (setting the limit and removing passes, which cancels those tickets; `MANAGE_REGISTRATIONS` does not cover them, and Guests · People refuses to edit or remove them), each sponsor's lead capture (turning it on or off and replacing the booth code; the lead count only, never who shared), and each sponsor's report (reading its counts and showing it in the sponsor's portal). Standalone events only (refused on a series, like `JUDGE`) and web-only (the mobile API ignores it). It satisfies no other check: adding, editing and publishing sponsors in Page & programme stays `EDIT_DETAILS`. The table below has no column for it; it unlocks only the rows marked ⁷ |

## When a member loses access

What a member set up stops with their power to set it up. One module,
`lib/core/memberAccessCleanup.ts`, is called inside the transaction of every
path where a member loses an organisation permission:

| Path | Function | Permissions treated as lost |
| --- | --- | --- |
| Removed (`removeMember`) | `endMembershipAccess` | all |
| Leaves (`leaveOrganisation`) | `endMembershipAccess` | all |
| Account deleted (`deleteAccountNow`, for each organisation they were still in) | `endMembershipAccess` | all |
| Role changed (`setMemberRole`) | `cleanUpLostPermissions` | the difference between the old and new role, plus `webhooks.manage` whenever the new role is Member (`lostAfterChange`) |
| Custom role edited or archived (`updateOrganisationRole`, `archiveOrganisationRole`) | `cleanUpLostPermissions`, for every member holding the role | what the role no longer gives, plus `webhooks.manage` (no custom role gives it) |
| A webhook is about to be sent (`deliverClaimed` in `lib/webhooks/delivery.ts`) | `pauseEndpointIfCreatorLostAccess`, under the creator's row lock | `webhooks.manage`, when the member who answers for the endpoint no longer holds it in that organisation (audited `creator_role_changed`, or `creator_removed` with no membership; the delivery fails as "Endpoint paused") |

Each rule is keyed to the permission the object needs, and every query
carries the organisation id, so the same person's objects in another
organisation, and other members' objects, are never touched:

| Lost permission | What happens | Audit |
| --- | --- | --- |
| `integrations.manage` | Every connection the member made (`IntegrationConnection.connectedByUserId`) is disconnected through the ordinary disconnect path (`lib/integrations/disconnect.ts`): the stored credentials, its syncs, row maps and quota window are deleted in the transaction. The provider is not asked to revoke the grant ([why](INTEGRATIONS.md#when-the-member-who-connected-it-loses-access)). Copies already made stay in the outside service | `INTEGRATION_DISCONNECTED` per connection (`automatic: true`, `reason: connector_<path>`) |
| `webhooks.manage` | Every endpoint the member answers for is **paused**, not deleted: `enabled = false`, `disabledReason = "creator_lost_access"`, queued deliveries marked failed. The member who answers for an endpoint is `WebhookEndpoint.createdByUserId`: its creator, or whoever last changed its URL or event types, rotated its secret, or turned it back on after a pause (each of those is a takeover). The webhooks page shows **Paused: needs review** with the reason; anyone holding `webhooks.manage` turns it back on (recent sign-in) and answers for it from then on. An endpoint that was already off (switched off or auto-disabled) gets the same reason, with its deliveries untouched, so turning it on later is the same reviewed takeover; it is not counted as paused | `WEBHOOK_ENDPOINT_PAUSED` per endpoint (host, `automatic: true`, `reason: creator_<path>`, `alreadyOff` when it was off) |
| `events.collaborators` | The member's unused co-organiser invites are deleted (above). Grants they already **gave** to other accounts are other people's access and are never deleted automatically: `EventCollaborator.grantedByUserId` records who gave each grant (the creator of the accepted invite, or whoever last changed or confirmed it), and grants whose giver no longer holds `events.collaborators` are listed for review on the Members page and marked **Needs review** in the event's co-organisers card (`loadCollaboratorGrantsForReview`). An owner or admin chooses **Keep access** (`confirmEventCollaborator`, which makes them the recorded giver) or **Remove access** | `coOrganiserGrantsToReview` on the membership event; `EVENT_COLLABORATOR_CONFIRMED` on keep |
| `members.invite` | The member's unused invite links are deleted (above) | `invitesRevoked` |
| `api.manage` | Nothing stops: machine API clients belong to the organisation ([Machine API clients](#machine-api-clients)). Active clients the member created (read from `API_CLIENT_CREATED` audit events; the client row records no creator) are counted so the owners can rotate credentials | `apiClientsKept` |

The membership's own audit event (`MEMBER_REMOVED`,
`ORGANISATION_MEMBER_LEFT`, `MEMBERSHIP_ROLE_CHANGED`,
`ORGANISATION_ROLE_UPDATED`, `ORGANISATION_ROLE_ARCHIVED`, or
`MEMBER_ACCESS_ENDED` with no actor for an account deletion) carries the
counts: `integrationsDisconnected`, `integrationSyncsStopped`,
`webhooksPaused`, `coOrganiserGrantsToReview`, `apiClientsKept`. Audit
metadata holds counts, provider names and webhook hosts only.

When anything was disconnected or paused, or needs review, every other owner
gets a `member-access-notice` email (essential; counts only, never who the
member was; dropped at delivery unless the recipient still owns the
organisation).

`grantedByUserId` is nullable and was not backfilled: grants made before it
was recorded have no giver and are never listed for review. It has no foreign
key, so a grant still shows for review after its giver's account is deleted.
A grant leaves the review list when it is kept, changed or removed, and when
its giver holds `events.collaborators` again.

Creating a connection, a webhook endpoint, a member invite link or a
co-organiser invite, and taking a webhook endpoint over (changing its URL or
event types, rotating its secret, turning it on), read the member's
permission again inside the transaction, under the member's `User` row lock
and their custom role `FOR SHARE` (`memberStillHolds` in
`lib/memberInviteCleanup.ts`), the locks removal, leaving and role changes
take. One that races them either commits first and is cleaned up, or is
refused. Every path takes the member's row lock before the organisation's.

Disconnecting deletes one `IntegrationSyncRow` per registration per sync by
cascade, so these transactions pass an explicit 60-second limit
(`MEMBERSHIP_CHANGE_TRANSACTION`) rather than Prisma's default 5 seconds. A
removal with 40,000 such rows takes about 20 ms and one with 500,000 about
250 ms on a development laptop.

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
| Guests · Teams (TEAM events): list, approve, decline, give spot, rename, move member, delete and undo | `app/actions/team-admin.ts` via `resolveOrganiserEvent` (`lib/core/teams.ts`): `canManageRegistrationsFor`. Once judging has started or results are published, renaming or deleting a team whose project is in the competition, moving someone into it, or taking away its last member (here or in Guests · People) also needs `events.manage` (`organiserCompetitionRefusalTx`, below the table) | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Crew ([Event crew](CREW.md)): list and food summary, add, edit, show/hide, reorder, remove, photo upload, sign-up link create/rotate/disable | `app/actions/crew.ts` via `resolveOrganiserEvent` (`lib/core/teams.ts`): `canManageRegistrationsFor` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Shifts ([Volunteer shifts](VOLUNTEER_SHIFTS.md)): board, add/edit/delete shifts, assign and take off crew, check in/out and hours from the board, sign-up switch, **Send shift schedule** (with the shift-change email on save), **CSV** (`GET /api/exports/events/:id/crew-hours`) | `lib/core/crewShifts.ts` `resolveVolunteerEvent(…, "manage")` via `app/actions/crew-shifts.ts`: `MANAGE_VOLUNTEERS`⁶ | Yes | — | — | — | — | — | — | — | Yes |
| Check-in desk: **Crew shifts** (`?mode=shifts`; scan or search crew, check in to the current shift, check out, undo a check-in just made) | `resolveVolunteerEvent(…, "desk")`: `CHECK_IN`, limited to a shift happening now (`deskMayChangeShiftAttendance`)⁶ | Yes | — | — | — | — | Yes | — | — | Yes |
| Guests · People: Export CSV / Export emails (current filters) | `GET /api/exports/events/:id/attendees`, `…/attendee-emails`: admin or `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Teams: Export CSV (current filters) | `GET /api/exports/events/:id/teams` via `resolveOrganiserEvent`: admin or `MANAGE_REGISTRATIONS` | Yes | — | — | Yes | — | — | — | — | Yes |
| Guests · Invites | `app/actions/invites.ts`: `MANAGE_INVITATIONS` | Yes | — | — | — | Yes | — | — | — | Yes |
| Event page · Details (title, dates, venue, capacity, privacy, discovery, registration window, cover, logo) | `updateEvent`, `uploadEventCoverImage`: admin; on a live event, changing privacy or discovery also needs `events.publish`, like the status (the form shows them greyed out with a note without it) | Yes | — | — | — | — | — | — | — | — |
| Event page · Page & programme: content editor | `app/actions/event-website.ts`: `EDIT_DETAILS` | Yes | — | Yes | — | — | — | — | — | Yes |
| Event page · Page & programme: **Share kits** settings and each speaker's or sponsor's **Share kit** ([Features](FEATURES.md#share-kits)) | `updateShareKitSettingsForUser` in `lib/core/shareKits.ts`, audited: `EDIT_DETAILS`; the kit images themselves are public for published speakers and sponsors | Yes | — | Yes | — | — | — | — | — | Yes |
| Event page · Sponsors: deliverables checklist, contacts, portal invitations and links, profile change approval, deliverable review, Email share kit, staff pass limit and removing staff passes, lead capture and booth codes, the sponsor report and showing it in the portal ([Sponsor portal](SPONSOR_PORTAL.md))⁷ | `lib/core/sponsorPortal.ts`, `lib/core/sponsorStaff.ts`, `lib/core/sponsorLeads.ts` and `lib/core/sponsorReport.ts` via `eventWebsiteContextForUser`, audited: `events.manage` (owners, admins, custom roles) or `MANAGE_SPONSORS` | Yes | — | — | — | — | — | — | — | Yes |
| Event page · Sponsors: download a sponsor's deliverable file⁷ | `GET /api/events/:eventId/sponsor-files/:submissionId` (`loadSponsorFileForUser`): `events.manage` (owners, admins, custom roles) or `MANAGE_SPONSORS`; one empty 404 otherwise | Yes | — | — | — | — | — | — | — | Yes |
| Event page · Speakers: private addresses, portal invitations and links, settings, profile change approval, private questions and answers, slides visibility, speaker tickets, Email share kit ([Speaker portal](SPEAKER_PORTAL.md))⁹ | `lib/core/speakerPortal.ts` via `eventWebsiteContextForUser`, audited: `events.manage` (owners, admins, custom roles) or `MANAGE_SPEAKERS` | Yes | — | — | — | — | — | — | — | Yes |
| Event page · Speakers: download a speaker's slides⁹ | `GET /api/events/:eventId/speaker-slides/:resourceId` (`loadSpeakerSlidesForUser`): `events.manage` or `MANAGE_SPEAKERS`; one empty 404 otherwise | Yes | — | — | — | — | — | — | — | Yes |
| Event page · Page & programme: "Open schedule" | schedule page and actions: `PUBLISH_AND_SCHEDULE` | Yes | — | — | — | — | — | Yes | — | Yes |
| Event page · Registration form | `app/actions/registration-form.ts`: `requireOrgRole(ADMIN)` | Yes | — | — | — | — | — | — | — | — |
| Emails: compose, test, send, history | `lib/core/broadcasts.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Emails: Attendance confirmation card (preview, ask guests, ask newly confirmed guests, remind people who haven't replied)⁴ | `lib/core/attendanceCheck.ts`: admin (`guests.email`, exactly as broadcasts) | Yes | — | — | — | — | — | — | — | — |
| Emails: Attendance confirmation card, **Free the place when a guest says No** switch⁴ | `setAttendanceReleaseOnDeclineForUser`: `guests.email` **and** `canManageRegistrationsFor` (a No then cancels the registration); others see it read-only | Yes | — | — | — | — | — | — | — | — |
| Guests · People: **Share attendance link** in a confirmed, non-crew guest's menu (one-off events, before the start)⁴ | `issueAttendanceLinkForUser` in `lib/core/attendanceCheck.ts`: `guests.email` **and** `canManageRegistrationsFor`, because the link can release the guest's place | Yes | — | — | — | — | — | — | — | — |
| Check-in: desk, counts, ID cards | `lib/core/checkin.ts`: `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk: badge designer **Save for all desks** (the event's shared badge design; the PIN station only reads it) | `saveBadgeDesignForUser` in `lib/core/badgeDesigns.ts`: `CHECK_IN`, `badgeDesign` rate limit, version check, audited (`BADGE_DESIGN_SAVED`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk: badge designer background image upload (artwork for blank badges or a photo of a pre-printed card; not from the PIN station) | `uploadBadgeBackgroundForUser` in `lib/core/badgeDesigns.ts`: `CHECK_IN`, `upload` rate limit, re-encoded WebP under the organisation, audited (`BADGE_BACKGROUND_UPLOADED`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk: **Print badges in bulk** (`…/check-in/badges`: start a print run, print its batches, **Print again**) | `createBadgePrintRunForUser` and `loadBadgePrintBatchForUser` in `lib/core/badgePrints.ts`: `CHECK_IN`, `badgePrintRun`/`badgePrintBatch` rate limits, a run's batches only for the person who started it within 24 hours, audited (`BADGES_PRINTED`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk (events in a group that take walk-ins): **Add walk-in**, confirm a waitlisted pass while there is room; fast scan's walk-in admission | `admitWalkIn` in `lib/core/walkInEntry.ts` via `lib/core/checkin.ts`: `CHECK_IN` (the PIN station only with the switches below) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk (events in a group that take walk-ins): **Add over capacity** when the event is full (audited) | `admitWalkIn` in `lib/core/walkInEntry.ts`, re-checked under the Event row lock: `CHECK_IN` to reach the desk **and** admin or `MANAGE_REGISTRATIONS`⁵ (the PIN station only with **…when full**) | Yes | — | — | —⁵ | — | —⁵ | — | — | Yes |
| Check-in desk (events in a group): **Check in all** for one booking | `checkInBookingForUser` in `lib/core/checkin.ts`: `CHECK_IN`. The PIN door station's `checkInBooking` action needs the station proof and a scanned code instead (no account), and the offline desk queues one ordinary check-in per person | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk: attendance confirmation badge on a looked-up guest (no note) | `lib/core/checkin.ts`: `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in: check-in lists card, list switcher, scan/search into a list, undo, list guest view | `lib/core/checkinLists.ts` (`checkInToListForUser`, `undoListCheckInForUser`, `lookupListAttendeesForUser`): `CHECK_IN` (`canCheckInToLists`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in: Manage lists (create, rename, reorder, archive, restore, requires entry check-in) | `lib/core/checkinLists.ts` (`createCheckInListForUser`, `updateCheckInListForUser`, `reorderCheckInListsForUser`): `EDIT_DETAILS` (`canManageCheckInLists`) | Yes | — | Yes² | — | — | — | — | — | Yes |
| Check-in settings: **Track attendance at sessions**; **Only after entry check-in** on a session's desk ([Session check-in](SESSION_CHECK_IN.md)) | `setSessionCheckInForUser` in `lib/core/sessionCheckIn.ts`, `updateCheckInListForUser`: `EDIT_DETAILS` (`canManageCheckInLists`), audited | Yes | — | Yes² | — | — | — | — | — | Yes |
| Check-in desk: **Choose a session**, **Room mode** (scan into the session running in a room) | `checkInToListForUser`, `checkInToRoomForUser` in `lib/core/sessionCheckIn.ts`: `CHECK_IN` (`canCheckInToLists`) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in settings: **Door station can check in to sessions**; **At the door station** on one of the organiser's own lists | `setStationSessionCheckInForUser`, `setCheckInListStationForUser` in `lib/core/sessionCheckIn.ts`: admin (`events.manage`), audited | Yes | — | — | — | — | — | — | — | — |
| Check-in desk: search and offline roster (every registration, with answers, ticket links and pass scan codes); mobile guest list and guest detail | `lookupAttendeesForCheckInForUser`, `downloadOfflineCheckInRosterForUser` in `lib/core/checkin.ts`; mobile `GET …/guests`, `…/guests/:rsvpId` (`lib/mobile/permissions.ts`): `CHECK_IN` | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in settings: **Separate check-in for each day** and **New day starts at** ([Per-day check-in](DAILY_CHECK_IN.md)) | `setDailyCheckInForUser` in `lib/core/checkInDays.ts`, under the Event row lock, audited: `EDIT_DETAILS` | Yes | — | Yes | — | — | — | — | — | Yes |
| Check-in: door station PIN on/reveal/rotate/off | `app/actions/checkin-station.ts`: admin + fresh sign-in | Yes | — | — | — | — | — | — | — | — |
| Check-in desk (individual events outside a group that take walk-ins, [Features](FEATURES.md#on-the-spot-registration)): **Add walk-in** (name, optional email, Ask at the door answers; registered, confirmed and checked in), and the same through the mobile app | `addWalkInForUser` in `lib/core/standaloneWalkInsDesk.ts` → `addStandaloneWalkIn`: `CHECK_IN` (the PIN station only with **Door station can add walk-ins**) | Yes | — | — | — | — | Yes | — | — | Yes |
| Check-in desk (individual events outside a group): **Add over capacity** when the event is full (audited) | `addStandaloneWalkIn`, re-checked under the Event row lock: `CHECK_IN` **and** admin or `MANAGE_REGISTRATIONS`⁵ (the PIN station only with **…when full**) | Yes | — | — | —⁵ | — | —⁵ | — | — | Yes |
| Check-in settings: **Door registration QR** (create, replace, turn off, opening time) | `createDoorLinkForUser`, `setDoorWindowForUser`, `turnOffDoorLinkForUser` in `lib/core/walkInSettings.ts`: admin (`events.manage`) | Yes | — | — | — | — | — | — | — | — |
| Check-in settings: walk-in **Entry** mode and **Places held for walk-ins** (grouped events and individual events outside a group; never team events; others see them read-only) | `setEntryModeForUser` in `lib/core/walkInSettings.ts`: admin (a co-organiser's `EDIT_DETAILS` is not enough, because it changes who can register and how many places are free) | Yes | — | — | — | — | — | — | — | — |
| Check-in settings: **Door station can add walk-ins** (and **…when full**) | `setStationWalkInsForUser` in `lib/core/walkInSettings.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Check-in: Export attendance | attendee CSV route | Yes | — | — | —¹ | — | — | — | — | Yes |
| Feedback: form, settings, certificate builder | `app/actions/feedback-form.ts`, `app/actions/certificate.ts`: admin | Yes | — | — | — | — | — | — | — | — |
| Feedback: responses (paged, `loadFeedbackResponsesPage`) and CSV | `GET /api/exports/events/:id/feedback`: admin | Yes | — | — | — | — | — | — | — | — |
| Feedback: response summary (response rate, responses per day, rating and choice counts, latest written answers) | page render; `canViewFeedbackResponses`: admin; answers only, never joined to registrations (`lib/eventDashboard/feedback.ts`) | Yes | — | — | — | — | — | — | — | — |
| Analytics: numbers (key numbers, funnel, sign-ups, sign-up heatmap, lead time and pace estimate, at the door, check-in list progress, attendance replies and reply times, teams, choice-answer counts) | page render; `canViewAnalytics`; counts only, never names, tokens or typed answers (`lib/eventDashboard/analytics.ts`, `lib/eventDashboard/timing.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: compared with your other events (titles and counts of the organisation's other events) | page render; `permissions.isAdmin` (owner/admin), every query scoped by the organisation id (`lib/eventDashboard/benchmarks.ts`); a collaborator's grant covers this event only, so they don't see it | Yes | — | — | — | — | — | — | — | — |
| Analytics: Session attendance (check-ins per session, stars, starred and came) | page render; `canViewAnalytics`; counts only (`lib/eventDashboard/sessionAttendance.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: How the door ran (check-ins and undos, busiest minute, best five minutes, desk / app / station / offline, number of staff, each day, check-in lists) | page render; `canViewAnalytics`; counted in PostgreSQL, no guest data (`lib/eventDashboard/doorOps.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: Who checked people in (check-ins and undos per team member, by name, never email) | page render; organisation owner/admin only (`permissions.isAdmin`, names loaded only then); others with Analytics see the number of people | Yes | — | — | — | — | — | — | — | — |
| Analytics: Live now (`GET /api/events/:eventId/analytics/live`, polled every 15 seconds while visible) | route: session, organisation from the event row, `eventCapabilities(...).canViewAnalytics` (owner/admin or the exact `MANAGE_REGISTRATIONS` grant on the event), `analyticsLive` limit (60 a minute per user), counts only, `private, no-store`; the same empty 404 for every refusal | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: page visits (views, visitors, sources, sign-ups during a visit) | page render; `canViewAnalytics`; daily counts only (`lib/pageAnalytics/read.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: sign-ups, cancellations and the waitlist (registration status history) | page render; `canViewAnalytics`; one event's rows only, counts and durations, never registration ids, names or emails (`lib/eventDashboard/statusHistory.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: registration form (funnel, left without registering, where people stop per question) | page render; `canViewAnalytics`; daily counts per question key only, never answers (`lib/formAnalytics/read.ts`) | Yes | — | — | Yes | — | — | — | — | Yes |
| Analytics: report PDF | report route: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: co-organisers (invite, grants, remove, cancel invite) | `app/actions/event-collaborators.ts`: admin; inviting, changing grants and removing also need a recent sign-in (`reauthRequired`), checked before any rate limit: invites on the `invite` budget, changes and removals on the general `action` budget | Yes | — | — | — | — | — | — | — | — |
| Settings: event address (slug) | `updateEventSlug`: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: clone | `cloneEvent`: admin | Yes | — | — | — | — | — | — | — | — |
| Settings: embed snippets | none (public URLs); admin-only by product rule | Yes | — | — | — | — | — | — | — | — |
| Settings: delete event | `deleteEvent`: admin | Yes | — | — | — | — | — | — | — | — |
| Schedule page (`…/schedule`) | page and `saveSession`/track/delay actions: `PUBLISH_AND_SCHEDULE` | Yes | 404 | 404 | 404 | 404 | 404 | Yes | 404 | Yes |
| Schedule page: "Now and next" notice | `setNowScreenNotice` (`lib/core/nowScreen.ts`): `PUBLISH_AND_SCHEDULE` | Yes | 404 | 404 | 404 | 404 | 404 | Yes | 404 | Yes |
| Schedule page: "Now and next" display link (create, replace, turn off) | `createDisplayLink`/`revokeDisplayLink` (`lib/core/nowScreen.ts`): admin only, never a grant | Yes | 404 | 404 | 404 | 404 | 404 | — | 404 | — |
| Check-in page (`…/check-in`) | page and check-in actions: `CHECK_IN` | Yes | 404 | 404 | 404 | 404 | Yes | 404 | 404 | Yes |
| Print badges page (`…/check-in/badges`) | check-in layout guard and page: `CHECK_IN` | Yes | 404 | 404 | 404 | 404 | Yes | 404 | 404 | Yes |
| Judging tab: shown | page render; `canJudge` or `canManageJudging`, and the event uses judging (`eventUsesJudging`) | Yes | — | — | — | — | — | — | Yes | Yes |
| Judging: workspace (submissions to judge, scores, private review, Score next project) | `lib/judgingAccess.ts` `resolveJudgeContext`, `lib/core/judging.ts` (`nextSubmissionForJudge` uses the list's visibility query): admin or `JUDGE`; conflict-of-interest entries hidden | Yes | — | — | — | — | — | — | Yes | Yes |
| Call for speakers (`/speaker-call`: start, settings, formats, questions, open and close, counts) | `speakerCallOrganiser` (`lib/core/speakerCalls.ts`) and the page guard: `events.manage` | Yes | — | — | — | — | — | — | — | — |
| Proposal review (`/proposals`, `/proposals/:proposalId`): list, filters, proposal, own review (save, change, remove)⁸ | `resolveProposalReviewer` (`lib/core/proposalReviews.ts`), the layout guard and `app/actions/proposal-reviews.ts`: `events.manage` or `REVIEW_PROPOSALS`; one 404 otherwise; no one reviews a proposal they are a speaker on | Yes | 404 | 404 | 404 | 404 | 404 | 404 | 404 | Yes |
| Proposal review: every review with comments, averages, withdrawn proposals | `loadProposalForReview`/`listProposalsForReview` with `organiser`: `events.manage` | Yes | — | — | — | — | — | — | — | — |
| Proposal review: **Download CSV** (current filters) | `GET /api/exports/events/:id/proposals`: `events.manage` and `exports.attendees`; one empty 404 otherwise | Yes | — | — | — | — | — | — | — | — |
| Proposal decisions: set a decision, **Send decisions** ([Call for speakers](SPEAKER_CALL.md#decisions)) | `setProposalDecision`/`sendProposalDecisions` (`lib/core/proposalDecisions.ts`): `events.manage`; never on a proposal the organiser is a speaker on; reviewers never see an unsent decision | Yes | — | — | — | — | — | — | — | — |
| Schedule editor: the **Unscheduled** tray and **Place in schedule** | `loadUnscheduledProposals`/`scheduleProposal`: `events.manage` (which covers `PUBLISH_AND_SCHEDULE`); a co-organiser with only the schedule grant sees the schedule without the tray | Yes | — | — | — | — | — | — | — | — |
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
broadcast rule exactly: `guests.email` (organisation owners and admins, or a
custom role with it). No grant covers emailing guests (`sendEmails` is
admin-only on mobile too), so every collaborator grant, `JUDGE` and "All
grants" are refused with "You do not have permission to email attendees.",
and the card is not shown to them. Freeing places is registration
management: the release-on-decline switch and **Share attendance link** (a
link that can cancel that guest's registration) also need
`canManageRegistrationsFor` on the event (`events.manage`, `guests.manage`
or the `MANAGE_REGISTRATIONS` grant), and are refused with "You need
permission to manage this event's registrations to do this." otherwise.
Asking every guest stays on `guests.email`; their No releases a place only
when someone with registration management turned the switch on. The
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

⁶ `MANAGE_VOLUNTEERS` is the only grant that reaches the Guests · Shifts
rows (with organisation owners and admins); no other grant, and no member
role, does. A co-organiser whose only grant is `MANAGE_VOLUNTEERS` sees the
Guests tab open on Shifts, and "You do not have permission" on People, Crew
and Invites. Shift emails go to the crew only (never guests) and only by
hand, which is why this grant may send them while emailing guests stays
owner/admin only (footnote 4). The desk's Crew shifts mode follows
`CHECK_IN`, the desk's own rule, so door staff can check crew in to shifts
without managing them, but only on a shift happening now: check in from an
hour before it starts until it ends, check out while it runs or up to four
hours after, and undo a check-in within ten minutes of it, before a
check-out (`deskMayChangeShiftAttendance` in `lib/crewShifts.ts`). Undoing a
check-out, older corrections and hours stay on the board.

⁷ `MANAGE_SPONSORS` has no column above: a co-organiser whose only grant
is `MANAGE_SPONSORS` opens the dashboard, sees the Event page tab with
**Sponsors** and "no permission" notes on the other sub-tabs, and nothing
else; **Edit details** alone does not reach the sponsor portal. The
sponsor's own portal (`/sponsor/:token`) needs no account: the emailed link
is the only credential (see [Security](SECURITY.md#tokens-and-sensitive-links)).
A custom role reaches the portal through `events.manage`, which stands in for
`MANAGE_SPONSORS` like every other grant; `guests.manage` does not.

⁸ `REVIEW_PROPOSALS` has no column above: it reaches only the proposal
review rows. A non-member whose grants are only `REVIEW_PROPOSALS` (or it
and `JUDGE`) opens the event dashboard to **Proposals to review** and nothing
else; a member or a co-organiser with other grants sees the same card above
the tabs. Reviewers never see a proposal they sent, that was sent to their
account email, or that names that email as a co-speaker (the address counts
whether or not it is verified, because the rule only ever hides). Owners and
admins see such a proposal with a note but can't review it either.

A saved view only selects filters inside a list. It is never an access
grant: the list's own check runs first, a shared view is listed only to
people who pass that check on that event, and someone else's private view
reads as missing. Only its creator renames or re-shares a view.

Managing judging (settings, rubric, assignments, disqualification, awards,
results, scores CSV) is deliberately owner/admin only. It is not covered by
`MANAGE_REGISTRATIONS` or any other grant: judging decides the competition's
outcome rather than who attends, so a co-organiser who runs the guest list
cannot rewrite the rubric or publish winners. For the same reason, once
judging has started or results are published, the guest-list changes that
would delete or reshape an entry in the competition (the trigger of the
entrant rules in [Hackathon judging](HACKATHON.md)) need `events.manage`:
deleting a team or renaming it, moving someone into it, and removing or
moving away a team's last member or a solo entrant with a submitted or
disqualified project. Others get "Judging has started and this entry's
project is part of the competition, so only someone who manages judging can
change or remove it now." See [Hackathon judging](HACKATHON.md#judges).

## Series page

`/dashboard/:orgSlug/series/:seriesId`, driven by `seriesCapabilities` with the
series-level grant. Grants on a standalone event never reach a series, and a
series grant never reaches a standalone event.

| Control | Server check | Admin | Member | `MANAGE_REGISTRATIONS` | `MANAGE_INVITATIONS` | `PUBLISH_AND_SCHEDULE` | Other grants (`JUDGE` cannot be granted on a series) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Open the page | membership, or any grant on the series | Yes | Yes | Yes | Yes | Yes | Yes |
| Series details form, delete series | `updateEventSeriesMeta`, `deleteEventSeries`: admin; on a live series, changing the privacy also needs `events.publish` (greyed out with a note without it) | Yes | — | — | — | — | — |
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
ask `hasOrgPermission(membership, permission)` (or `requireOrgPermission` /
`guardOrgPermission` for pages) with a membership read by `getMembership`,
which includes its custom role; the helpers in `lib/permissions.ts`
(`canManageEvents`, `canCreateEvents`, `canPublishEvents`,
`canManageWebhooks`, `canManageEmailTemplates`, `canManageMembers`,
`canManageApiAccess`, `canDeleteOrg`) are one-line wrappers around it. There
is no role-rank helper: a check names the permission it needs. The
membership is read from the database for each request, so a role or custom
role change applies at once. Collaborator grants (`EventPermission`, above)
are a separate per-event model; a non-member holds no organisation
permission.

**Custom roles** says whether a [custom role](#custom-roles) may include the
permission. Owner-only permissions are never grantable, and neither is
managing co-organisers, because its holder could give themselves any grant,
nor managing integrations, which copies guests' details outside Yuyu (owners
and admins only, roadmap 7.2), nor managing webhooks, which sends
registration events to an address its holder picks, nor removing guests'
details for good (`guests.removeData`); so no custom role can reach more than
an admin.
**Checked by** names the server checks that enforce the permission.
`tests/unit/permission-catalogue.test.ts` pins this table to the catalogue,
and `tests/integration/permission-catalogue.db.test.ts` and
`tests/integration/custom-roles.db.test.ts` check it against the real server
checks for every built-in role and for custom roles.

| Permission | Label | Owner | Admin | Member | Custom roles | Checked by |
| --- | --- | --- | --- | --- | --- | --- |
| `org.view` | See the organisation | Yes | Yes | Yes | Grantable | `requireOrgMembership` (`requireOrgPermission(org.view)`), `requireOrgDashboardAccess`, the Members layout; members open every event dashboard read-only (`loadEventDashboard`). Every custom role includes it |
| `org.settings` | Edit organisation profile | Yes | Yes | — | Grantable | `updateOrganisation` (`app/actions/org.ts`), `uploadOrganisationLogo`, the profile form on Settings, `setOrganisationWalletPasses` (`lib/core/organisationWallet.ts`) and the wallet passes card; the Settings segment admits anyone holding one of `ORG_SETTINGS_PERMISSIONS` and each section checks its own |
| `org.delete` | Delete the organisation | Yes | — | — | Never | `deleteOrganisation`: `canDeleteOrg` and a fresh sign-in |
| `org.retention` | Set the retention policy | Yes | — | — | Never | `updateOrganisationRetentionAction` (`app/actions/retention.ts`): `canManageRetention` and a fresh sign-in; admins see the policy read-only in Settings. Roadmap 2.3, see [Retention policies](RETENTION.md) |
| `org.transferOwnership` | Hand over ownership | Yes | — | — | Never | Reserved: ownership can't be handed over in the app yet |
| `events.create` | Create events | Yes | Yes | — | Grantable | `createEvent`, `createEventSeries`: `canCreateEvents`; `createEventGroupAction` (with `events.manage`); `cloneEvent` (with `events.manage`); `uploadEventCoverImage` (`events.create` or `events.manage`); the create buttons on the dashboard home and overview |
| `events.manage` | Manage every event | Yes | Yes | — | Grantable | `canManageEvents` (`updateEvent`, `deleteEvent`, `updateEventSlug`, series edits, event groups, short links, passes); stands in for every co-organiser grant on every event (`ORG_PERMISSIONS_COVERING_GRANT` in `canAccessEvent`, `guardEventPermission`, `eventCapabilities`, the check-in and series pages, the live door analytics route and the mobile event context); `requireOrgPermission(events.manage)` in the registration form, feedback form, certificate and door station actions and the event group pages; `feedbackAccessForUser` (web and mobile); walk-in settings (`lib/core/walkInSettings.ts`); the door-station switches for sessions and lists (`lib/core/sessionCheckIn.ts`); judging (`resolveJudgingOrganiser`, `resolveJudgeContext`, judge eligibility via `membershipsHoldingWhere`) and judging saved views; organiser changes to a team or registration in the competition once judging has started (`organiserCompetitionRefusalTx` in `lib/core/submissionLifecycle.ts`); an event's shorter retention period with `guests.removeData` (`updateEventRetentionAction`, `app/actions/retention.ts`) |
| `events.publish` | Publish events | Yes | Yes | — | Grantable | `publishEvent`, a status change in `createEvent`/`updateEvent`/`createEventSeries`/`updateEventSeriesMeta`, a privacy or discovery change of a live event or series in `updateEvent`/`updateEventSeriesMeta`, the registration window core: `canPublishEvents`; `setEventGroupPublishedAction` (with `events.manage`); "Now and next" display links (`lib/core/nowScreen.ts`, the schedule page), never a grant |
| `events.collaborators` | Manage co-organisers | Yes | Yes | — | Never | `app/actions/event-collaborators.ts`; co-organiser presets (`lib/core/organisationRoles.ts`) |
| `guests.manage` | Manage guests on every event | Yes | Yes | — | Grantable | Stands in for `MANAGE_REGISTRATIONS`, `MANAGE_INVITATIONS` and `CHECK_IN` on every event and series (`canAccessEvent`, `canManageRegistrationsFor`, walk-in desk admission); the attendee scope of the dashboard home and overview (`buildAttendeeScope`) and the pending-approval counts (`lib/appShell.ts`, `lib/dashboardHome.ts`) |
| `guests.email` | Email guests | Yes | Yes | — | Grantable | `lib/core/broadcasts.ts`, `lib/core/attendanceCheck.ts` (the release-on-decline switch and a shared link also need registration management, footnote 4), "Send push" (`lib/core/push.ts`, [Push notifications](PUSH_NOTIFICATIONS.md)); results emails (`publishJudgingResults` when the email switch is on, `sendResultsAnnouncement`) |
| `followers.email` | Email followers | Yes | Yes | — | Grantable | `announceEventToFollowersForUser` and `canEmailFollowers` (`lib/core/followers.ts`): `hasOrgPermission`; the publish dialog and the Emails tab only offer it to holders. Follower counts are under `analytics.view` (organisation analytics) |
| `exports.attendees` | Export guest data | Yes | Yes | — | Grantable | `/api/exports/events/:id/attendees` and `/teams` (`canExportEventGuests`: this permission or the real `MANAGE_REGISTRATIONS` grant on that event), `/feedback`, `/judging` |
| `guests.removeData` | Remove guests' personal details | Yes | Yes | — | Never | `canRemoveGuestData`: an event's shorter retention period (`updateEventRetentionAction`, with `events.manage`) and an event group's **Remove personal details** (`removeGroupPersonalDataAction`, with `events.manage` and a fresh sign-in). Not grantable: removed details can't be restored |
| `analytics.view` | View analytics | Yes | Yes | — | Grantable | Analytics layout and page `requireOrgPermission(analytics.view)`, `/api/exports/orgs/:orgSlug/analytics`, the report PDF routes, event comparisons (`canCompareEvents`) and `canDownloadReports` |
| `members.invite` | Invite members | Yes | Yes | — | Grantable | `createOrgInvite`, `revokeOrgInvite`; emails and invite links on the Members page; the overview's "Invite people" shortcut |
| `members.remove` | Remove members | Yes | Yes | — | Grantable | `removeMember` with the target rules in `lib/memberRemoval.ts` (mirrored on the Members page) and a fresh sign-in |
| `members.roles` | Change roles | Yes | — | — | Never | `updateMemberRole` (`setMemberRole`): `canManageMembers` and a fresh sign-in; Settings → Roles (`lib/core/organisationRoles.ts`, a fresh sign-in); a custom role on an invite link |
| `webhooks.manage` | Manage webhooks | Yes | Yes | — | Never | `app/actions/webhooks.ts`: `canManageWebhooks`; webhook pages `requireOrgPermission(webhooks.manage)`, the list layout and `guardWebhookEndpoint`. Not grantable: an endpoint sends registration events to an address its holder chooses |
| `api.manage` | Manage API access | Yes | — | — | Never | `app/actions/api-clients.ts`: `canManageApiAccess` and a fresh sign-in; API pages and layout `requireOrgPermission(api.manage)`; the API access card in Settings |
| `mcp.manage` | Manage AI assistants (MCP) | Yes | — | — | Never | `lib/core/mcpSettings.ts` (`updateMcpSettings`, called by `app/actions/mcp-settings.ts`): a fresh sign-in to give assistants more access; the AI assistants page and layout `requireOrgPermission(mcp.manage)`; the AI assistants card in Settings; listing and disconnecting members' OAuth-connected assistants (`revokeOrganisationMcpConnection` in `lib/core/mcpConnections.ts`) ([MCP](MCP.md)). Connecting an assistant through OAuth needs no catalogue permission: any member may, and the assistant's scopes count only while the member's permissions allow the same data ([MCP](MCP.md#scopes-and-permissions)) |
| `emailTemplates.manage` | Design emails | Yes | Yes | — | Grantable | `app/actions/email-templates.ts`: `canManageEmailTemplates`; email template pages and the list layout `requireOrgPermission(emailTemplates.manage)` |
| `integrations.manage` | Manage integrations | Yes | Yes | — | Never | `lib/core/integrations.ts` (`requireIntegrationAdmin`: `hasOrgPermission(…, "integrations.manage")` on a membership loaded with its custom role, behind `app/actions/integrations.ts`); the Integrations layout and page `requireOrgPermission(integrations.manage)`; the Integrations card in Settings. Starting a sync or adding columns also needs a fresh sign-in ([Integrations](INTEGRATIONS.md)). Not grantable: it copies guests' details outside Yuyu, so roadmap 7.2 keeps it to owners and admins |

Target rules stay next to the check and are not permissions: nobody removes
or changes the owner, an admin removes anyone with the Member role, a custom
role holding `members.remove` removes only plain members (no active custom
role), invite links always create members, and custom roles are for the
Member role only.

## Custom roles

An owner can define custom roles in **Settings → Roles**
(`app/dashboard/[orgSlug]/settings/roles`, `lib/core/organisationRoles.ts`).
A custom role (`OrganisationRole`) is a name, a description and a list of
grantable catalogue permissions.

- **Members only.** A custom role applies to a membership with the Member
  role (`Membership.customRoleId`, a CHECK enforces the pairing). Its holder
  has `org.view` plus the role's permissions. Owners and admins keep their
  fixed sets; making someone an admin clears their custom role.
- **No escalation.** `grantable: false` permissions (owner-only ones,
  `events.collaborators`, `integrations.manage`, `webhooks.manage` and
  `guests.removeData`) are refused when a role is saved and ignored if
  they are ever stored, so a custom role never reaches more than an admin.
  `webhooks.manage` was grantable before 2026-12-29: a role saved with it
  keeps the id in its list, but it grants nothing and the roles editor no
  longer offers it. An endpoint a holder answers for is paused (**Paused:
  needs review**) the next time it would send, or when their role is
  edited, archived or changed, whichever comes first
  ([When a member loses access](#when-a-member-loses-access)).
- **Targeted removal only.** `guests.removeData` covers the tools that
  remove guests' details for good while keeping the event (an event's
  shorter retention period, an event group's **Remove personal details**).
  It does not cover deleting an event, series or event group, which
  `events.manage` allows and which removes their registrations too.
  `orgPermissionsFor` also ignores unknown ids, an archived role, and a role
  of another organisation.
- **Who manages them.** Creating, editing, archiving and restoring roles, and
  assigning them, need `members.roles` (the owner) and a sign-in within the
  last 10 minutes. Editing shows who gains or loses what, and the save is
  refused if the role changed since the editor opened (`expectedUpdatedAt`).
  Assigning a role on the Members page shows the same diff for that person.
- **Archiving** returns every holder to the plain Member role at once and
  takes the role off unused invite links; restoring gives it back to nobody.
  Active role names are unique per organisation, ignoring case.
- **Invites.** The owner may pick a custom role for an invite link; the
  newcomer joins with it if it is still active when they accept.
  Anyone with `members.invite` can create plain Member links.
- **Applies at once.** Permissions are read per request on the web and in
  the mobile API (`eventPermissionsFor` takes the same permission set), so a
  change reaches the next request. Losing `members.invite` or
  `events.collaborators` (a role edit, archive or reassignment) deletes the
  unused invites the person created that need it.
- **Event grants.** `events.manage` stands in for every co-organiser grant
  on every event, and `guests.manage` for `MANAGE_REGISTRATIONS`,
  `MANAGE_INVITATIONS` and `CHECK_IN` (`ORG_PERMISSIONS_COVERING_GRANT`).
  CSV downloads still need `exports.attendees` or the real grant.
- **Audited.** `ORGANISATION_ROLE_CREATED`, `_UPDATED` (gained and lost
  permission ids, holder count), `_ARCHIVED`, `_RESTORED`, and
  `MEMBERSHIP_ROLE_CHANGED` (role, custom role id, gained and lost ids). No
  names or emails in metadata.

**Co-organiser presets** (`CollaboratorPreset`) are saved sets of event
grants, managed by anyone with `events.collaborators` on the same page and
offered as **Start from a preset** in the co-organiser invite form. Picking
one only fills in the form: grants never link back to a preset, so editing
or deleting it changes nobody's access (audited as
`COLLABORATOR_PRESET_CREATED`, `_UPDATED`, `_DELETED`).

## Direct organisation role checks

Files that still test the organisation role directly (`isOrgAdmin`,
`requireOrgRole`, `guardOrgRole`, `hasRoleAtLeast`, a literal
`role === "OWNER"`/`"ADMIN"` comparison, or a `role: { in: ["OWNER", "ADMIN"] }`
query) instead of asking `hasOrgPermission`. Since custom roles, every
permission check goes through the catalogue, so every file left here is a
display label or a target rule (**none**).
`tests/unit/permission-catalogue.test.ts` scans `app/`, `components/` and
`lib/` and fails when a file with a direct check is missing from this list,
a listed file no longer has one, or a listed file enforces a permission.

| File | Permission | What it checks |
| --- | --- | --- |
| `app/actions/account-organisations.ts` | none | Target rule: the only owner cannot leave |
| `app/join/org/[token]/page.tsx` | none | Display: "as an Admin" wording |
| `app/super-admin/orgs/[orgId]/page.tsx` | none | Display: role chip |
| `app/super-admin/users/[userId]/page.tsx` | none | Display: role chip |
| `components/account/organisations/data.ts` | none | Target rule: the only owner cannot leave |
| `components/members/MemberRoleActions.tsx` | none | Display: the current choice in the role menu; the owner's row is never editable |
| `components/members/memberSummary.ts` | none | Display: the "admins" filter |
| `lib/accountLifecycleMail.ts` | none | Recipient rules: a crew removal notice goes only to someone who is still an owner or admin, a member access notice only to someone who is still an owner |
| `lib/core/organisationRoles.ts` | none | Target rules: the owner's role never changes, custom roles are for members |
| `lib/dashboardHome.ts` | none | Display: the role label on organisation cards |
| `lib/help/access.ts` | none | Which help articles to show |
| `lib/memberRemoval.ts` | none | Target rules: who may remove whom |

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
| Event groups ([Event groups](EVENT_GROUPS.md)): create, edit, delete; add, remove and change the role of events; group questions | `app/actions/event-groups.ts`: `canManageEvents`, `create`/`action` rate limits, audited; every core query scoped by organisation. Adding a live event that isn't public to a published group also needs `events.publish` (`addEventToGroup`), because the group page lists it | Yes | Yes | — | — |
| Event groups: cover image upload | `uploadEventCoverImage` (`canCreateEvent`, `upload` rate limit), then `updateEventGroupAction` | Yes | Yes | — | — |
| Event groups: publish and unpublish | `setEventGroupPublishedAction` (`setEventGroupPublished`): `canManageEvents`, `action` rate limit, audited | Yes | Yes | — | — |
| Event groups: short link create, regenerate and copy | `createEventGroupShortLink`/`regenerateEventGroupShortLink` in `app/actions/shortLink.ts`: `canManageEvents`, `action` rate limit, audited | Yes | Yes | — | — |
| Event groups: **Remove personal details** (after the group and its events end) | `removeGroupPersonalDataAction` (`lib/core/groupPersonalData.ts`): `canManageEvents` and `guests.removeData` (never a custom role), a fresh sign-in, `action` rate limit, audited with counts only | Yes | Yes | — | — |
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
`sendEmails` (`guests.email`), `manageFeedback` (`events.manage`) and
`manageRegistrationWindow` (`events.publish`) follow the same organisation
permissions as the web, custom roles included: `eventPermissionsFor` takes
the caller's `orgPermissionsFor` set. `manageRegistrations` follows the
organisation permissions that cover `MANAGE_REGISTRATIONS` (`events.manage`,
`guests.manage`) but not the per-event grant, while the web guest list and
the shared RSVP cores also accept the `MANAGE_REGISTRATIONS` grant. The flag only hides controls: a mobile client
that calls a guest action for a collaborator with that grant gets the same
result as the web. Aligning the flag is a mobile contract change and is left
for a mobile release. Mobile collaborations list standalone-event grants only.
`judge` mirrors `canJudge` (`events.manage` or `JUDGE`) on events with submissions
switched on; the mobile judging routes resolve judges with the web's
`resolveJudgeContext`, and a `JUDGE`-only collaborator reaches nothing else
(organiser routes answer `NOT_FOUND`). `MANAGE_VOLUNTEERS` and
`MANAGE_SPONSORS` are web-only like `JUDGE`: `GET /me` leaves them out of
collaborations, and a grant made only of web-only permissions opens no
organiser route (`hasMobileOrganiserPermission`).
The mobile Teams view and whole-team
actions use the web's `canManageRegistrationsFor` (so the
`MANAGE_REGISTRATIONS` grant works there, unlike the `manageRegistrations`
flag).
Check-in lists and room mode in the mobile API (contract 1.9.0) need
`checkIn`, like the web list desk: the routes answer `FORBIDDEN` without it
and the shared cores in `lib/core/checkinLists.ts` and
`lib/core/sessionCheckIn.ts` re-check the event's `CHECK_IN` access
(organisation `events.manage`/`guests.manage` or the grant). Setting lists
up (`EDIT_DETAILS`) and the door-station switches (`events.manage`) stay
web-only.

## Machine API clients

A machine API client is not a member and holds no role or event grant. The
core mutations (`lib/core/actor.ts`) authorise an API-client actor by its
credential's organisation plus one explicit scope, never through the
catalogue above ([API](API.md#writes),
[Decisions](DECISIONS.md), 2026-12-25):

| Core mutation | User actor (unchanged) | API-client actor |
| --- | --- | --- |
| Organiser-side registration (`addManualRsvpForActor`) | `events.manage` (owners, admins, custom roles) or `MANAGE_REGISTRATIONS` on the event | `registrations:write` |
| Cancel on the guest's behalf, approve, reject, promote | `events.manage` or `MANAGE_REGISTRATIONS` on the event or series | `registrations:manage` |
| Check in by registration id, undo | `events.manage` or `CHECK_IN` on the event | `checkins:write` |
| Create an event | `events.create` (plus `events.publish` for any status but draft) | `events:write`, drafts only |
| Edit an event | `events.manage` (plus `events.publish` to change its status) | `events:write`, drafts only |
| Publish an event | `events.publish` | `events:publish` |
| Save an email template draft (`saveEmailTemplateDraftForActor`, MCP `save_email_template_draft`) | `emailTemplates.manage` | `email_templates:write`; the draft is used only after a member with `emailTemplates.manage` saves it in the editor |

Only the organisation owner grants these scopes (`api.manage`, Settings →
API access), each one separately; the write routes
([API](API.md#writes)) and the MCP tools that change data
([MCP](MCP.md#tools-part-b-changes-data)) check the scope before calling the
core, which checks it again. Reviewing, saving and discarding an assistant's
email template draft in the editor need `emailTemplates.manage`, like every
email template action.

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
- Custom check-in lists are checked into on the web desk, at the PIN door
  station and in the mobile API (contract 1.9.0), but setting them up is
  web-only, and offline check-in and series occurrences do not reach them.
  The PIN door station reaches only the lists an organisation admin allows
  ([Session check-in](SESSION_CHECK_IN.md#door-station)), so a
  co-organiser's `EDIT_DETAILS` grant can set up lists but never open them
  to anyone holding the station PIN.

⁹ `MANAGE_SPEAKERS` has no column above: a co-organiser whose only grant
is `MANAGE_SPEAKERS` opens the dashboard, sees the Event page tab with
**Speakers** and "no permission" notes on the other sub-tabs, and nothing
else. The speaker's own portal (`/speaker/:token`, or Account → Speaking
for a verified matching address while the link is on) needs no grant: the
emailed link is the credential. A custom role reaches Event page · Speakers
through `events.manage`; `guests.manage` does not. Deleting a speaker in
Page & programme (`EDIT_DETAILS`) is refused while they hold a speaker
ticket.
