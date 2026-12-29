# Personal data registry

[Documentation index](README.md) · [Security](SECURITY.md) · [Roadmap 2027](ROADMAP_2027.md)

Design contract for how Yuyu knows where personal data lives and what happens
to it. Roadmap item 2.1; account deletion (2.2, [Account deletion](ACCOUNT_DELETION.md))
and retention policies (2.3) build on it.

## What it is

`lib/personalData/registry.ts` lists **every Prisma model**, in schema order,
as personal or not personal. A not-personal entry gives the reason. A personal
entry answers four questions, each with a rule and, where application code
has to act, a handler:

| Question | Rule (`lib/personalData/types.ts`) | Handler |
| --- | --- | --- |
| What goes in the personal export? | `exportForUser`: owns a section (`section` + `load`), is part of one (`includedIn`), or is `excluded` with the reason | `load(client, { userId, user })` |
| What does account deletion do? | `deleteForUser`: `cascade` from a parent, `set-null` (row stays, link cleared), `delete` (handler), `anonymise` (through the anonymise rules), `none` (with what does remove it), or `account` (the `User` row itself) | `run(client, { userId, email })` for `delete` |
| What does anonymising a registration or booking do? | `anonymise`: a handler for the `registration` or `booking` target, `keep` (with the reason), or `not-applicable` | `run(client, ids, now)` |
| What does retention remove? | `retention`: `remove` (scoped handlers), `anonymised` (through its registration's or booking's anonymise rule when a retention policy runs), `expires` (an existing clean-up job deletes it), or `keep` (with the reason) | `eventGroup: { counter, count, run }`; `policy: [{ target, stage, run }]` for [retention policies](RETENTION.md) |

Handlers take the database client as an argument and never import it, so the
registry can be read and checked without a database, and every handler runs in
the caller's transaction. Handlers never audit, never open a transaction and
never decide whose data may be touched: callers own access checks, locks and
audit.

The runners in `lib/personalData/run.ts` walk the personal entries in registry
order, so a model added to the registry is covered without changing callers:

- `loadPersonalExport(client, userId)`: the profile first, then every
  section's loader in parallel. Used by `lib/accountDataExport.ts`
  (`GET /api/exports/account`). The file format is unchanged (format
  version 1); shaping stays in `buildAccountDataExport`.
- `countRetention` / `runRetention(client, { kind: "eventGroup", groupId })`:
  the organiser's **Remove personal details** after an event group ends
  (`lib/core/groupPersonalData.ts`, [Event groups](EVENT_GROUPS.md#removing-personal-details)),
  which keeps the access rule, end check, locks and audit.
- `runPolicyRetention(client, { target, targetId, stage }, limit, now)`:
  one batch of an organisation [retention policy](RETENTION.md) step, through
  every model's `policy` handlers for that target (`event`, `eventGroup`,
  `occurrence`) and part (`answers`, `feedbackText`, `guests`). Used by the
  daily retention job (`lib/retention/job.ts`), which owns the notice, the
  locks and the audit.
- `anonymiseRegistrations(client, rsvpIds, now)` and
  `anonymiseBookings(client, bookingIds, now)`: keep each row for counts and
  drop the person. Account deletion (`lib/core/accountDeletion.ts`) and
  retention policies (the `guests` part) call them.
- `deleteForUser(client, { userId, email })`: the rows no foreign key reaches
  (keyed by email, or the user id inside a text column). Run it in the
  transaction that deletes the `User` row; the database then applies the
  cascades and set-nulls the registry records. Called by account deletion
  (`deleteAccountNow`).

## Disclosures

Some personal data can leave Yuyu through an integration an organisation set
up. A personal entry lists each such route in `disclosures`: the channel, the
scope that must be granted, the columns sent and a note on what is left out
(`Disclosure` in `lib/personalData/types.ts`). Today the only channel is the
machine API (`machine-api`, [API](API.md)): an organisation owner creates an
API client and grants it scopes; nothing is sent until they do.

`tests/unit/personal-data-registry.test.ts` checks that the listed columns
exist, that no secret column (token, hash, password, encrypted value) is
listed, and that the scopes named here are exactly `API_PERSONAL_DATA_SCOPES`
in `lib/api/v1/scopes.ts`, so a new scope that returns personal data cannot
ship without its registry entry and a row in this table.

| Scope | Models and columns | Left out |
| --- | --- | --- |
| `participants:read` | `RSVP.guestName`, `User.name` (confirmed registrations: id, display name, registration time) | email, user id, answers, tokens |
| `participants:attendance:read` | `RSVP.checkedInAt`, `RsvpDayCheckIn.checkedInAt` | who scanned |
| `registrations:read` | `RSVP.guestName`, `User.name`, flags from `RSVP.attendeeKey` (every status: id, display name, status, team id, crew, walk-in, child, parent's registration id) | the dedupe key's value, user id, tokens, guardian consent, pass and booking details |
| `participants:contact:read` | `RSVP.guestEmail`, `User.email`, `RSVP.guardianName`, `RSVP.guardianEmail` | anonymised placeholders (sent as null), guardian consent, booking contact phone |
| `participants:answers:read` | `RsvpAnswer` values by question key, with the question list | event-group question answers (on the booking) |
| `checkins:read` | `CheckInEvent.rsvpId` with action, day, source and times; removed registrations' ids | who scanned, tokens |
| `programme:read` | `EventSpeaker` public fields of published speakers | drafts, hidden speakers |
| `teams:read` | `Team.name` with status and size | members, leader, join and management links |

AI assistants connected through MCP ([MCP](MCP.md)) use the same scopes:
with a machine API credential, its client needs `mcp:use` and, for each tool,
the same scope as the REST read it wraps; connected by a member through
OAuth, the member grants those scopes on the consent screen and each counts
only while the member's role allows the same data in the dashboard. The tools
return the same DTOs either way, so the rows above cover MCP too; the
organisation's owner must also turn MCP on and allow the tool's group. What a
member connected is in their personal export (`connectedApps`) and in
Account → Connected apps.

Organisation webhooks ([Webhooks](WEBHOOKS.md)) send a registrant's display
name with ids and times, never contact details, answers or tokens. They are
not listed as a channel here yet; adding a `webhook` channel is a follow-up.

## Adding or changing a model

A pull request that adds a Prisma model adds its registry entry in the same
pull request; TypeScript refuses a registry without it, and
`tests/unit/personal-data-registry.test.ts` reads the Prisma DMMF and fails
when:

- a model is missing, or an entry names no model;
- a listed column does not exist;
- a model with a foreign key to `User`, `RSVP`, `PassBooking` or `Pass` is
  classified not personal;
- a not-personal model has a column that looks personal (an `email`, `phone`
  or user id) not listed in `reviewedFields`;
- a `cascade` or `set-null` claim does not match the real foreign key, or a
  cascade chain does not end at `User`;
- an export section has no loader or two, or an `includedIn` names no section;
- a `registration` handler is on a model not keyed by a registration, or a
  `booking` handler on a model not keyed by a booking, unless it says how it
  finds its rows instead (`matchedBy`, on a model with no such foreign key);
  a personal model that hangs off a registration or booking says
  `not-applicable`;
- the event-group removal gains or loses a model;
- a retention policy step gains or loses a model, a model marked `anonymised`
  has no registration or booking handler, or a model such a handler removes
  is marked `keep`.

The same test checks that this page names every personal model, so update the
table below too. If the new table holds personal data, describe what the
export, account deletion, anonymising and retention do with it in the pull
request as well.

## Anonymised values

Anonymising keeps the row, its status, check-ins and links (team, pass,
crew flag), so event counts, analytics and history stay correct.

- Names become **Deleted person** (`ANONYMISED_NAME`).
- Emails become `removed+<row id>@anonymised.invalid`. `.invalid` is reserved
  (RFC 2606) and never resolves, so the address can never receive mail, and
  the row id keeps it unique where an email column is unique per event or
  group. `isAnonymisedEmail()` (lib/personalData/placeholder.ts) recognises
  one, and Yuyu never mails it: broadcast recipient lists and counts skip it,
  and outbox delivery drops any queued message addressed to it before it uses
  the per-minute send allowance (counted as skipped on a broadcast).
- A registration's dedupe key built from an account or email (`user:…`,
  `guest:…`) becomes `removed:<id>`, so the person can register again. Pass
  (`pass:<passId>`) and child (`child:<parentRsvpId>:<n>`) keys hold only ids
  and stay, as their CHECK constraints require.
- A child a parent registered in the same form is anonymised with the parent,
  since the child's registration holds the parent's name and email. The
  consent time and wording version stay (required on child registrations).
- Feedback is detached from the registration and its certificate stops
  working (the token and the name-bearing template snapshot are cleared).
  Answers to email and phone questions are deleted, since they would still
  name the person; other answers, free text included, stay with the anonymous
  response. Removing free text is the organisation retention policy's
  **Feedback free text** period ([Retention policies](RETENTION.md)).
- A booking is marked `dataRemovedAt` (the first time is kept).
- Email in the outbox about the registrations is deleted, whether it is
  waiting to be sent, sent or failed, so nothing is sent afterwards and no
  copy waits for the outbox clean-up (`deleteOutboxMessagesForRegistrations`).
  No foreign key reaches a queued message, so the handler matches its
  payload (`matchedBy`): the registration id (a team decline notice carries
  it too), its ticket token (also in a parent's `children` list), its crew
  card id, an anonymised booking's booking email, and messages to the
  person's address that name the registration's event, team or submission.
  Only the guest-facing kinds about a registration are looked at
  (`OUTBOX_KINDS_ABOUT_REGISTRATIONS`), in the registrations' organisations
  or rows without one, so the delete uses the outbox's organisation index.
  It runs before the other registration handlers, while the registration
  still holds the address. A message a worker is sending at that moment is
  left to finish, as account deletion does, and goes with the outbox
  clean-up. Account mail to the address (password reset, verification),
  staff mail the same account got about the event (a test broadcast, a crew
  notice) and a booking's mail while the booking itself is not anonymised
  stay.

## Classification

### Personal models

| Model | Export | Account deletion | Anonymise | Retention |
| --- | --- | --- | --- | --- |
| `User` | `user` section (profile) | the account row | – | kept until deleted |
| `Account` | `signInProviders` (provider names) | cascade | – | account lifetime |
| `Session` | excluded (secret) | cascade | – | expires |
| `MobileSession` | excluded (credentials) | cascade | – | expires |
| `MobileRefreshTokenHistory` | excluded (digests) | cascade (via `MobileSession`) | – | expires |
| `McpOAuthAuthorizationCode` | excluded (short-lived secrets) | cascade; sign out everywhere deletes unexchanged codes | – | a day after expiry |
| `McpOAuthGrant` | `connectedApps` (assistant name, organisation, scopes, dates; never a digest) | cascade; revoked first by sign out everywhere, a password reset, leaving or removal | – | when it can no longer be refreshed, or 30 days after revocation |
| `McpOAuthRefreshTokenHistory` | excluded (digests) | cascade (via `McpOAuthGrant`) | – | with its grant |
| `VerificationToken` | excluded (secrets) | delete (`mfa:`, `email-verification:`, `email-change:`, `keep-account:`, `reset:`, `guest-data:` identifiers; the `mfa-replay` and `email-provider-token:` rows are keyed digests tied to no person, and `pass-manage:` rows are reissued event-group manage links keyed by booking id, which expire) | – | expires |
| `OrganisationInvite` | excluded | cascade (created); set null (used) | – | expires |
| `Membership` | `memberships` (with the active custom role name) | cascade | – | while a member |
| `PassBooking` | `passBookings` (made by the account, or made signed out with its verified email as contact; never another account's booking) | anonymise | contact, account link, consent | group removal: consent; policy: anonymised |
| `Pass` | in `passBookings` | anonymise | names, minor, age, guardian | group removal: minor, age, guardian; policy: with booking |
| `PassAnswer` | in `passBookings` | anonymise | deleted | group removal and policy answers: deleted |
| `EventBroadcast` | excluded | set null (sender) | – | event lifetime |
| `EventBroadcastDraft` | excluded | cascade | – | until sent |
| `EventInvite` | excluded | delete (by email) | – | policy guests: deleted |
| `EventCollaborator` | `collaborations` | cascade | – | while granted |
| `EventCollaboratorInvite` | excluded | delete (by email) | – | expires |
| `EventSpeaker` | excluded (not an account; includes the hidden draft a confirmed proposal creates, and the speaker portal's private address, link digest and invitation and opening times) | none (organiser manages; a draft created from a deleted account's proposal stays, its proposal link removed) | – | event lifetime |
| `EventSpeakerRevision` | excluded (speaker page content; the portal shows it) | set null (reviewer) | – | event lifetime |
| `EventSpeakerAnswer` | excluded (not an account; the portal shows it) | none (deleted with the speaker, question or event) | – | event lifetime |
| `AgendaItem` | in `registrations` (starred sessions) | anonymise (cascade with a cancelled registration) | deleted | policy: with registration |
| `EventCrewMember` | excluded (not yet) | anonymise | name, email, food, bio, photo, link | policy: with registration |
| `CrewShiftAssignment` | excluded (organiser rota) | anonymise (through the crew member) | kept: shift times and hours name no one once the crew member is anonymised | event lifetime; policy: with the crew member |
| `EventSponsorContact` | excluded (not an account) | none (organiser manages) | – | event lifetime |
| `SponsorLead` | in `registrations` (shared with sponsors) | anonymise (cascade with a cancelled registration) | deleted | policy: with registration |
| `EventSponsorRevision` | excluded (sponsor content) | set null (reviewer) | – | event lifetime |
| `EventSponsorDeliverableSubmission` | excluded (sponsor material) | set null (reviewer) | – | event lifetime |
| `SeriesInvite` | excluded | delete (by email) | – | series lifetime |
| `RSVP` | `registrations` | anonymise (upcoming cancelled first) | name, email, account, dedupe key | policy guests: anonymised |
| `RSVP` (sponsor staff pass) | as above: a guest registration without an account | as above | name, email and the `sponsor:<sponsorId>:<email>` key (becomes `removed:<id>`); `sponsorId` stays | policy guests: anonymised |
| `Team` | in `registrations` (name, role) | anonymise | kept | event lifetime |
| `TeamSeekerProfile` | excluded (not yet) | anonymise | deleted | policy: with registration |
| `TeamJoinRequest` | excluded (not yet) | anonymise | deleted | policy: with registration |
| `Submission` | in `registrations` (projects) | anonymise | kept (results) | event lifetime |
| `SubmissionLink` | excluded (digest) | anonymise | deleted | policy: with registration |
| `AttendanceCheck` | in `registrations` | anonymise | deleted | policy: with registration |
| `JudgeAssignment` | excluded | cascade | – | event lifetime |
| `JudgeScore` | excluded | cascade for now (kept as "Removed account" is an open follow-up; see [Decisions](DECISIONS.md)) | – | event lifetime |
| `JudgeReview` | excluded | cascade (see `JudgeScore`) | – | event lifetime |
| `RsvpDeletionUndo` | excluded | cascade | – | expires |
| `RsvpAnswer` | in `registrations` | anonymise | deleted | policy answers: deleted |
| `EventFeedbackResponse` | `feedback` | anonymise | detached, email and phone answers deleted, certificate stops | policy: with registration |
| `EventFeedbackAnswer` | in `feedback` | anonymise | email and phone answers deleted, others kept (anonymous) | policy feedback text: text, email, phone deleted; guests: email, phone deleted |
| `AuditEvent` | excluded (security) | set null ("Removed account") | – | instance audit retention when set |
| `CheckInEvent` | excluded (door log) | set null (actor) | kept | event lifetime |
| `RsvpDayCheckIn` | in `registrations` | set null (actor) | kept | event lifetime |
| `CheckInListRecord` | excluded | set null (actor) | kept | event lifetime |
| `CheckInListEvent` | excluded | set null (actor) | kept | event lifetime |
| `OutboxMessage` | excluded (private links) | delete (by `payload.to`, not while sending) | deleted, pending or not (matched by its payload, see below; not while sending) | expires; policy guests: deleted with the registration |
| `Asset` | excluded (files) | none (unused-upload sweep) | – | expires |
| `WebhookEndpoint` | excluded | set null (creator); an endpoint that was on is paused first | – | organisation lifetime |
| `WebhookDelivery` | excluded | none (30-day clean-up) | – | expires |
| `ApiIdempotencyKey` | excluded (an integration's request log: a registration id and status, never a name, email or token) | none (24-hour clean-up) | – | expires 24 hours after the request |
| `SavedView` | excluded | cascade | – | until deleted |
| `OrganisationEmailTemplate` | excluded | set null (editor) | – | organisation lifetime |
| `EmailPreference` | `emailPreferences` (verified address, by its email key; never the key) | none: an opt-out outlives the account | – | until resubscribed, or with its organisation or event |
| `EmailSuppression` | `emailSuppressions` (verified address, by its email key; never the key) | none: a suppression is about the mailbox and outlives the account | – | soft bounces expire after seven days; others until a super-admin removes them (complaints also go with their organisation) |
| `EmailSoftBounce` | excluded (seven-day counter) | none (keyed by email HMAC) | – | expires after seven days |
| `EmailSendRecord` | excluded (30-day delivery record for the bounce mailbox) | none (keyed by email HMAC) | – | expires 30 days after sending |
| `EventBadgeDesign` | excluded | set null (editor) | – | event lifetime |
| `OrganisationFollower` | `organisationFollows` (rows tied to the account or made with its verified address; never the token digest or email key) | delete (by account and address; account rows also cascade) | – | expires (unconfirmed after 7 days); confirmed until unfollowed, unsubscribed or the organisation is deleted |
| `IntegrationConnection` | excluded (organisation settings, secrets) | disconnected (deleted with its credentials, label and syncs) in every organisation the person still belongs to, see below; set null (who connected it) otherwise | – | organisation lifetime |
| `IntegrationSync` | excluded | set null (creator) | – | event lifetime |
| `IntegrationSyncRow` | excluded (no values) | none (the registration is anonymised) | marked, so the next sync rewrites the outside row | policy: anonymised (rows marked; the next sync overwrites the outside copy) |
| `WalletPass` | excluded (delivery state) | anonymise | deleted (with group passes of the registrations) | expires 30 days after the event |
| `WalletPassToken` | excluded (digests) | cascade (via `WalletPass`) | – | expires with its pass |
| `WalletDeviceRegistration` | excluded (device ids) | cascade (via `WalletPass`) | – | expires with its pass |
| `SpeakerProposal` | `speakerProposals` (sent signed in, or signed out to the verified address, with when the decision was sent and when the speaker answered; never the link digests, an unsent decision or reviews) | delete (proposals sent signed in, or signed out to the verified address; the export's proof) | – | event lifetime |
| `ProposalSpeaker` | in `speakerProposals` | cascade (via `SpeakerProposal`) | – | event lifetime |
| `ProposalAnswer` | in `speakerProposals` | cascade (via `SpeakerProposal`) | – | event lifetime |
| `ProposalReview` | excluded (the organisation's review records) | cascade (reviewer) | – | event lifetime |
| `BadgePrint` | excluded | set null (printer) | – | event lifetime |
| `BadgePrintItem` | excluded (print record) | anonymise | kept | event lifetime |
| `PersonalCalendarFeed` | excluded (credential digest) | cascade | – | until turned off |
| `PushSubscription` | `pushDevices` (the account's devices: description, platform, dates and categories turned off; never the endpoint, token or digest) | cascade (account devices); ticket-page devices go with the anonymised registration | deleted (ticket-page devices) | expires: ticket-page devices 7 days after the event; any device after five failed notifications in a row or when its push service says it is gone; an app's phone when its app session signs out or can no longer be refreshed ([Push notifications](PUSH_NOTIFICATIONS.md)) |
| `PushMessage` | excluded (transient queue) | cascade (via `PushSubscription`) | – | expires: sent and failed rows after 7 days, undelivered ones at their expiry |

Integrations ([Integrations](INTEGRATIONS.md)) copy registrations to an
outside service the organisation chose. Yuyu's own rows hold no personal
values beyond who connected or set it up and the outside row ids. When a
registration is deleted the next sync deletes its outside row, and when one
is anonymised the next sync overwrites it; the outside copy is otherwise the
organisation's responsibility, and the settings screen says so. A
connection's account label (what the provider calls the account, often an
address; for Notion, the workspace name and the chosen page's title) is
deleted with the connection. A connection does not outlive its member's
access ([Permissions](PERMISSIONS.md#when-a-member-loses-access)): when the
member who connected it is removed, leaves, loses `integrations.manage` or
deletes their Yuyu account, it is disconnected, because the stored sign-in
acts as that member's outside account.

"Not yet" marks personal data the export leaves out today; adding it is a
follow-up that needs no registry change beyond moving the rule to
`includedIn`.

### Not personal

Organisation and event configuration and content (`Organisation`, `Event`,
`EventGroup`, `EventSeries`, `EventInstance`, the event website models, the
registration, feedback and group question definitions, `CheckInList`,
custom roles and co-organiser presets (`OrganisationRole`,
`CollaboratorPreset`: organiser-written labels and permission ids; who holds
a role is on `Membership`),
judging criteria and awards, `EventNowScreen`, `EventDoorRegistration`, the call for speakers'
settings, formats and questions: `SpeakerCall`, `SpeakerCallFormat`,
`SpeakerCallField`), machine identities (`ApiClient`,
`ApiClientScope`, `ApiCredential`, and `McpOAuthClient`, an AI assistant's
self-declared OAuth registration with no contact or logo stored), the AI
assistants switch (`OrganisationMcpSettings`; MCP call counts are in
`McpUsageDay`, a daily count table), email template drafts AI assistants
saved (`OrganisationEmailTemplateDraft`: organisation content and the saving
API client), link and id tables (`EventSessionSpeaker`,
`EventAwardWinner`, `EventCrewJoinLink`), operational state (`DeliveryTurn`,
`OperationalHeartbeat`, `InstanceSetting`, whose privacy contact is the
operator's published address and whose Google Wallet service account address
is a machine identity, `IntegrationQuotaWindow`, `RetentionState`, retention
policy progress in ids and times, `EmailProviderWebhook`, which provider
webhooks are on, `EmailFeedbackReceipt`, which message's bounce or
complaint was counted, and `EmailBounceMailboxState`, the bounce mailbox
poll's position), `RsvpStatusChange` (opaque ids only, see
[Architecture](ARCHITECTURE.md)) and the daily count tables. The registry
gives each one's reason.
