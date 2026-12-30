# Decisions

Dated records of deliberate choices, including ones that undo earlier changes,
so they are not reverted by accident. Newest first. Each entry says what was
decided, why, and what would have to change before revisiting it.

## 2026-12-30: "Join online event" is on the ticket only

Until August 2026 the public event page showed **Join online event** when an
online event's location was an http(s) URL; the redesign dropped it, and the
ticket page showed the link as plain text. The button is back, on the ticket
page only ([Features](FEATURES.md#joining-an-online-event)).

- **Why not the public page.** Organisers paste private meeting links into
  **Online meeting link** expecting only their guests to get them, and the
  rules written since (structured data, calendar feeds, the group page) all
  say the public page never shows it. The public page now says "The joining
  link is on your ticket" instead.
- **Confirmed guests only, until the event ends.** Waitlisted, pending and
  declined registrations used to see the stored location as text on their
  ticket; they now see "Online event", and waitlisted and pending guests are
  told the link comes with confirmation. A cancelled or ended event shows no
  button.
- **The public listings that still carried the stored location stop sending
  it**: the organisation page's event list (a client component, whose props
  are serialised into the page), `GET /api/search` and the anonymous mobile
  reads. They did not display it on the web, but its value was in what they
  sent. The mobile `EventSummary` keeps its shape and sends `location: ""` for
  online events in those reads. `/me/registrations` and a group pass page give
  it only for a confirmed registration; organiser answers keep the stored value.

Revisit if organisers ask for a public meeting link (that would be an explicit
per-event choice, such as "Show the joining link on the public page", not a
change to this default), or if event-group passes or the mobile ticket should
show the button too.

## 2026-12-28: A ticket's QR holds a check-in code, not the ticket link

An ordinary registration had one secret, `RSVP.checkInToken`: it was the
ticket link and also the value in the QR code, on printed badges and in
wallet passes. Event-group passes already keep these apart (`Pass.scanCode`
and `Pass.viewToken`). Decided:

- **Every registration has a check-in code, `RSVP.scanCode`**, and anything
  shown or printed for scanning holds it. It only lets authorised staff
  check its holder in; the ticket page and every ticket action still look up
  `checkInToken` alone. See [Ticket check-in codes](SECURITY.md#ticket-check-in-codes).
- **Check-in keeps accepting the ticket token**, with no end date, because
  tickets already printed, downloaded or saved to a wallet carry it and must
  work at the door. Staff surfaces answer such a scan with the check-in
  code, so the token is not copied on to a new badge.
- **The database generates the code** (`ticket_scan_code()` as the column
  default) rather than `crypto.randomBytes` in each code path. There are
  more than a dozen places that insert registrations, raw SQL among them,
  and the previous release inserts without the column during an upgrade or
  after a rollback; a default covers them all and cannot be forgotten. It
  uses `gen_random_uuid()` (the server's cryptographic source) through
  SHA-256, with no extension.
- **The code has the pass-code shape, with its own prefix (`yyp_t_`).** The
  released Android app matches a `yyp_`-shaped scan against
  `passScanCodeHash` offline. With that shape, and the hash repeated in that
  field, the released app checks in new and old QR codes offline without an
  update. A separate prefix (`yyt_`) would have been simpler to read but
  would have left released apps unable to match new tickets offline.
- **The mobile roster's raw `ticketToken` field now holds the check-in
  code.** The iOS model requires the field as a string and matches it raw;
  Android ignores it when the hash is present. Sending the check-in code
  keeps both decoding, and removes the ticket token from the roster
  (contract 1.12.0).
- **Wallet digests carry a QR generation marker** (`TICKET_QR_GENERATION`,
  a constant, never the value). Without it a Google pass saved again kept
  its old object and barcode, and live passes were never refreshed. The
  migration marks live passes of confirmed registrations due; the update
  worker delivers each once at its usual pace.
- **The contract number is 1.12.0.** 1.11.0 is reserved for pulled
  notifications, which the released Android app already calls by that
  number. `scanCode` is on `Registration`, the `POST /rsvp` result and
  `myRsvp`, so an app has it straight after registering.
- **Existing rows are filled by a table rewrite**, not an `UPDATE`: see the
  [release notes](PRODUCTION_RELEASE.md#20270212070000_ticket_scan_code).

**Not done.** Organisers with the registration-management or export
permission still see ticket links (**Copy ticket**, the "Ticket URL" CSV
column); that is a separate permission from `CHECK_IN`. There is no switch
to stop accepting ticket tokens at check-in for an event; add one only if an
organiser needs older QR codes refused. The apps draw `ticketToken` as the
QR until they are updated to draw `scanCode`. The ticket token is not
rotated, so QR codes saved or printed earlier remain ticket links.

## 2026-12-28: The outbox shares the send rate between owners, and between account mail and other mail

**Decision.** The send rate stays as decided (20 a minute by default, not
raised; entries of 2026-11-03 and 2026-12-22). This narrows two rules of the
2027-01-03 and 2026-12-23 entries about who gets it (`dueMessages` in
`lib/outbox.ts`):

- **Account access mail and other mail alternate while both are waiting.**
  Account mail (`ACCOUNT_OUTBOX_KINDS`) used to fill a batch before anything
  else was looked at. Now a batch takes one from each class in turn
  (`shareOutboxBatch`), so each gets half of the sends. Account mail starts
  the batch unless an account message was the last email sent
  (`accountMailGoesFirst`, two `DeliveryTurn` rows under the queue
  `email-class`), so the halves hold across passes however few emails one
  pass sends. The memory is stamped by PostgreSQL when a message of the
  class uses one of the pass's sends (handed over, bounced, failed with an
  attempt, or dropped; not when it is put back unsent). If only one class is
  waiting it uses the whole batch. With no backlog of account mail, a
  password reset or verification email queued behind a backlog of tickets
  still leaves with the first or second send of the next batch.
- **Cost: account mail drains at half the rate while other mail waits**,
  about 10 a minute at the default rate instead of 20. Account mail is still
  sent oldest first across its kinds, so during a burst of verification or
  invitation mail a password reset waits behind that burst about twice as
  long as before, and reset and verification links expire within the hour.
  Accepted so that neither class can take every send; weigh it when the
  order inside the account class is revisited.
- **Turns are per owner, not per organisation.** Organisations whose first
  owner (the earliest `OWNER` membership, by `createdAt` then `id`) is the
  same account share one turn. Inside that turn the owner's organisations
  take turns as organisations did before: each one's first message, then each
  one's second, the organisation served least recently first, and inside one
  organisation the tiers (transactional, guests' own sign-ups, bulk) are
  unchanged. Mail without an organisation is still one group; mail of
  organisations that no longer have an owner (deleted ones) is one more.
  Within a turn, the owner served least recently goes first: the latest
  `DeliveryTurn` time of any organisation whose first owner the account is
  (whether or not it has mail due now), read in the query, so no account id
  is stored in `DeliveryTurn`.
- **No schema change.** The owner is read from `Membership` once per
  organisation with due mail, through the existing indexes. An instance with
  one organisation per owner sends in the same order as before.

**Why.** The 2026-12-28 audit (workstream E): creating an organisation is
free, so a share per organisation could be multiplied, and a class with
absolute priority could keep every batch for itself. A share per owner costs
a verified account each, and an alternating class can take at most half.

**Not done.** No limit on how much unsent guest confirmation mail one owner's
organisations may hold: refusing or dropping a guest's confirmation changes
registration itself (guests get their ticket only by email), which needs an
owner decision. The per-event pace of 300 an hour (2027-01-03) still applies.
Webhook, integration and push delivery still take turns per organisation.
Account mail is still sent oldest first across its kinds (see the cost
above).

**Revisit when** an account that is the first owner of many unrelated
organisations (an agency) needs a share for each (then record a billing or
operator-approved "sending group" on the organisation instead of reading the
owner), a queue limit per owner is decided, or a burst of account mail
delays password resets (then take turns between kinds inside the account
class).

## 2026-12-28: Confirming a new account email needs the link and the account's session

- **Both proofs, checked in the core.** The emailed link proves the new
  mailbox; a signed-in session of the account that asked proves the account.
  `confirmEmailChange(token, actorUserId)` refuses unless the caller is the
  user the link was issued for, as sign-up verification already asks for the
  account's password. A mailbox owner pressing the button in a genuine email
  therefore cannot verify their address onto an account they cannot sign in
  to.
- **A session, not the password again.** Accounts that sign in with Google
  have no password, and the request already needed a sign-in within 10
  minutes; any valid session of the same account is enough at confirmation.
- **Refusals leave the link usable** for its hour and say nothing about the
  requesting account. A signed-out caller gets the same answer whether or not
  the link exists; the page never looks a link up on open.
- **Signed out, the page sends the visitor to sign in and back** with the
  link in `callbackUrl` (through `safeAuthRedirect`). The link is no longer a
  capability on its own, and `/login` is `no-store` like the page itself.
- **`SUPER_ADMIN_EMAIL` is never the target of an email change.** Requests for
  it answer like an address another account uses (nothing sent), and
  confirmation re-checks it. An operator who wants an existing account to be
  the super admin changes that account's address first and then sets the
  variable to it.

## 2026-12-26: An email template's required value must be shown, not only tested

The email template check (`checkEmailTemplate`, `lib/emailTemplates/sanitize.ts`)
used to count a kind's required value (`{{ticketUrl}}`, `{{manageUrl}}`,
`{{shifts}}`, the layout's `{{content}}` …) as present if it appeared
anywhere, including only as a condition test. A template could pass while
never inserting the ticket link, and delivery sent the email without it.
The agent guide documented this as "a mistake the check does not catch".
Decided:

- **A required value counts only where it is inserted and seen**: visible
  text or an `href` (not the `<title>`, a `<style>` block or another
  attribute), on a path that renders whenever the value is set: outside any
  condition, inside conditions on that same value (`{{#if x}}`, or the
  `{{else}}` of `{{#unless x}}`), or in both branches of a condition on
  another value (`shownWheneverSet`, `lib/emailTemplates/engine.ts`). Only
  testing it, only its own `{{else}}`, or only under another value's
  condition is an error naming the value and saying it must be shown, not
  only tested. Accepting both branches of another condition is deliberate:
  the value then renders on every path, which is the property that matters.
- **No migration and no rewrite of saved templates.** Delivery already
  re-checks each stored template before sending (`prepareTemplate`), so one
  saved under the old rule now fails that check and Yuyu's built-in email is
  sent, the existing fallback (which logs nothing, as before: templates and
  values can hold private links). Settings → Email templates marks such a
  saved template **Needs attention**, using the same `prepareTemplate`
  decision, and the editor shows the error when it is opened.
- **A rendered-output check as a second layer.** `composeTemplatedEmail` now
  also requires each required value, exactly as rendered, to appear in the
  rendered content (and the content in the rendered layout). This catches a
  required link that is not a valid `http(s)` address and so renders as
  nothing, which the template check cannot see.

Revisit only if a kind gains a required value that may legitimately be
absent from some emails; that value should then not be required.

## 2026-12-26: Migrations already on main are not new when main is merged into another branch

Merging `main` into the roadmap branch brought
`20270116000000_group_form_analytics`, which sorts before the roadmap's own
2027-02 migrations. It is already on `main`, so it must not be renamed
([Development](DEVELOPMENT.md)), and `main` fixes its order: a fresh database
and an upgraded production database both apply it before the roadmap's
migrations. `scripts/check-migration-order.mjs` therefore treats migrations
that also exist at `origin/main` as released history when the pull request's
base is another branch, and CI fetches `main` for that case. Migrations only
on the branch are still checked against its newest one. Revisit if a second
release branch appears beside `main`.

## 2026-12-25: Speaker portal: speakers are not accounts, tickets outside capacity, slides in parts, review by default

Roadmap item 4.5 (`feat/speaker-portal`; [Speaker portal](SPEAKER_PORTAL.md)).
It relies on one owner decision: **confirmed speakers get a ticket outside
capacity, like crew** (open question 5, recommended option accepted by the
owner, 2026-12-25). Choices made where the plan left room:

- **A new `MANAGE_SPEAKERS` grant, not `EDIT_DETAILS`.** The portal adds
  speakers' private addresses and answers to the organisers' private
  questions (travel, AV, dietary needs), which `EDIT_DETAILS` holders (page
  editors) should not see by default, and it issues tickets. It follows
  `MANAGE_SPONSORS`: one-off events only, web-only, covered by
  `events.manage`. Page & programme stays with `EDIT_DETAILS`.
- **The speaker is not an account.** The `/speaker/{token}` link (256 bits,
  digest only, like the sponsor portal) is the credential. Account →
  Speaking matches a **verified** address equal to the speaker's private
  address, and only while that link is on, so turning the link off removes
  every way in, and an address someone typed at sign-up reaches nothing. For
  the same reason the personal export and account deletion do not treat
  speaker rows as the account's (matching is not ownership); the organiser
  removes a speaker, and the portal shows the speaker their own data.
- **Links work for 30 days after the event** (sponsors: 90). Speakers often
  share slides afterwards; nothing else needs longer.
- **Profile changes wait for approval by default.** "The organiser chooses
  whether edits go live at once or wait for review": off (wait) is the safer
  default for public content. A newer change replaces a waiting one under
  the speaker row lock, as for sponsors. The slug never changes from the
  portal, so links to the speaker's page keep working.
- **Confirmation is per session.** `EventSessionSpeaker.confirmedAt`; a
  schedule save keeps it for speakers who stay on the session. Only a new
  confirmation sends a ticket, so a ticket an organiser removed is not
  re-sent by tapping Confirm again.
- **Tickets are their own registration kind.** `RSVP.speakerId` with the key
  `speaker:<speakerId>` (at most one per speaker, never colliding with the
  person's own registration), excluded through `takesCapacity` and
  `isIssuedTicket` exactly where crew and staff passes are. Reusing crew
  (`isCrew`) would have put speakers on the crew list and crew emails. The
  event setting **Give confirmed speakers a ticket** is on by default (the
  owner's decision); nothing happens until a speaker is invited, so an
  organisation that never uses the portal sees no change. Organisers can also
  **Send ticket** by hand and remove it; a speaker's address can't change
  while they hold one, and a speaker with a ticket can't be deleted in Page &
  programme.
- **Slides: 25 MB PDFs in 4 MB parts.** The plan's 25 MB is above the 6 MB
  Server Action limit and the 7 MB body the proxy buffers, which keep one
  request from making the server hold more. Raising those limits would apply
  to every route; skipping the proxy for an upload route would lose its
  limits and headers. Instead the browser sends parts as ordinary Server
  Actions; the server stores them privately, joins and re-checks them, and
  the orphan sweep removes parts of an unfinished upload. Slides are a
  session resource (`EventResource` with `speakerId`, `eventId` null so the
  event page's own list never shows them), private until an organiser shows
  them, and always served as sandboxed attachments.
- **Private questions reuse the registration question builder** and answer
  validation (as the call for speakers does), so organisers get the same
  question types and conditions without a second form engine.
- **The proposal's address becomes the speaker's private address** when a
  speaker confirms an accepted talk (`createDraftSpeaker`), so organisers can
  invite them without typing it. Nothing is sent until they do.
- **Both emails are organiser-pressed and `essential`.** The invitation and
  the share kit go to one named speaker because an organiser pressed a
  button (roadmap rule 6), like the sponsor portal's. The ticket is an
  `rsvp-confirmation` worded for speakers (template kind `speaker-ticket`).

## 2026-12-25: MCP server part B: write tools over the API writes, separate "changes data" groups, drafts that a person activates

Roadmap item 8.2, second pull request (`feat/mcp-write-tools`; [MCP](MCP.md#tools-part-b-changes-data)).
It relies on owner decisions: the machine API and MCP never return ticket,
check-in, certificate or other bearer links (confirmed by the owner,
2026-12-25); MCP is off by default per organisation and owner-controlled; and
every roadmap open question takes the recommended option (accepted by the
owner, 2026-12-25), none of which changes this item. Choices made where the
plan left room or the code forced one:

- **Each write tool is the API write, not a second implementation.** The
  tools call the `lib/api/v1/writes.ts` functions the `/api/v1` routes call,
  with the credential's client, so validation, tenancy (another
  organisation's ids answer the generic `RESOURCE_NOT_FOUND`), the core's
  rules (capacity, waitlist, approval, duplicates, `PASS_REQUIRED` on grouped
  events, drafts only, the one publish transaction), audit with
  `actorApiClientId`, webhooks, `notify` and its cap, and the ids-only
  answers cannot drift between the two surfaces. Refusals pass on the API's
  error body, including the core's UI-safe message and `fieldErrors`, which
  an assistant needs to correct a request; exception text never reaches it.
- **New "changes data" tool groups instead of adding writes to the read
  groups.** `event_changes`, `registration_changes`, `check_in_changes` and
  `email_template_changes`. Reading and checking email templates sit in their
  own read group, `email_templates`, so an owner can allow checks without
  allowing drafts. An organisation that allowed `registrations` under part
  A must not start allowing registrations to be changed when this release
  ships; a new group needs the owner's tick and a fresh sign-in. The write
  scopes alone would not be enough: the group is the organisation's switch,
  the scope the client's.
- **Writes only for an API client credential.** The context carries the API
  client id; without one (part C's OAuth members, which never get write
  scopes) the write tools are not listed. Validation and reads of email
  templates do not need a client.
- **The idempotency key is a required tool argument and shares the API's
  store.** MCP has no request headers a host reliably lets a model set, so
  `idempotencyKey` is an argument, with the API's format. The request is
  fingerprinted as the API's method, path and body, so an MCP call and the
  same `/api/v1` write with one key are one request rather than a
  `IDEMPOTENCY_KEY_REUSED` surprise. The match is on validated values: MCP
  hashes the schema-parsed (trimmed) arguments, the REST route its raw body,
  so a padded value retried on the other surface is refused as a reused key
  (fails safe, nothing runs twice). `lib/api/v1/idempotency.ts` gained
  `performIdempotentWrite`, which returns the outcome; the HTTP wrapper is
  unchanged in behaviour. Replays are marked in the result's `_meta`.
- **Limits like API writes, on top of the request's read count.** Each write
  call counts against `apiWrite` before its key is claimed and against
  `apiMutation` in the core, as an API write does. The MCP request has
  already counted once against `apiRead` (part A's rule for every request);
  a write therefore uses one read and one write of the client's budget,
  which keeps the handler's single early check and costs at most one read.
- **Annotations.** `destructiveHint` is false only for the two tools that
  add something new (`create_registration`, `create_draft_event`); every
  tool that alters a status, a check-in, an event or a draft is destructive.
  `idempotentHint` is true for every write (the key makes a repeat a no-op);
  `openWorldHint` is true only where `notify` can email a guest.
- **Email template drafts are a new table, and only a person activates
  them.** The roadmap said `save_email_template_draft` "saves, never
  activates", but the existing model had no draft state: a saved row is in
  use at once. `OrganisationEmailTemplateDraft` (one per organisation and
  kind) holds drafts and delivery never reads it. Activation is the editor's
  normal save after **Review draft** loads the draft, so a person always sees
  the preview and checks before an assistant's design reaches anyone; the
  save removes the draft only if it is still the version reviewed. There is
  no one-click "activate" button on purpose.
- **Email template scopes and the catalogue permission.** New scopes
  `email_templates:read` (list, get, validate) and `email_templates:write`
  (save a draft; listed with the write scopes), granted only by the owner.
  The core (`saveEmailTemplateDraftForActor`) checks the scope for a client
  and the catalogue permission `emailTemplates.manage` for a person, and the
  editor's review, save and discard need that permission. No new catalogue
  entry or event grant. The scopes have no `/api/v1` route yet.
- **Validation is rate limited like the editor preview.** It sanitises up to
  100 KB, so it also counts against `emailTemplatePreview` (120 a minute) per
  client. A missing subject is checked as the kind's own subject, the
  editor's starting point; a subject for the layout or a colour for a
  content email is refused rather than silently dropped.
- **The reserved migration prefix was not used.** The orchestrator reserved
  `20270206040000`, but `feat/roadmap-2027` already holds migrations up to
  `20270209100000`, and `scripts/check-migration-order.mjs` refuses a
  migration that sorts before the newest one. The migration is
  `20270210040000_email_template_drafts`.

New personal data: none. `OrganisationEmailTemplateDraft` is organisation
content (registered as not personal); registrations an assistant makes are
ordinary `RSVP` rows. No email kind, catalogue permission or enum value is
added. Revisit if hosts gain a standard way to send an idempotency key
outside the arguments, or if part C ever lets a member's OAuth grant hold a
write scope (it must then require the matching catalogue permission:
`guests.manage` or `events.manage` for registrations and check-ins,
`events.create` and `events.publish` for events, `emailTemplates.manage` for
drafts).

## 2026-12-25: MCP OAuth (part C): Yuyu is its own authorization server, consent for one organisation, the member's current permissions intersected with granted scopes

Roadmap item 8.2, part C (`feat/mcp-oauth`; [MCP](MCP.md#oauth-for-hosted-assistants-part-c)).
It relies on the owner decisions already recorded for part A: no bearer links
from the API or MCP (confirmed by the owner, 2026-12-25), and MCP off by
default per organisation and owner-controlled (recommended option accepted by
the owner, 2026-12-25); and on the rule that every roadmap open question takes
the recommended option. Choices made where the plan left room:

- **Yuyu is both the resource and the authorization server**, at the
  instance origin from `NEXT_PUBLIC_BASE_URL` (never a request header;
  production without it answers 503 rather than guess). One origin keeps the
  issuer, the resource indicator and the redirect back simple and lets the
  consent screen use the existing session, MFA and permission checks.
- **Authorization code with PKCE S256 only.** No implicit, password or client
  credentials grant, and no `plain` challenge. The code is claimed before the
  verifier is checked, so a wrong verifier burns it; a reused code revokes
  the grant it produced. Codes live five minutes.
- **Open dynamic registration with strict redirect URIs.** Registration
  grants nothing by itself, as the MCP specification expects. Redirect URIs
  must be https, loopback http, or a private-use app scheme; they match
  exactly except a loopback port (RFC 8252). Private-use schemes are an
  allow-list since 2026-12-29: the reverse-domain form RFC 8252 asks for,
  minus operating system and browser handler prefixes, plus the exact
  callback of named MCP clients that use a single-word scheme: only
  Cursor's `cursor://anysphere.cursor-mcp/oauth/callback` (authority pinned,
  path at or below `/oauth/callback`), as Cursor's forum and providers' MCP
  client lists show it. `vscode` and `vscode-insiders` are not accepted:
  VS Code's MCP client uses `vscode.dev` https callbacks and a loopback
  port, and the schemes alone would reach any extension's URI handler. A
  blocklist missed schemes nobody thought of. Grants of a client none of
  whose URIs the rule allows stop refreshing. The rule is re-checked at authorization, so older registrations with a
  refused URI stop rather than redirect. PKCE protects the code, and the
  consent screen shows the destination. An unknown client or unregistered
  redirect URI is shown on Yuyu's page and never redirected to. Other
  request errors are sent back only to a signed-in member who has a working
  grant of their own for that client; otherwise the page shows the error
  with a link. (Until 2026-12-29 any earlier consent to the client counted,
  which anyone could arrange with their own account.) Open registration
  would otherwise make `/oauth/authorize` an open redirector for anyone
  (RFC 9700 section 4.11.2). Registration is capped to what real clients
  send (10 different redirect URIs, 512 characters each, 1,024 together)
  and pauses
  while 2,000 registrations are unused, which turns a flood of
  registrations into a short registration outage with an operator alert
  instead of an ever-growing table; unused registrations go after three
  hours. Logos, contacts and policy links are
  ignored so the consent page never loads another site's image; the name is
  shown as the assistant's own claim.
- **Confidential clients are supported** (`client_secret_post`,
  `client_secret_basic`, the RFC default when none is named) next to public
  ones (`none`), because hosted connectors register either way. Secrets are
  256-bit and stored as digests.
- **Consent picks exactly one organisation** where the person is a member and
  MCP is on, and only scopes the client asked for and the member's role
  allows now. It needs a fresh second factor when the account has one
  (counted with the account's other attempts, new surface
  `connect_assistant`), else a sign-in within 10 minutes, like other
  sensitive account changes.
- **The consent action answers with a URL; the browser navigates.** A form
  redirect to the assistant would be blocked by the page CSP's
  `form-action 'self'`, which stays as it is, and a native app's scheme is
  not a page Next can navigate to.
- **The grant acts as the member, re-checked on every request.** Effective
  scopes are the granted scopes intersected with what the member's current
  organisation permissions allow (built-in or custom role), mirroring the
  dashboard: every member sees events, series and the programme; guest data
  needs `events.manage` or `guests.manage`; feedback totals `events.manage`.
  Per-event co-organiser grants do not count, because the tools read the
  whole organisation. Write scopes and any later scope are never granted
  through OAuth until the scope table lists them (part B decides that).
- **Rotating refresh tokens with reuse detection and a 30-second grace**,
  as the mobile sessions do: a replay of the token the latest rotation
  replaced, within 30 seconds, is refused without revoking (a lost response,
  or two processes of one assistant refreshing together); any other replay
  revokes the grant. Access tokens live one hour, refresh tokens 30 days from
  last use, and a grant ends 180 days after consent.
- **Grants end with the access behind them.** Bound to the account's
  `sessionVersion`, and revoked by sign out everywhere, a password change or
  reset, turning two-step verification on or off, an email change and
  account deletion (`revokeMcpGrantsForUser`), so the connection lists never
  show a grant that can no longer work; removing
  a member or a member leaving revokes their grants there in the same
  transaction, so rejoining does not restore them. A new consent for the
  same assistant, member and organisation replaces the earlier grant.
- **Owners see and disconnect members' connections** on the AI assistants
  page (`mcp.manage`). The audit action is `MCP_CONNECTOR_REVOKED_BY_OWNER`,
  separate from the member's own `MCP_CONNECTOR_REVOKED`, so an owner's Recent
  security activity does not list other people's assistants.
- **One rate-limit bucket per member** for OAuth requests (`apiRead`, 600 a
  minute), so connecting the same assistant twice does not double it;
  registration (20 an hour) and token requests (60 a minute) are limited per
  client address.
- **Unused registrations are deleted**: never used within a day, or unused
  for 90 days, and holding no grant or code. Ended grants go when they can no
  longer be refreshed, revoked ones after 30 days.
- **The reserved migration prefix was not used.** The orchestrator reserved
  `20270206060000`, but `feat/roadmap-2027` already holds migrations up to
  `20270209100000`, and `scripts/check-migration-order.mjs` refuses a new
  migration that sorts before the newest one. The migration is
  `20270209110000_mcp_oauth` instead.

Revisit if an organisation needs assistants for co-organisers who are not
members (per-event scopes), if write tools ship (their scopes need rows in the
scope table and a user actor), or if the instance moves sign-in to an external
identity provider.

## 2026-12-25: Check-in lists in the mobile API: check in only, the server picks the room's session, one new error code

Roadmap item 4.2, its last pull request ([Session check-in](SESSION_CHECK_IN.md#mobile-api), [Mobile API](MOBILE_API.md#check-in-lists-and-rooms-contract-190), contract 1.9.0). Decisions this work relies on:

- **The app checks guests in and out; it does not set lists up.** The roadmap asks for "mobile API endpoints for list check-in". Creating, renaming, archiving and reordering lists, the session switch and the door-station switches stay on the web (`EDIT_DETAILS` and `events.manage`), so the contract stays phone-first like the rest of the mobile API and no organiser-only list setting (position, archived flag, station switch) appears in a DTO.
- **Same cores as the web desk, unchanged rules.** The routes call `checkInToListForUser`, `undoListCheckInForUser`, `lookupListAttendeesForUser`, `listRosterPageForUser` and `checkInToRoomForUser`, plus one new read core, `loadCheckInDeskListsForUser`, all behind the event's `CHECK_IN` access (roadmap rule 3; no new permission, rule 9). The only core change is a `source` option on room check-in, so app scans record `mobile-scan`/`mobile-manual` like entry and lists already do; no migration and no new source value.
- **Room mode stays decided on the server, on every scan** (the 2026-12-25 session check-in decision). The app sends only the room; `GET …/check-in/lists` shows each room's current and next session as of `generatedAt` for display, and the check-in itself re-picks the session from the server clock.
- **`NO_SESSION` is a new mobile error code** (409) rather than a `CONFLICT` with a message, so an app can show "nothing is open" and the next session without parsing text. The core already returned this code; the mobile layer now passes it through like `NOT_REGISTERED`. Older apps never call the room route, so they never see it.
- **Archived lists are left out of the app's list**, as on the web desk; their check-ins stay in exports and reports. Session lists of hidden or draft sessions are left out the same way as the desk's session picker.
- **Online only.** Offline list check-in is not in this version (the roadmap's "Not in v1"), and is listed in [Future phases](FUTURE_PHASES.md).
- **Adoption** gets a **Check-in lists in the Yuyu app** row (roadmap rule 10): events with a `CHECKED_IN` entry in the immutable list history (`CheckInListEvent`) whose source is `mobile-scan` or `mobile-manual`, counted from existing rows. The history is used rather than the current list records, which an undo deletes and a later web check-in replaces with source `online`.
- Owner decisions this work relies on: none of the numbered open questions applies; the choices above follow the roadmap's wording and rule 1 (recommended option accepted by the owner for all open questions, 2026-12-25).

## 2026-12-25: Sponsor report: counts only, the organiser shares it, the redirect answers only for links the page shows

Roadmap item 6.2, part 4 (`feat/sponsor-report`; [Sponsor portal](SPONSOR_PORTAL.md#report)).
The roadmap asks for "a sponsor report with section views, website clicks
(through a counted `/out/sponsor/:id` redirect), booth scans and leads". It
relies on the owner's earlier answer to open question 6 (sponsor leads are
attendee-initiated only; recommended option accepted by the owner,
2026-12-25): the report counts leads, never who shared. Choices made here:

- **Organisers always see the report; the sponsor sees it only once shared.**
  The report includes the event page's own traffic (Partners section views),
  which an organisation may not want to give every sponsor. A per-sponsor
  switch, **Show this report in the sponsor's portal** (off by default,
  `MANAGE_SPONSORS`, audited), keeps rule 1: a sponsor's portal looks as
  before until an organiser chooses. It is not limited to "after the event":
  the organiser decides when, and the portal says the figures are "so far"
  until the event ends.
- **"Section views" are views of the Partners section, per event.** The page
  has one Partners section listing every published sponsor, so counting it
  per sponsor would only repeat the same number. A view is a page load where
  at least 30% of the section (or half the screen, for a tall section) came
  into view, sent once per load by a client beacon through the existing
  `POST /api/visits` endpoint and page visit counters (Redis, flushed each
  minute), because a busy event page must not write a database row per view.
  Per-sponsor impressions (each card scrolled into view) were left out: more
  requests for little more information.
- **Every live sponsor link goes through the counted redirect.** The visitor
  still lands on the same website; the redirect adds counts, not tracking.
  This follows the precedent of page visits, which are counted for every
  live event unless the super-admin turns counting off, and the same
  switch, opt-outs (Do Not Track, Global Privacy Control), crawler filter and
  organiser rule apply. An organiser's preview links straight to the website.
  Links carry `rel="sponsored"`.
- **The redirect answers only when the event page would show the link.** A
  `302` needs a published sponsor with an `http(s)` website, a published
  event with its website released, the Partners section not turned off (no
  saved section row means shown, as on the page) and a viewer allowed to see
  the page (invite-only events need an invited, signed-in
  viewer). Anything else is the same empty `404`, so an id never reveals a
  hidden sponsor, a draft event or an unreleased page, and the target is
  always a website an organiser saved or approved (not an open redirect).
  `out` becomes a reserved organisation slug; an organisation that already
  holds it keeps its pages except `/out/sponsor/*`.
- **Clicks and booth scans are written straight to PostgreSQL**
  (`EventSponsorDailyStat`, one upsert per counted click or scan after the
  response), unlike section views: they are rare by comparison, and a row
  per sponsor and day keeps contention low. **The same browser counts once
  per sponsor in 30 minutes**: a rate-limit key over a hash of the client
  address, user agent and sponsor, which expires and is never stored with
  the count. Venue guests share a network address, so the address alone
  would undercount; the per-address ceiling (`sponsorCountIp`, 1,500 a
  minute) only bounds inflation. Organisers opening a booth page are counted
  like anyone else (once per 30 minutes).
- **Days are UTC days**, as page visits are; the report says so.
- **The migration name sorts after the latest migration**
  (`20270209100000_sponsor_report`) rather than the reserved
  `20270204080000` prefix, which would sort before migrations already on the
  integration branch (roadmap rule 4).

Revisit if sponsors need per-sponsor impressions, if an organisation needs
the report emailed (it would be an organiser-pressed send under rule 6), or
if counting moves to a consent-based model.

## 2026-12-25: Machine API writes: thin routes over the actor core, a required idempotency key, ids-only answers

Roadmap item 7.1, writes ([API](API.md#writes)). The routes the core actor
step prepared. Choices the plan left open or that the code forced:

- **Ticket links are never returned.** Owner decision (open question 8). No
  write answers a ticket, check-in, certificate or pass code; the check-in
  answer is built from four fields of the core's result, never the result
  itself, and a contract test refuses a token field in any write response.
- **Write answers carry ids, statuses and times, not names or emails.** The
  client sent the name and email, and a stored idempotent answer then holds
  no personal data beyond a registration id and status. Events answer the
  full `Event` the reads already return.
- **`notify` is off by default and capped at 200 emails in 24 hours per
  client.** Owner decision (API-triggered confirmation emails default off
  and are capped per client); 200 was chosen in the core actor step and is
  kept: well above a day's front-desk or membership-sync traffic for one
  event, far below anything that makes Yuyu a bulk mailer. It covers
  register, approve, decline and promote. Over the cap the change is
  refused (`429 CONFIRMATION_EMAIL_LIMIT`), never made silently without
  the email. The **API access** page shows it with the read and write
  limits (`MACHINE_API_LIMITS` in `lib/rateLimit.ts`).
- **The idempotency key is required on every write, per client, for 24
  hours.** Recommended option accepted by the owner (the plan:
  `ApiIdempotencyKey` for every write). A required key makes retries safe
  by default, which matters most for registrations and check-ins. The
  first request claims the key with an `INSERT ... ON CONFLICT DO NOTHING`
  on a unique `(apiClientId, keyHash)` index, so concurrent retries cannot
  both run; a retry while it runs gets `409 IDEMPOTENCY_KEY_IN_USE`, the same
  key for another request `422 IDEMPOTENCY_KEY_REUSED`. The request is
  fingerprinted by method, path and canonical JSON body. Successes and
  refusals are stored; `429` and server errors are not, so a client can
  retry with the same key once allowed. A claim unfinished after five
  minutes is treated as abandoned. The key and request are stored only as
  SHA-256 digests, rows expire after 24 hours and the hourly retention pass
  removes them. The scope and rate limit are checked before a replay, so
  revoking a scope also stops replays.
- **Events in an event group refuse every registration write with
  `PASS_REQUIRED`,** not only new registrations (which the core already
  refused): approve, decline, promote and cancel too, because a grouped
  event's registrations are passes, booked and changed through the group
  (`lib/core/groupPasses.ts`), and the plan says grouped events refuse
  registration writes. Check-in is allowed: it is not a registration write,
  and the desk checks pass holders in the same way.
- **The API edits a draft's fields, not the whole form.** The core edit
  replaces every field, so `PATCH` fills what it was not sent from the
  stored event and leaves the settings the API does not offer (cover image,
  venue coordinates, team and children settings, page logo and tagline)
  untouched. `description` is plain text, turned into escaped paragraphs and
  sanitised again by the core. A concurrent dashboard edit of the same
  draft may be overwritten field by field (last write wins), as two
  dashboard tabs would.
- **Core refusals keep their UI-safe message** with a machine code: the
  core's own codes where they exist (`PASS_REQUIRED`, `DRAFT_ONLY`,
  `HAS_CHILDREN`, `TEAM_MEMBER`, `CONFIRMATION_EMAIL_LIMIT`), a few the API
  adds (`ALREADY_REGISTERED`, `NEEDS_FORCE`, `CONFLICT` for any other state
  refusal), and always the generic `404` for anything not found, so another
  organisation's id looks missing. The error envelope gains an optional
  `fieldErrors`; the OpenAPI version moves to 1.3.0.
- **A race answers `503 BUSY` and does not use up the key.** A refusal
  that means "nothing was saved, try again" (the capacity lock was busy,
  the event's check-in settings changed mid-check-in, another change to the
  registration landed first) is matched on the core's exported messages
  (`RETRYABLE_REFUSAL_MESSAGES` in `lib/transactionBusy.ts`), never on a
  word in the text. It answers `503 BUSY` with `Retry-After: 1`, which is
  not stored, so a client that correctly retries with the same key runs
  again instead of getting the failure back for 24 hours. Rate-limited
  write answers carry `Retry-After` too: the seconds until the client's
  daily email cap or per-minute core limit opens again.
- **A sponsor staff pass cannot be cancelled through the API.** It is
  removed from the sponsor's staff list, so the list and the registration
  stay together; the organiser's cancel refuses it as the guest's own
  cancel and the registration edit already did.
- **API check-ins are labelled.** The door-operations card counts source
  `api` as **Machine API**, and its operator list shows a **Machine API**
  row instead of folding API check-ins into "Removed account".

Recorded per the shared roadmap context: the other open questions take the
recommended option accepted by the owner; none of them changes this item.
New personal data: `ApiIdempotencyKey.responseBody` holds a registration id
and status for 24 hours (registry entry: not exported, not deleted with an
account, expires). No email kind, permission or enum value is added. Revisit
when the MCP server (8.2) wraps these writes, or if an integrator needs ticket
links (a separate `tickets:issue` scope, which the owner declined).

## 2026-12-25: MCP server part A: an API client surface, owner-switched, read tools only, one request per call

Roadmap item 8.2, first pull request (`feat/mcp-server`; [MCP](MCP.md)). It
relies on two owner decisions: the machine API and MCP never return ticket,
check-in, certificate or other bearer links (confirmed by the owner,
2026-12-25), and MCP is off by default per organisation and owner-controlled
(recommended option accepted by the owner, 2026-12-25). Choices made where the
plan left room:

- **MCP is a machine API client surface.** Part A authenticates with an
  existing API credential plus `mcp:use`; each tool needs the same scope as
  the REST read it wraps, and returns the same DTO from the same
  `lib/api/v1` function. A second set of rules for assistants would drift;
  reusing the API's keeps one place to audit what leaves Yuyu, and the
  personal data registry's disclosures cover MCP without a new channel.
  `mcp:use` grants nothing on `/api/v1`, and no REST scope grants MCP.
- **Three tool groups, owner-chosen, off by default.** `events` (no
  registrant data), `registrations` and `check_ins` (personal data). Tools are
  listed only when both the group and the scope allow them, so an assistant
  never sees a tool it cannot call. Settings are read on every request, so
  switching off is immediate. The permission is a new owner-only catalogue
  entry, `mcp.manage`, like `api.manage`: it lets software read guests' data.
- **A fresh sign-in to widen access, never to narrow it.** Turning MCP on or
  adding a group while it is on needs a sign-in within 10 minutes; switching
  off or removing a group never does, so an owner can always stop assistants
  at once. Saves lock the organisation row so the rule is judged against the
  settings actually replaced.
- **Stateless JSON responses, one message per request.** No sessions, no
  server-sent stream: `GET` and `DELETE` answer 405. JSON-RPC batches are
  refused (they left the protocol in 2025-06-18), so each request is one
  counted call and the rate limit cannot be multiplied by batching. Requests
  count against the client's existing `apiRead` bucket, shared with `/api/v1`.
- **The reserved migration prefix was not used.** The orchestrator reserved
  `20270206020000`, but `feat/roadmap-2027` already held migrations up to
  `20270208180000` when this merged, and `scripts/check-migration-order.mjs`
  (run in CI against the base branch) refuses a new migration that sorts
  before the newest one. The migration is `20270208190000_mcp_server` instead.
- **Two tools beyond the plan's list.** `list_series` (to find a series id for
  `list_series_dates`) and `list_registration_fields` (to read answers by
  question key) wrap existing API reads under existing scopes; without them
  the planned tools are hard to use. `get_programme` returns the first page
  of sessions and speakers, or one `part` page by page, so both cursors stay
  the API's.
- **`get_registration_counts` needs `registrations:read`**, not
  `events:read`: counts by status and checked in are about registrants, even
  when aggregated. Capacity is reported as the organiser's number, never as
  "places left", which depends on teams, crew and passes and stays the
  dashboard's. It has no REST route yet.
- **Origin check.** A browser `Origin` other than the instance's own is
  refused, as the Streamable HTTP transport requires against DNS rebinding.
  Assistants and their desktop or command-line hosts send none.
- **Errors never carry exception text.** The SDK copies a thrown error's
  message into the tool result, so every tool catches and answers the API's
  code with a fixed message.
- **Usage as daily counts per tool**, kept 90 days, so the settings page can
  show recent use without recording what assistants asked or read.

Revisit when part C adds OAuth: grants will act as a member, so the tool list
will also intersect the member's current permissions.

## 2026-12-25: Google Sheets sync: drive.file only, an instance switch, a spreadsheet per sync, rows found by a hidden key

Roadmap item 7.2, second PR ([Integrations](INTEGRATIONS.md#google-sheets)).
The plan ("OAuth with the `drive.file` scope only, using the instance Google
client with the Sheets API enabled") is a recommended option accepted by the
owner on 2026-12-25; Disconnect revoking the token is part of the same
accepted plan, and the no-bearer-links rule is the owner's decision on open
question 8. Choices made here:

- **`drive.file` and nothing else.** No `openid`, `email` or Sheets-wide
  scope, and no `include_granted_scopes`, so a Google sign-in grant through
  the same client is never merged in. Yuyu can only open spreadsheets it
  created. The account label comes from Drive's `about` resource, which
  `drive.file` allows; without the Drive API enabled the label is "Google
  account". A grant without the Drive permission (Google's granular consent
  lets people untick it) or without a refresh token is refused.
- **Off until a super admin turns it on** (`InstanceSetting.googleSheetsSyncEnabled`,
  default false), even when Google sign-in is configured: the operator also
  has to enable the Sheets API and register the redirect URI, and an instance
  that never does sees no change (rule 1). It also needs a canonical public
  address (`NEXT_PUBLIC_BASE_URL`, else `AUTH_URL`), so the redirect URI is
  never built from a request header.
- **One new spreadsheet per sync, no picker.** The framework's sync has no
  "choose a file" step, and the Google Picker needs a browser API key; with
  `drive.file`, a Yuyu-created spreadsheet is the safe default. Resync after
  the spreadsheet (or its tab) was deleted or unshared starts a new one.
- **Rows are found by a hidden key column, not by row number.** Column A holds
  the row map's own id (`IntegrationSyncRow.id`, random, never a registration
  or user id). Each write reads that column and updates rows where they are
  now, so sorting, filtering or inserting rows by hand between passes does
  not make Yuyu write over the wrong guest; deletes remove every row holding
  the key. The read and the write are separate requests, so a row moved by
  hand in the moment between them can still be hit; Resync repairs the tab.
  Developer metadata was rejected because of its per-spreadsheet size limit.
  Because the key is known before the write, the adapter sets
  `externalIdIsRowKey`: a deleted registration's row is removed even when
  the pass that wrote it failed part-way and stored no row id.
- **An early 401 is renewed, not a reconnect.** Google can reject an access
  token before the expiry it stated while the refresh token still works, so
  a Sheets 401 is `token_rejected`: the worker marks the token expired and
  renews it on the next pass, and asks to connect again only when renewing
  fails (`invalid_grant`) or the renewed token is refused too.
- **Publishing the consent screen is an operator step.** While a Google
  client's consent screen is in **Testing**, Google expires refresh tokens
  after 7 days; the super-admin help, the integrations guide and the release
  notes tell operators to publish it.
- **Literal values through `batchUpdate`** (`stringValue` cells), never
  formulas, so a guest's answer starting with `=` stays text. Resync clears
  the whole Registrations tab; other tabs are never touched.
- **OAuth state in a sealed cookie, not a table.** The start route seals the
  256-bit state, the PKCE verifier, the member, the organisation and the
  connection being replaced (AES-256-GCM, own HKDF label) into an HttpOnly
  cookie scoped to the Google Sheets routes for ten minutes; the callback
  needs the same browser, member and state, clears the cookie whatever
  happens, and re-checks `integrations.manage`. The recent sign-in is checked
  when connecting starts (the state cannot be older than ten minutes), not
  again after Google's consent screen, so a slow consent does not loop back
  to sign-in.
- **No revocation after a failed save, and Disconnect revokes the grant.**
  Google revokes per account and client, so revoking a fresh token that could
  not be saved (connection limit, a removed connection) would also cut off
  another connection of the same Google account. Disconnect still revokes,
  as planned; the help article says that this also ends other connections of
  that Google account on the server.
- **Quotas below Google's limits:** 40 requests a minute per connection and
  200 per instance, at most one read and one write per quota unit, 50 rows per
  write (Google allows 60 per account and 300 per project, each for reads and
  writes).

**Revisit if** organisers need to sync into an existing spreadsheet (that
needs the Picker and an API key), Google changes what `drive.file` allows, or
spreadsheets grow past what reading the key column on every write handles
comfortably (tens of thousands of rows).

## 2026-12-25: Sponsor leads: attendee-initiated only, a reprintable booth code, account tickets share only signed in, fields not values

Roadmap item 6.2, part 3 (`feat/sponsor-leads`; [Sponsor portal](SPONSOR_PORTAL.md#leads)).
Open question 6 was answered by the owner with the recommended option
("recommended option accepted by the owner", 2026-12-25): leads are
**attendee-initiated only**; the separate opt-in badge QR that sponsor staff
scan is not built. The ticket QR is never used for leads, as the roadmap
says, because it is the guest's bearer ticket. Choices made here:

- **Off by default, per sponsor.** An organiser with `MANAGE_SPONSORS` turns
  lead capture on for each sponsor; nothing changes for anyone until then
  (roadmap rule 1). No new grant: deciding which sponsors may receive guests'
  details is the same trust as managing the sponsor.
- **The booth code is stored as it is, not as a digest.** Roadmap rule 7
  asks for digests "where the link only needs checking"; a booth code must be
  shown again so organisers and the sponsor can reprint the sign, like the
  ticket QR. It is 128 random bits, never logged, audited, put in a webhook
  or shown in an error, and **Replace booth code** retires a leaked one. It
  grants only the ability for an already registered guest to offer their own
  details to that sponsor, so a copy in a database dump reaches nobody's data.
- **The booth page lives under `/sponsor/booth/`**, inside the already
  reserved `sponsor` slug, so no organisation slug is newly shadowed.
- **Guests without an account share from their ticket page**, which lists
  the event's published sponsors that take details, or on the booth page
  through a ticket saved in the same browser when they registered. Asking a
  guest to type their email at the booth was rejected: it would either
  reveal who is registered or need an email round trip at the stand.
- **An account's ticket shares only with that account signed in**, as
  cancelling does: sharing hands the person's details to a third party, and
  ticket links get forwarded. Withdrawing needs only the ticket, because it
  can only take data back. A ticket-link holder sees the address masked.
- **Who can share**: a confirmed one-off registration, not a child's (minors'
  details are never offered to sponsors), not an event-group pass (one
  booking's contact email covers several people, so it may not be the
  holder's own) and not the sponsor's own staff pass. Staff of one sponsor may
  share with another.
- **A lead records which fields, not their values**, with the consent time
  and wording version. The sponsor sees the registration's current name and
  email for those fields, so withdrawing, cancelling or anonymising (account
  deletion, retention) ends what the sponsor sees without a second copy of
  anyone's details. What a sponsor already downloaded is its responsibility,
  and the wording, the privacy policy and the terms say so.
- **Organisers see counts only**, and the share and withdraw audit rows carry
  the sponsor and the fields but no actor or registration: the guest agreed
  to tell the sponsor, not the organisation's audit log.
- **Sharing closes 24 hours after the event ends**; withdrawing never closes.
  Turning lead capture off or replacing the code keeps existing leads, which
  stay visible to the sponsor only while its portal link works (90 days after
  the event). Deleting leads automatically when the portal closes is left for
  a later change; the leads hold no values, and the registration's own
  retention applies.
- **Leads are not a registry "disclosure".** Disclosures describe the machine
  API channel only; sharing with a sponsor is the person's own act per
  sponsor, recorded in the `SponsorLead` entry and `docs/PERSONAL_DATA.md`.
- **The privacy policy and terms were updated** (both dated 26 December 2026)
  to describe sharing with sponsors; operators who saved their own text must
  add it themselves.

Revisit if organisers need to see who shared (that would need wording that
names the organiser as a recipient too), or if the owner later wants the
badge QR option of question 6, which would need its own opt-in code separate
from the ticket.

## 2026-12-25: Session check-in uses one list per published session, room mode picks the session on the server, and the door station reaches only what an admin allows

Roadmap item 4.2 ([Session check-in](SESSION_CHECK_IN.md)), except the mobile API endpoints for list check-in (a separate pull request). Decisions this work relies on:

- **Built on custom check-in lists** (the roadmap's design): a session list is a `CheckInList` with `sessionId` set (nullable, unique, `ON DELETE CASCADE`, as the roadmap asks). Every list rule (scoping, `CHECK_IN`, the entry gate and Override, the unique record, the history) applies unchanged, and the desk, guest view and export work for sessions without new code paths.
- **Off by default; "Track attendance at sessions" needs `EDIT_DETAILS`**, the permission that already manages check-in lists (roadmap rule 1 and rule 9: no new grant). New session lists start with **Only after entry check-in** on (the roadmap's default); an organiser may turn it off per session on its desk.
- **One writer keeps session lists in step** (`syncSessionCheckInLists`, under the `Event` row lock). A list follows its session: created when published, renamed with it, archived (never deleted) when it is hidden, drafted or tracking is turned off, restored when published again. Organisers cannot rename, archive or reorder a session list by hand, so the list and the programme never disagree. Deleting a session deletes its list and check-ins (the roadmap's cascade); the help article suggests hiding a session to keep them.
- **Session titles may repeat**, so the active-name unique index now covers organisers' own lists only, and session lists have their own cap (500 per event) apart from the 30 for organisers' lists.
- **In Yuyu a track is the room** (the 2026-12-25 "Now and next" decision), so room mode works on a track. The roadmap's "room" for sessions is not `EventVenueRoom`, which sessions do not reference.
- **Room mode decides on the server, on every scan**: the window is 15 minutes before the live start to the live end (delays included, an overrun keeps a session open, as on the "Now and next" screen), and where windows overlap the session that starts latest wins, since someone walking in during a lead-in is there for the next session. The device only says which room it is in; its clock and its idea of the running session are never trusted.
- **The door station reaches only what an organisation admin allows** (roadmap: "limited to the lists the organiser allows"). The station switches need `events.manage`, like the station PIN and the station walk-in switches, because they widen what anyone holding the PIN can do; an `EDIT_DETAILS` co-organiser can set up lists but not open them to the station. Organisers' own lists are allowed one by one (`stationEnabled`); sessions are allowed together (`Event.stationSessionCheckIn`) and reached through room mode only, which is how a room's door volunteer works.
- **The station checks in scanned or typed codes only**, never an RSVP id, on a separate route (`/api/check-in/station/lists`) with the main station route's proof, auto-off, same-origin and per-device limits. Search at the station is for entry; adding people to a session by name from a public device would let anyone with the PIN mark attendance for people who are not there. Station list check-ins are recorded as `venue-station`, like entry.
- **Analytics compare attendance with stars as counts only**: per session, guests checked in, guests who starred it, and how many of those came (declined registrations left out, as in the schedule editor's counts). No names. Session lists are left out of the existing check-in list cards, door activity and live door counts, which describe organisers' own lists.
- **The migration is named `20270208180000_session_check_in`**, not the reserved `20270202180000_…`, so it sorts after the migrations already merged into the roadmap branch (roadmap rule 4 and the CI order check); the time part keeps the reserved suffix.
- **Not in this version** (roadmap): places per session, offline list check-in, and the mobile API endpoints (`feat/check-in-lists-mobile`).
- Owner decisions this work relies on: none of the numbered open questions applies directly; the defaults above follow the roadmap's own wording and rule 1 (recommended option accepted by the owner for all open questions).

## 2026-12-25: Bounce mailbox: VERP with a mac, a 30-day send record, reports matched to the recipient

Roadmap item 1.3, part 2 ([Bounce handling](EMAIL_BOUNCES.md#the-bounce-mailbox)).
Decisions it relies on:

- **All three bounce sources are built; which one production uses is the
  owner's configuration choice** (open question 9, owner decision
  2026-12-25). The bounce mailbox is off until a super-admin turns it on.
- The roadmap's design (VERP envelope sender, IMAP polling by the
  scheduler, DSN and ARF parsing, write-only encrypted credentials) is taken
  as written (recommended option accepted by the owner, 2026-12-25).

Choices made while building it, where the roadmap or the code left them open:

- **The roadmap says "match to the outbox row", but that row is often gone.**
  Messages with a private link (tickets, resets, invitations) are deleted the
  moment they are sent, and others after 30 days, while bounces arrive minutes
  to days later and complaints later still. So while the mailbox is on the
  worker writes a small `EmailSendRecord` per message the mail server accepted
  (the outbox id, the recipient's HMAC email key, the organisation and the
  broadcast; never the address), kept 30 days, and reports are matched to
  that. Keeping outbox rows longer would have kept private links in the
  database, which the outbox deliberately avoids.
- **The VERP tag carries a mac, not just the outbox id.** Outbox ids are
  cuids, which are guessable; without the mac anyone could mail the bounce
  address a fake report and suppress someone's address. The mac is an
  HMAC-SHA256 of the id under its own HKDF subkey of `MFA_ENCRYPTION_KEY`
  (`yuyu-bounce-verp-v1`), cut to 64 bits and written in lower-case base32
  (13 characters): reports arrive at most once a minute in batches of 50, so
  64 bits cannot be guessed, and lower case survives mail systems that fold
  local parts. With the 25-character cuid, the base address may have at most
  24 characters before the @ to stay within the 64-character local-part limit.
  The plus delimiter is fixed (`+`); a catch-all mailbox also works.
- **A bounce counts only when its failed recipient is the message's
  recipient.** Each failed recipient group of the DSN is about its
  Final-Recipient (its Original-Recipient only when the group has no
  Final-Recipient at all), and only groups whose address has the send
  record's email key count; the verdict is the hardest of those groups alone.
  In an alias or forwarding expansion the Final-Recipient is the mailbox that
  failed and the Original-Recipient the address Yuyu sent to, so that failure
  is about another mailbox and must not silence the address Yuyu sent to. A
  group without either address is ignored. Complaints are not
  checked this way: feedback loops usually redact the recipient, and the mac
  already ties the report to the message.
- **Only `Action: failed` with a mailbox code counts, by the SMTP rules**
  (`classifyEnhancedStatus`, the same hard and soft lists). `delayed` is a
  warning while the server keeps trying. Only `Feedback-Type: abuse` is a
  complaint. The diagnostic text is never read.
- **Each message's hard bounce and complaint count once**, through
  `hardBouncedAt` and `complainedAt` on the send record, claimed with a
  conditional update in the transaction that records them. Soft bounces
  share EmailSoftBounce's one-per-message rule with the SMTP source, so a
  message refused while sending and reported again later counts once. The
  same transactions also claim part 3's `EmailFeedbackReceipt`, so a message
  reported by both the mailbox and a provider webhook counts once.
- **A late hard bounce moves a broadcast recipient from delivered to bounced**
  (never below zero). A complaint about account mail (no organisation), or
  from an organisation deleted since, counts for the instance only: there is
  no organisation to opt the address out of.
- **The poll never changes the mailbox except to delete recorded reports**
  (on by default, a setting). It reads by UID above the last one read, at most
  50 messages and 25 seconds a poll, only the first 256 KiB of each (the
  status part comes before the returned message), with `BODY.PEEK` so nothing
  is marked read. The first poll of a mailbox starts at its newest message:
  VERP tags only exist on mail sent while the mailbox is on, and a mailbox that
  is also someone's inbox must not be scanned back to its first message. A
  change of host, port, user, folder or UIDVALIDITY starts over the same way.
- **One replica polls at a time, about once a minute**, through a lease on
  the one-row `EmailBounceMailboxState`, and beside the email drain rather than
  after it, so a slow IMAP server never delays email. A failure is kept as a
  fixed category (`auth`, `tls`, `connection`, `mailbox`,
  `password_unreadable`, `other`), never the server's text, and raises one
  warning alert when a working mailbox starts failing, not one a minute.
- **A refused VERP sender falls back to the plain sender instead of
  stopping email.** Many authenticated relays refuse a MAIL FROM the account
  may not send as, which would otherwise use up every outbox message's
  attempts. A VERP send refused at MAIL FROM is sent again at once with the
  plain sender; when that works, the process keeps the plain sender for an
  hour and raises one warning alert. The super-admin's test email uses a VERP
  sender (for a made-up id) while the mailbox is on, so the refusal shows up
  there before outbox mail relies on it. The bounce domain should be the From
  domain or a subdomain of it, so SPF aligns for DMARC.
- **IMAP follows the SMTP transport rules**: verified TLS 1.2 or later in
  production (implicit TLS, or STARTTLS required), with the same two
  relaxations (`scripts/transport-relaxations.mjs`); the password is kept only
  for the same host, port, TLS mode and user; ImapFlow's logging is off.
- **Libraries**: `imapflow` for IMAP and `postal-mime` (no dependencies) for
  MIME, both maintained by the Nodemailer author and MIT-licensed. Writing an
  IMAP client or MIME parser by hand for untrusted input would be riskier.

To revisit: a provider that rewrites the envelope sender (some hosted SMTP
services do) gets no VERP tag back, so its bounces are not matched; use its
webhooks (part 3) instead.

## 2026-12-25: Proposal decisions: private until sent, final once sent, a separate acceptance link, draft speakers and sessions

Roadmap item 4.4, third pull request (`feat/proposal-decisions`; [Call for
speakers](SPEAKER_CALL.md#decisions)). It relies on the owner's acceptance of
the recommended options (recommended option accepted by the owner,
2026-12-25), in particular rule 6 (no automatic bulk sends: decisions go out
only when an organiser presses **Send decisions**). Open question 5
(confirmed speakers get tickets outside capacity, like crew) belongs to the
speaker portal (4.5) and is not built here: confirming creates a programme
speaker, not a registration. Choices made where the plan left room:

- **A decision is a separate, private column; `status` is what the speaker
  was told.** The plan has organisers "set decisions, then press Send
  decisions". Writing the decision straight into `status` would show it on
  the speaker's page, in their export and to reviewers before any email,
  and would change what the speaker may do (edit, withdraw) in a way that
  gives the decision away. So `SpeakerProposal.decision` holds the unsent
  decision and **Send decisions** copies it into `status`. A CHECK keeps a
  decision only on a proposal still waiting for one.
- **Reviews stay open until the decision is sent.** Reviews freeze when the
  status leaves `SUBMITTED`, as part 2 built it; an unsent decision doesn't
  freeze them, so reviewers learn nothing from a closed form.
- **Sending checks the decisions the organiser saw.** Two organisers can
  decide at once; the button sends exactly the decisions it showed or
  nothing ("The decisions changed"). It carries a fingerprint of the pending
  `id:decision` pairs, compared under the call lock, so a flipped or swapped
  decision is caught even when the total stays the same. Nobody emails a
  decision they didn't see, and two presses send once.
- **A sent acceptance or rejection is final; a waitlist is not.** Taking
  back an emailed acceptance or rejection would mean a second, contradicting
  email; organisers who must do that write to the speaker themselves. A
  waitlisted proposal moves on to accepted or not selected with a new email,
  which is what a waiting list is for.
- **Decision emails are essential, not bulk.** They answer the person's own
  proposal (like a registration status email), so no unsubscribe. They are
  left out of `BULK_OUTBOX_KINDS` because bulk kinds must be opt-out-able
  (the email-categories rule); a call's decisions are hundreds of emails at
  most.
- **The acceptance carries a new link, not the manage link.** The manage
  token is stored only as a digest, so it can't be emailed again; replacing
  it would break the link in the receipt. An acceptance of a proposal sent
  by email gets a fresh 256-bit token (digest in `responseTokenHash`), and
  `/proposal/{token}` accepts either digest. A signed-in speaker's
  acceptance links to the call page, as their receipt does.
- **Confirming creates one draft programme speaker for the submitter.**
  Named as on the proposal, hidden until an organiser completes and
  publishes it. A submitter who confirms several accepted talks in one call
  (same account or same address) keeps one programme speaker with several
  sessions, so the programme never lists them twice. The draft is organiser
  content: it stays after the submitter deletes their account (the proposal
  and its link to it go), like any speaker an organiser entered.
  Co-speakers have no account link and may have no address, so organisers
  add them by hand. Answers close when the event ends.
- **Nobody decides on a proposal they are a speaker on.** The review rule
  carries over; another organiser decides. An organiser running a call
  alone can still add themselves to the programme by hand.
- **The Unscheduled tray is for call organisers, and placing creates a
  draft session.** Proposals belong to the call (`events.manage`); a
  co-organiser with only the schedule grant sees the schedule without the
  tray. The session takes the title, the public abstract (never notes for
  reviewers or answers) and the format, and stays a draft until an organiser
  publishes it, like the speaker.
- **The migration is named `20270209060000_proposal_decisions`, not with
  the reserved `20270203060000` prefix.** The reserved prefix sorts before
  `20270205020000_speaker_call`, which creates the table this migration
  alters, so a fresh database would fail; the migration order check also
  requires new migrations to sort last.

## 2026-12-25: Notion sync: a database in a page the organiser names, OAuth or an internal token, archive on removal

Roadmap item 7.2, Notion PR ([Integrations](INTEGRATIONS.md#notion)). The
roadmap plan ("OAuth with an instance Notion app, or an internal integration
token pasted by the owner"; "a removed registration … archives its page")
was accepted by the owner on 2026-12-25 with the rest of the roadmap
("recommended option accepted by the owner"), as was the owner decision on
open question 8 (no ticket, check-in, certificate or other bearer links leave
Yuyu), which this provider keeps: it writes only the framework's columns.
Choices made here:

- **The organiser names a parent page; Yuyu creates the database.** Notion's
  API cannot create a database at the top of a workspace, and the framework
  creates each sync's target on the first pass. Naming the page once, when
  connecting, keeps **Add sync** the same for every provider. Choosing an
  existing database (typed properties, someone else's schema) is left out
  of this version.
- **Notion is always offered.** An internal integration token needs nothing
  from the instance, so Notion does not show **Not available on this
  server**; the instance's Notion app only adds **Connect with Notion**. An
  organisation that never connects sees no change.
- **The Notion app lives in Super admin → Settings only**, write-only and
  encrypted like the wallet keys, with no environment fallback: it is a new
  setting, so there is no legacy variable to honour.
- **The OAuth callback is bound to the member and the sign-in that started
  it** through a signed, path-scoped, 10-minute state cookie, instead of
  asking for a second recent sign-in at the callback: Notion's page picker
  can take minutes, and the sign-in was checked when connecting started. A
  grant that cannot open the named page is revoked at once rather than kept.
- **A removed registration's page is archived**, as the roadmap says, not
  deleted for good: Notion's API only archives (moves to the trash), and the
  workspace can restore a page removed by mistake until Notion empties its
  trash. Yuyu never edits an archived page again.
- **Every column is plain text and the first column is the title.** Values
  are already plain text (lib/integrations/columns.ts); writing them as text
  objects means nothing is read as a mention, link or equation, and Notion
  requires exactly one title property. Typed properties are left for later.
- **Pages are rewritten in place on Resync.** Clearing a database would cost
  one archive request per page; stored page ids stay valid instead, and a
  page deleted or trashed in Notion is written anew. Pages added by hand in
  Notion are not removed.
- **Only Yuyu's own properties are ever removed or retyped.** Organisers add
  their own properties (a status, a checkbox, notes) next to the synced
  ones, and every column change rewrites the schema, so removing whatever is
  not a chosen column would delete their work. The sync stores the ids of
  the properties Yuyu created (`IntegrationSync.targetState`, a generic,
  opaque per-target field any adapter may use); anything else is left
  alone, and an organiser's property in a column's way is renamed aside
  rather than converted.
- **Every Notion request counts against the budget**, including retries
  and schema reads, and a part-way failure keeps the pages already written
  and is still handled by its kind (back-off, reconnect, quota stop), so a
  busy Notion slows a large sync down instead of stopping it.
- **Connect again revokes the OAuth grant it replaces**, best effort, once
  the new sign-in is saved: after that Yuyu has forgotten the old token and
  Disconnect could never revoke it.
- **Internal tokens cannot be revoked through the API**, so disconnecting
  one reports that revocation was not confirmed and the screen asks the
  organiser to remove the integration in Notion.

Revisit these together with docs/INTEGRATIONS.md#notion; the bearer-link line
only with open question 8.

## 2026-12-25: Guests' data requests: one answer, a link only for guest rows, cancel before the event and anonymise after

Roadmap item 2.2, "Guests without an account" (`feat/guest-data-requests`;
[Account deletion](ACCOUNT_DELETION.md#guests-without-an-account)). It relies
on two owner answers (open questions 3 and 4, recommended options accepted by
the owner on 2026-12-25): past registrations are **anonymised**, not deleted,
so removing details keeps event numbers right. The 7-day grace period
belongs to accounts; a guest's change happens when they confirm it, because
there is no account to sign back in to and the page already asks for
confirmation. Choices made where the plan left room:

- **Which rows a link reaches.** Only rows made with the address while
  signed out: guest registrations (attendee key `guest:<address>`, no
  account) and event-group bookings whose contact is the address (no
  account). Registrations tied to an account stay with the account (sign in,
  or delete the account), so a mailbox can never act on an account's
  registrations, even one using the same address. Children ride with the
  parent's registration, and a booking acts for everyone in it, as the
  booking's own manage link does. Sponsor staff passes issued to the
  address (never an account's) are listed too and treated like crew places:
  the sponsor or organiser issued them, so they are not cancelled here while
  the event runs, and their details can be removed once it has ended.
- **Cancel while the event runs, remove details once it has ended.** The plan
  says "cancel them or remove their details from past ones". Cancelling
  deletes the row (the ordinary cancel path), so it already removes the
  details. A crew place, a declined registration or a checked-in one on an
  event that has not ended is left alone with a reason: those are the
  organiser's decisions or the venue's record, and they can have the details
  removed once the event ends.
- **A link only when there is something to show; the same answer always.**
  Sending every typed address an email would let the form mail strangers;
  answering differently would reveal who registered. The answer is the same
  either way, and a link goes out only for an address with guest rows, at
  most once per address every five minutes, after per-address and per-client
  limits. The answer is sent before the address is looked up (the lookup,
  link and email run after the response), so its timing and any failure do
  not depend on whether the address is known.
- **Several links may be valid at once, for one hour each.** Replacing the
  previous link on each request (as password reset does) would let anyone
  who knows an address keep breaking that person's link. Old links simply
  expire; the hourly sweep purges them.
- **The link works for the whole hour, not once.** People cancel or remove
  several rows in one visit. The page changes nothing when opened (mail
  scanners), and every action is confirmed and rate limited per link.
- **No new table, index or migration.** Links live in `VerificationToken`
  (already registered as personal data, purged hourly, deleted with an
  account for the same address). Bookings are found by contact address
  without an index of their own; the lookup is rate limited and the table is
  small next to registrations. Add an index if that changes. The migration
  prefix reserved for this pull request sorts before migrations already on
  the base branch, which the migration-order check refuses, so a migration
  would have needed a new name anyway.
- **Audit.** A link going out is audited without address, link or
  organisation (`GUEST_DATA_LINK_SENT`), so operators can see the feature is
  used; removals are audited per organisation with counts only
  (`GUEST_DATA_REMOVED`); cancellations keep the usual `RSVP_CANCELLED`.
- **Discoverable but generic.** The site footer links **Your registrations**
  to `/my-data`. The built-in privacy policy text is unchanged (its wording
  is pinned and changing it is the owner's call); operators who edit their
  own policy can point to `/my-data`.

## 2026-12-25: Proposal review: organisers see everything, reviewers see only their own scores, nobody reviews their own proposal

Roadmap item 4.4, second pull request (`feat/proposal-review`; [Call for
speakers](SPEAKER_CALL.md#reviewing-proposals)). It relies on no open
question directly; the owner accepted the recommended options for the others
(recommended option accepted by the owner, 2026-12-25). Choices made where
the plan left room:

- **`REVIEW_PROPOSALS` becomes assignable, on one-off events only.** The
  review pages exist, so `RESERVED_EVENT_GRANTS` is now empty (kept for the
  next grant that ships ahead of its screen). A call belongs to one event, so
  the grant is refused on a series like `JUDGE`, `MANAGE_VOLUNTEERS` and
  `MANAGE_SPONSORS`. It stays isolated: a non-member whose grants are only
  isolated ones gets the review card (and the judging workspace if they also
  judge) and nothing else of the event, as the plan says ("sees proposals and
  reviews only, nothing else").
- **Two views, not one.** Call organisers (`events.manage`) see every
  proposal but drafts, names, emails, every review with its comment, the
  averages and the CSV, because they make the decisions. Reviewers see only
  their own review: other reviewers' scores, comments and averages would
  anchor their judgement, and the schema already calls the comment
  "organiser-only". The plan's "average score, number of reviews, comments,
  CSV" therefore describe the organiser view.
- **"Speaker on a proposal" means account, submitter address or co-speaker
  address**, compared without letter case and whether or not the account's
  address is verified: the rule only ever hides a proposal, so matching more
  is the safe side (judging's conflict rule matches account emails the same
  way). Reviewers never see such a proposal, and it answers like a missing
  one. Organisers see their own with a note but can't review it; hiding it
  from the people who decide would make the call unmanageable when an owner
  also submits. A speaker could name a reviewer as a co-speaker to hide the
  proposal from them; that loses the proposal a review and grants nothing.
- **A review whose author later becomes a speaker on the proposal stops
  counting.** Speakers can edit co-speakers while a proposal is submitted, so
  a reviewer can be added after reviewing. Their review stays stored, but
  organisers see it marked "not counted" and it is left out of the average,
  the counts, the score sort and the CSV numbers (the CSV keeps its comment,
  marked, and counts it in "Reviews not counted"). The reviewer loses access
  to the proposal like any speaker on it, so they can't change or remove the
  review; leaving it out means a speaker can't vote on their own proposal by
  reviewing first. Judging differs (a review written before the conflict
  appears still counts, flagged) because a judge's registration is checked by
  organisers, while a proposal's co-speaker list is the speaker's own choice.
  The "No reviews yet" filter still treats such a proposal as reviewed.
- **Search matches co-speaker names too**, for viewers who may see names; with
  anonymous review it stays titles only.
- **Reviewers never see contact details**: no email addresses and no answers
  to EMAIL or PHONE questions, anonymous or not. Anonymous review also hides
  names and restricts search to titles, so a search can't confirm who wrote
  a proposal. Organisers keep names under anonymous review: they contact
  speakers and send the decisions.
- **Withdrawn proposals are hidden from reviewers** and listed for
  organisers only through the status filter (and the CSV's).
- **Reviews are written only while the proposal is `SUBMITTED`**, under the
  proposal's row lock, which a withdrawal also takes, so no review lands on a
  withdrawn proposal; part 3's decisions freeze the reviews. Part 3 can widen
  this (for example to waitlisted proposals) if the owner wants re-review.
- **The CSV needs `exports.attendees` as well as `events.manage`**, like the
  judging CSV: it carries speakers' email addresses. It is one row per
  proposal, with review comments joined in one column, rather than one row
  per review, so it opens as a shortlist.
- **The list sorts in memory, up to 5,000 proposals.** Sorting by average
  score needs every matching proposal's reviews; a call is far smaller than
  that in practice, and past the cap the page says so and the CSV (streamed,
  uncapped) has them all.
- **No migration.** Part 1 created `ProposalReview` with its unique
  `(proposalId, reviewerUserId)` and CHECKs, which is all part 2 needs, so the
  reserved migration prefix `20270203040000` is unused (a migration with it
  would also sort before `20270205020000_speaker_call`, which creates the
  table).

## 2026-12-25: Push notifications, part 2: app channels per platform, phones tied to their app session

Roadmap item 5.4 ([Push notifications](PUSH_NOTIFICATIONS.md#the-yuyu-apps)), part 2 (`feat/push-mobile`: FCM, APNs and the mobile API). Decisions this work relies on:

- **Guests without an account may allow push from the ticket page** (open question 7, recommended option accepted by the owner, 2026-12-25). Part 2 changes nothing there: the apps are for accounts, and a phone registers only through a signed-in mobile session.
- **Each app channel is its own switch**, separate from web push and off by default (roadmap rule 1), with write-only encrypted credentials like the other instance secrets. Push counts as on, for queueing, Account → Notifications and **Send push**, when any channel is on; only devices of channels that are on are queued or claimed, so turning one channel off never fails the others' notices, and its queued rows wait and expire.
- **FCM HTTP v1 and APNs token auth, on `jose` and `node:http2`, no new dependency.** The legacy FCM API is gone and certificate-based APNs needs a yearly certificate; a token-auth key does not expire. The OAuth access token and the APNs provider token are cached per credential (a minute before expiry, and 50 minutes, within Apple's 20 to 60 minute window). Only the fixed Google and Apple hosts are called; the key file's `token_uri` is ignored.
- **A phone is tied to its app session** (`PushSubscription.mobileSessionId`, which part 1 created for this). Signing the app out, **Sign out everywhere**, a password change and a refresh-token reuse delete it in the same transaction; a session revoked another way or no longer refreshable gets nothing and is purged hourly. One app session holds one token, so a rotated token replaces the old row. A token another account registered moves to the new account, as browsers do.
- **The digest of an app token is taken over `<platform>:<token>`** and the ciphertext carries the platform, so an Android and an iOS token can never be confused and a stored token is used only on its own channel. APNs tokens are stored lower-case.
- **Only "gone" deletes a phone at once** (FCM `404`/`UNREGISTERED`, APNs `410`). APNs `BadDeviceToken` and `DeviceTokenNotForTopic` fail the message and count toward the five-in-a-row rule rather than deleting at once: a wrong development/production setting would otherwise wipe every iPhone in one pass. Refusals of our own credentials or settings (FCM `401`/`403`, `THIRD_PARTY_AUTH_ERROR`; APNs `403` and topic errors) are the channel's fault and never count against a device. FCM `SENDER_ID_MISMATCH` counts against the device like `INVALID_ARGUMENT`: saving a different Firebase project already deletes every Android device, so it means one phone holds a token from another project.
- **Changing the Firebase project, the bundle ID or the APNs environment, or removing a channel's credentials, deletes that platform's phones**, because their tokens no longer work; a new key for the same project or app keeps them. The apps register again the next time they open.
- **The mobile API adds four routes and no error code**: a channel that is off answers `409 CONFLICT` with a message, so contract 1.10.0 is additive (1.9.0 went to the check-in lists). A registration keeps the device's categories (changed with `PATCH`), so an app re-registering on every launch never resets them. Device changes are personal preferences and not audited, as on the web.
- **The migration is named `20270210180000_push_app_channels`**, not the reserved `20270203180000_…`, so it sorts after the migrations already merged into the roadmap branch (roadmap rule 4, `scripts/check-migration-order.mjs`). It adds only `InstanceSetting` columns: no enum value.

## 2026-12-25: Push notifications, part 1: per-device choices, the browsers' push services only, notices queued with the change they describe

Roadmap item 5.4 ([Push notifications](PUSH_NOTIFICATIONS.md)), part 1 (web push and the queue). Decisions this work relies on:

- **Guests without an account may turn push on from their ticket page** (owner decision: open question 7, recommended option accepted by the owner, 2026-12-25). The ticket link is the only credential, as for the ticket itself, and reaches that registration's devices only. A ticket that belongs to an account uses the account's devices instead (Account → Notifications), so one person never manages two sets of devices for one registration.
- **"Preferences use the categories from 1.2, per channel" is per device.** Each device keeps its own list of categories it turned off (`PushSubscription.mutedCategories`), separate from email preferences, so a person can keep messages on the phone and off on the laptop. A single per-account push setting would not survive part 2's apps, which register per device anyway. Push adds one category, `organiser`, for the approval digest: it is not an email category, and organisers must be able to turn it off without turning off their own registrations' notices.
- **Every push category can be turned off, `essential` included.** Push only repeats what email and Yuyu show; the essential email still arrives. An "essential" push nobody could silence would make people turn notifications off altogether.
- **The automatic notices are not new automatic bulk sends** (roadmap rule 6 is about email). Nobody gets a push they did not turn on, per device and category, and each one answers a change to the person's own registration (approved, cancelled, moved), agenda (a starred session) or follow (with the organiser's own announcement). The only send to an audience, **Send push**, is an organiser's button, like broadcasts.
- **Event cancelled or moved is detected from the saved edit, not from a broadcast.** A live (published), not-ended event set to Cancelled, or whose start, end, place or online switch changed, notifies everyone confirmed, waitlisted or waiting for approval. Taking an event offline (Hidden) is not a cancellation. The dedupe key is a hash of the new date and place, so saving the same values again sends nothing and moving it back and forth sends each new state once. Changes to a series are not pushed yet (part 1 covers one-off events; "you're in" covers series dates).
- **"You're in" rides on the registration status email** (`enqueueRsvpStatusNotification`), the one place every approval and waitlist promotion already passes, in the same transaction. No approval path can miss it, and a declined registration gets no push.
- **Only the browsers' push services are accepted.** The endpoint comes from the page and the worker POSTs to it, so an open endpoint would be a server-side request forgery primitive. An allow-list (Google FCM, Mozilla, Apple, Microsoft WNS) over HTTPS on the default port is checked at subscribe and before every send; there is no setting to widen it.
- **No third-party push library.** Encryption (RFC 8291) and VAPID (RFC 8292) are about 150 lines on Node's crypto, tested against RFC 8291's published example and a decrypting receiver, so no new dependency handles the key material.
- **Yuyu generates the VAPID key pair**; a super admin never pastes one. The private key is encrypted at rest and never shown. Replacing or removing it deletes every browser device, because a subscription only works with the key it was made with.
- **A browser belongs to the account that subscribed last**, and signing out removes the account's device in that browser; "sign out everywhere" (a `sessionVersion` bump) stops every browser without deleting rows, so the devices list stays honest until they are removed or fail. This keeps a shared computer from showing one person's notices to the next.
- **The approval digest runs hourly across replicas** through one `OperationalHeartbeat` row (`push-approval-digest`) claimed with a conditional update, and counts registrations that arrived since the previous run and still wait. Recipients are those who can approve on that event: owners and admins, members with `guests.manage` or `events.manage`, and co-organisers with **Manage registrations**. No new permission (roadmap rule 9).
- **Send push uses `guests.email`**, the broadcast permission, rather than a new one: it reaches the same guests for the same reason, and a custom role that may email guests may message them. Its description in the catalogue now says so.
- **Five messages in a row that finally fail delete a device**, not five failed attempts: a push service outage retries every message and must not wipe every device. Gone answers (404, 410, and 401/403 after a key change) delete at once.
- **Ticket devices are deleted 7 days after their event ends**; account devices stay until removed, failing or gone. Sent and failed notifications are kept 7 days.
- **The migration is named `20270209080000_push_notifications`**, not the reserved `20270203160000_…`, so it sorts after the migrations already merged into the roadmap branch (renamed from `20270208160000_…` when the session check-in, MCP and proposal decisions migrations landed first, and from `20270209070000_…` when the API idempotency keys migration took that timestamp) (roadmap rule 4, `scripts/check-migration-order.mjs`).
- **Part 2 (`feat/push-mobile`)** adds FCM and APNs delivery, the instance settings for them and the mobile API's register and remove endpoints; the `mobileSessionId` column and the `android`/`ios` platforms exist now so part 2 needs no table change. Until then an app row cannot be created and the worker fails one if it finds it.
## 2026-12-25: Provider bounce webhooks: a signed reference header, each provider checked its own way

Roadmap item 1.3, part 3 ([Bounce handling](EMAIL_BOUNCES.md#provider-webhooks)).
Decisions it relies on:

- **All three bounce sources are built; which one production uses is the
  owner's configuration choice later** (open question 9, owner decision
  2026-12-25). Every provider webhook is off until a super-admin turns it on.
- The roadmap's rules for hard bounces, soft bounces and complaints are taken
  as written (recommended options accepted by the owner, 2026-12-25).

Choices made while building it, where the roadmap or the code left them
open:

- **A late report is matched through a signed header, not a stored list of
  sent messages.** Delivered outbox rows are deleted, so nothing else knows
  which organisation and broadcast a bounced message belonged to. Every
  outbox message carries `X-Yuyu-Ref: <outbox id>.<organisation id>.<broadcast
  id>.<mac>`, the MAC bound to the recipient's email key under its own
  subkey. Storing one row per sent message (with the recipient's key) would
  have kept a mailing list in all but name and grown with every broadcast;
  the header stores nothing. Binding to the recipient means a reference
  copied into a report about another address does not verify.
- **Each provider also gets the reference in its own echo field** (SES
  tags, Postmark metadata, SendGrid unique args, Mailgun variables, Brevo's
  custom header), only for providers turned on, read once per outbox batch.
  Postmark's 80-character metadata limit splits it over two fields. SES tag
  values allow only letters, digits, `_` and `-`, so SES gets one tag per
  part (`-` for an empty part) and the parser joins them again; a dotted
  value would be dropped or make SES refuse the message.
- **Postmark and Brevo are checked with a password or token, not a
  signature**: neither signs its webhooks; HTTP Basic (Postmark) and a
  bearer token or Basic password (Brevo) are what they offer. The secret is
  chosen by the super-admin (24 to 256 URL-safe characters) and compared in
  constant time.
- **The same enhanced-code table as send time decides when a provider gives
  a code**; the provider's own verdict decides only without one. Providers
  label some policy blocks as permanent; a false hard bounce silently stops
  someone's mail.
- **Repeated reports count once per message** through `EmailFeedbackReceipt`
  (message id and reason, 30 days), claimed in the transaction that counts.
  The send-time hard bounce claims it too, so a provider's later report of a
  refusal the server already gave counts nothing. Soft bounces already count
  once per message.
- **Without a verified reference, a hard bounce still suppresses the address**
  (that needs no organisation) but moves no count; a soft bounce or complaint
  is not recorded, because it could not be counted once or attributed to an
  organisation.
- **A late hard bounce moves a broadcast recipient from delivered to bounced
  only on a broadcast of the organisation the reference names**, never below
  zero.
- **Signed timestamps may be a day old** (SNS, SendGrid, Mailgun), which
  covers providers' retries; replaying a signed request is harmless because
  every report is idempotent.
- **Mailgun's token is claimed once per event.** Its HMAC covers only the
  timestamp and token, not the event, so a seen signature could otherwise
  carry a forged event for a day. A keyed digest of the token is stored as
  a `VerificationToken` (unique across replicas, deleted by retention when
  the day is up) together with a digest of the event: a retry of the same
  event passes, any other event with that token is refused.
- **Only SNS certificates that have verified a signature are cached for a
  day.** The certificate URL is known before the signature can be checked,
  so unverified and failed fetches wait in a separate short cache; unknown
  URLs cannot push out the genuine certificate or force a fetch per
  request. No separate per-address limit is added for the SES path: SNS
  delivers from shared AWS addresses in bursts after a large send, and a
  refused notification would only be retried later.
- **Unknown and turned-off providers are one plain 404** checked before any
  other work, so the endpoint does not say which providers are on.
- **The receipt's `reason` is plain text with a CHECK**, not the suppression
  enum: the table records which counted report a message had, not why an
  address is suppressed, and a later source can add a reason without an
  enum change.

Revisit if a provider starts signing its webhooks (switch Postmark or Brevo
to the signature), or if a provider stops echoing the fields above.

## 2026-12-25: Machine API reads with personal data: one scope per part, a settled check-in feed, disclosures in the registry

Roadmap 2027 item 7.1, second part ([API](API.md)). The decisions this relies
on: ticket, check-in, certificate and other bearer links are never returned by
the machine API, not even behind a separate scope (open question 8, **owner
decision**); reads that return personal data ship only with their personal
data registry entries (**owner decision**, with the first part of 7.1); and the
rest of the roadmap's plan for these reads (**recommended option accepted by
the owner**, 2026-12-25). Choices made here, so they are not loosened by
accident:

- **One read, optional parts.** `registrations:read` lists registrations with
  names and flags only; contact details, answers and attendance are added with
  `include=contact|answers|attendance`, each refused with `403` unless the
  client has its own scope (`participants:contact:read`,
  `participants:answers:read`, the existing `participants:attendance:read`).
  A client therefore receives only what an owner ticked, and one response
  never mixes in data a scope did not grant. The parts are not offered on the
  older `participants` roster, which stays as it was.
- **Contact details are the registration's own.** The email the registration
  was made with (the account's, else the one typed in) and, for a child, the
  parent as they registered. Anonymised placeholders are returned as null.
  Guardian consent, the dedupe key's value, the user id and the pass and
  booking behind a group registration are never returned; answers to an
  event group's questions belong to the booking and stay out.
- **Answers are keyed by the question's key, with the question list.** Keys
  are stable once answers exist, and `GET /registration-fields` (behind the
  answers scope) maps them to the wording. Every answer type is returned,
  email and phone answers included: that is what the scope is for.
- **The check-in feed is ordered by when a change was recorded, and waits a
  minute.** `CheckInEvent.occurredAt` is the scan time, which an offline device
  can sync hours later, so a cursor on it would skip late rows. A new
  `CheckInEvent.recordedAt` column takes the database's UTC time at the start
  of the writing transaction (a column default, never the app's clock, so
  replicas' clocks do not matter). A transaction can commit after one that
  started later, so the feed hands a change out only once it is 60 seconds old
  (`FEED_SETTLE_SECONDS`, four times the longest writing transaction's
  timeout); by then every transaction that could write before it has
  finished, and a client that follows the cursor never misses one. The cursor
  is always returned and moves up to that horizon on an empty page. Rows
  written before the column existed fall back to their scan time; the
  migration does not backfill, so `CheckInEvent` is never rewritten or locked
  for long.
- **Removed registrations are in the feed.** Deleting a registration clears
  its door-log rows' link to it, so the feed also reports
  `REGISTRATION_REMOVED` from the registration status history (opaque ids
  only). A client mirroring check-ins can drop what it holds.
- **No staff identity.** Who scanned is never returned; `source` is.
- **No audit row per read.** Polling would flood the audit log; granting and
  changing scopes is audited (owner only, with a recent sign-in), and the
  API access page marks scopes that send personal data.
- **Disclosures are part of the registry.** A personal entry lists each
  integration route its data can leave by (`disclosures`: channel, scope,
  columns, note). The existing personal reads (`participants:read`,
  `participants:attendance:read`, published speakers through
  `programme:read`, team names through `teams:read`) are listed too, and a
  unit test keeps `API_PERSONAL_DATA_SCOPES` and the registry in step, so a
  new scope that returns personal data cannot ship without its entry.
- **Migration names.** The build plan reserved `20270204120000`, and the branch
  first used `20270205150500` and `20270205150510`, but CI requires a new
  migration to sort after every migration already on the base branch, and
  `20270205153140_wallet_pass_updates`,
  `20270206180000_integrations_framework`, `20270207160100_agenda_switch`
  and then `20270207200000_email_provider_events` landed first, so they are
  `20270207200100_check_in_recorded_at` and
  `20270207200110_check_in_recorded_at_index`.

Revisit the settling time only together with the transaction timeouts in
`lib/transactionBusy.ts`: it must stay well above the longest transaction that
writes a check-in.

## 2026-12-25: Personal agenda stars belong to a registration, a ticket link may change its own agenda, and organisers see counts only

Roadmap item 4.1 ([Features](FEATURES.md#personal-agenda)). Decisions this work relies on:

- **An agenda belongs to a registration (`AgendaItem.rsvpId`), not to an account** (the roadmap's data shape). Guests without an account get one through their ticket, a cancelled registration takes its stars with it (cascade), and anonymising a registration deletes them (roadmap open question on past registrations: recommended option accepted by the owner). A signed-in person with several registrations for one event uses their own earliest one; children's registrations (no account) hold stars only through their own ticket.
- **A ticket link may change its own registration's agenda, even an account's** (safest generic reading of "save to the server from their ticket page"). Cancelling and team changes need the owning account signed in because they are destructive; an agenda is a list of published sessions, and the ticket link already shows the ticket and QR itself, so it grants nothing more here. The ticket token is never returned, logged or audited by the agenda, and is never put in a URL by it.
- **The programme pages use a ticket only if this browser already saved it** (`yuyu:rsvp:<org>:e:<event>`, written when an account registers in that browser). The ticket page does not save a guest's ticket to the browser, so opening a ticket on a shared computer leaves nothing behind. A guest's stars made before registering stay in the browser and are offered back on the ticket page, then cleared there.
- **Off by default; organisers turn agendas on per event** (follows roadmap rule 1, "an organisation that never turns it on sees no change", as share kits do; the default was not one of the owner-settled open questions, so the owner may revisit it). Stars on the public programme and session pages and **My agenda** on the ticket would otherwise appear on every live event with a published programme without organiser action. `EventPage.agendaEnabled` defaults to false, existing events included; **Offer personal agendas** on the dashboard **Programme schedule** page turns it on and needs **Publish and schedule**, like the rest of that page. Turning it off hides stars, agendas, feed entries and the mobile agenda and refuses new stars, but keeps existing stars, so turning it on again restores guests' lists. Organiser counts keep showing on the schedule page either way (organisers only).
- **Stars need the published programme of a live event.** Only published sessions of the registration's own event can be starred, and only while the event is published with its website released (the programme page's public rule) and agendas are turned on; declined registrations have no agenda. Unstarring always works. An unpublished session keeps its row (so stars return if it is republished) but is hidden from every agenda, feed and count shown to guests.
- **Clashes use live times, including a session's own overrun.** Two starred sessions clash when they overlap after live delays (`lib/eventProgram.ts`, published sessions only, as on the programme page); sessions that only touch don't clash. A session's live delay (`delayMinutes`, "it overran") moves the sessions after it in its track but not its own shown end, so the agenda adds it to that session's end for clash checks only: a keynote marked 30 minutes over clashes with a starred talk in another track that starts at its planned end. The shown end stays the programme page's end, with a **Running N min over** chip, so the agenda and the programme never disagree about times.
- **Organisers see counts only** (roadmap open question 2's principle applied to agendas: counts, never the list). The schedule editor shows **N starred** per session to anyone who can open it; declined registrations don't count. No new permission is needed (roadmap rule 9 applies to new grants only).
- **Starring is not audited.** It is a personal bookmark with no effect on anyone else; auditing every star would flood the audit log. Changes are rate limited instead: `agenda`, 120 a minute per signed-in person or per ticket (keyed by a hash of the token), and for ticket holders also `agendaIp`, 3,000 a minute per client address. The address bucket is venue-sized because hundreds of guests on one venue network share a NAT address in the opening hour; ticket tokens are far too long to guess, so a tight address limit would protect nothing and would only make stars revert for guests.
- **The mobile contract for the agenda is 1.8.0.** On-the-spot registration took 1.7.0 in the roadmap branch first; the agenda adds new paths only.
- **The migrations are named `20270207160000_personal_agenda` and `20270207160100_agenda_switch`**, not the reserved `20270202160000_…`, so it sorts after the migrations already merged into the roadmap branch (roadmap rule 4); the time part keeps it distinct from other roadmap work.
- **Push for changes to starred sessions waits for 5.4** (roadmap). Nothing here sends email.

## 2026-12-25: Sponsor staff passes are registrations of their own, outside capacity, named without revealing anyone's registration

Roadmap item 6.2, part 2 ([Sponsor portal](SPONSOR_PORTAL.md#staff-passes)),
built as the roadmap describes it (the plan as accepted by the owner; open
questions take the recommended option). The work relies on these choices:

- **Off by default, set per sponsor** (rule 1 of the roadmap; recommended
  option accepted by the owner). `EventSponsor.staffPassLimit` starts at 0,
  which shows no staff section in the portal and names nobody. Organisers set
  0 to 100; the limit can't drop below the passes already named, so nobody
  loses a ticket because a number changed.
- **A staff pass is an ordinary registration with `RSVP.sponsorId`**, as the
  roadmap names it, and like crew it never counts against capacity:
  `takesCapacity` is now `{ isCrew: false, sponsorId: null }`, moved to
  `lib/registrationKinds.ts` with `guestRegistration`, which the guest flows
  (teams, judging, attendance questions, waitlists, event-group checks) use
  where they used `isCrew: false`. A CHECK keeps a pass `CONFIRMED`, on a
  one-off event, and out of teams, passes, walk-ins and children. No separate
  staff table: the registration already holds the name and email, follows the
  personal data registry, and checks in like any ticket.
- **Its own key, so the portal never enumerates registrations.** The roadmap
  did not say what happens when a sponsor names an address that is already
  registered. Converting that registration (as organisers can for crew) would
  let a sponsor change a guest's registration and learn that the address is
  registered; refusing would tell them too. The safest generic design: the
  key is `sponsor:<sponsorId>:<email>`, which never equals a guest or account
  key, so the existing registration is untouched and the sponsor gets the same
  answer as for anyone. The trade-off is that one person can hold their own
  registration and a staff pass; organisers see both, and the person can
  cancel their own. Only the same sponsor naming an address twice is refused
  (its own list). The guest form still finds the staff pass by email and
  sends that ticket instead of making a second registration.
- **A daily cap on sending.** Each pass emails a ticket to an address the
  sponsor typed, and removing a pass frees it, so a sponsor may send at most
  twice its limit (and at least 20) passes in 24 hours, counted from the
  `SPONSOR_STAFF_ADDED` audit rows under the sponsor row lock (no new table).
- **Masked addresses in the portal.** The portal link is a bearer capability
  (part 1 shows no contact addresses at all), so staff addresses show as the
  first character and the domain; organisers see them in full.
- **Who removes a pass.** Contacts remove their own sponsor's passes until
  the event ends and only before check-in, so attendance stays on record;
  organisers with `MANAGE_SPONSORS` remove any pass at any time.
  `MANAGE_REGISTRATIONS` does not cover staff passes (Guests · People refuses
  to edit or remove them, as for crew), and Page & programme (`EDIT_DETAILS`)
  refuses to delete a sponsor that still has passes, so tickets are never
  cancelled as a side effect of editing page content.
- **No new email kind or status-history reason.** The pass is an
  `rsvp-confirmation` (it answers what the sponsor just did, like a crew
  ticket; rule 6) worded by the worker from the row, with the new template
  kind `sponsor-staff-pass` and a Standard preset (rule 5). The status history
  records `register` and `organiser-remove`: adding a reason would mean
  replacing the trigger function and its CHECK for no behaviour change.
- **Analytics count them, in their own bucket.** Staff passes count as
  confirmed registrations in the event and organisation analytics (people
  "Everyone"). The organisation audience mix shows them as **Sponsor staff
  passes** (only when there are some), so the mix still adds up to the
  confirmed total. Like group passes and children they are left out of new
  vs returning people and the cohort filter, which follow account and guest
  keys only. Excluding them everywhere (including the trigger-written status
  history) is a separate change if organisers ask.
- **Migration name.** The orchestration reserved `20270204040000`, which sorts
  before migrations already on `feat/roadmap-2027` and fails
  `scripts/check-migration-order.mjs`; the migration is
  `20270208030000_sponsor_staff_passes` instead (renamed from `20270206040000`, then `20270206200000` and `20270207200000`, so it sorts after the migrations that landed on the base branch first).

## 2026-12-25: Core mutations take an actor; API clients are scoped, draft-only for events, and quiet by default

Roadmap item 7.1, first writes step (`lib/core/actor.ts`). Before the machine
API can write, the mutations it will call must accept something other than a
signed-in user. Choices the plan left open or that the code forced:

- **One `CoreActor` type: a user, or an API client bound to one
  organisation.** Every mutation the write routes need (organiser-side
  registration through `reserveRsvp`, cancel, approve, reject, promote from
  the waitlist, check in by registration id and undo, create and edit a
  draft event, publish) now has a `...ForActor(actor, input)` version. The
  existing `...ForUser(actorUserId, input)` functions are thin wrappers that
  refuse a missing user exactly as before, so the web, the dashboard and the
  mobile API keep their behaviour; create, edit and publish moved from
  `app/actions/event.ts` into `lib/core/events.ts` for the same reason.
- **API clients are authorised by organisation plus one explicit scope,
  never by membership or role.** The organisation comes only from the
  credential; another organisation's slug answers like an unknown one, and
  every event and registration is looked up inside the client's own
  organisation. The scopes are `registrations:write`,
  `registrations:manage`, `checkins:write`, `events:write` and
  `events:publish` (`API_WRITE_SCOPES`). They are deliberately **not
  grantable yet**: they are not in `API_SCOPES`, so the settings page cannot
  offer them and stored clients cannot hold them until the write routes ship
  and move each one into `API_SCOPES` with its route.
- **Audited as `actorApiClientId`, rate limited per client.** Every API-client
  change writes the same audit action a user's would, with
  `actorApiClientId` set and `actorUserId` null (the existing
  `AuditEvent_single_actor` CHECK keeps it to one); the super-admin audit
  tables show the client's name. Check-ins, which users record only in the
  door log, are also audited for API clients (`CHECK_IN_RECORDED`,
  `CHECK_IN_UNDONE`) so an organisation's audit log shows what an
  integration did. Each core mutation counts against the client's
  `apiMutation` bucket (60 a minute, the same as the route limit, checked
  again so a caller that skipped the route is still bounded), with no
  address key. Webhooks fire exactly as for a user, after commit.
- **The door log names the client** (`CheckInEvent.actorApiClientId`, source
  `api`, migration `20270208040000_api_client_actor`) rather than writing an
  API check-in as `online` with no actor. Deleting a client clears the actor
  and keeps the row, like a deleted account. The door-operations card does
  not label API check-ins yet (they count with the desk); the write routes
  will add that when API check-ins can happen.
- **API-triggered guest emails are off unless asked, and capped.** Owner
  decision (machine API: API-triggered confirmation emails default off and
  are capped per client). This covers every core change an API client makes
  that would email the guest: registering, approving, declining and
  promoting from the waitlist. `notify: true` queues the email a user's
  change would send (a confirmation with the ticket link, a waitlist notice
  or a decline), at most 200 a day per client across all of them
  (`apiConfirmationEmail`). One email is reserved from the allowance before
  the change, so concurrent requests cannot overshoot the cap, and given
  back when nothing was sent (refused, duplicate, no room, no address);
  over the cap the change is refused with `CONFIRMATION_EMAIL_LIMIT` rather
  than made silently without email. A user's add, approve, decline and
  promote always email the guest, as before.
- **The machine API never receives a ticket or pass code.** Owner decision
  (open question 8). An API client's check-in result has `checkInQrToken`
  null, set in the core so no route can pass it on by mistake.
- **"Cancel" for an API client is the guest's cancellation on their behalf,
  by registration id** (`cancelRegistrationForActor` in
  `lib/core/rsvpAdmin.ts`), not the Guests "Remove": it frees the place to
  the waitlist, keeps declined and checked-in registrations, needs
  `withChildren` for a parent, keeps an event-group main entry an activity
  still needs, and refuses crew tickets. Remove keeps a five-minute Undo
  owned by the deleting account, which an API client is not. The status
  history records it as `guest-cancel` (the reason list is a database CHECK
  and trigger; adding a value is a separate migration) and the audit log
  names who did it.
- **API clients create and edit drafts only.** Recommended option accepted
  by the owner (the plan: create and edit draft events; publishing needs
  `events:publish`). A non-draft status, or an edit to an event that is no
  longer a draft (re-checked under the Event row lock), is refused with
  `DRAFT_ONLY`; publishing is `publishEventForActor`, which keeps the one
  transaction that sets `Event.status` and `EventPage.isPublished` together.
  An API client skips the "verify your email" check, because its credential
  was issued by an owner.
- **Publishing never emails followers for an API client.** The follower
  announcement (roadmap 3.3, `notifyFollowers`) moved with publish into
  `publishEventForActor`; for a user it behaves exactly as in the action
  before. An API client asking for it is refused before the event changes:
  the organiser chooses each announcement (owner decision, open question 1)
  under `followers.email`, which is a person's permission, not a scope.
- **The organiser-side registration ignores open/closed, like a manual
  add.** The API registers as the organisation, so it may add someone to a
  draft or closed event, as an owner can from Guests; capacity, waitlist,
  approval, duplicate and event-group (`PASS_REQUIRED`) rules all hold under
  the Event row lock.

Recorded per the shared roadmap context: the other open questions take the
recommended option accepted by the owner; none of them changes this item.
No personal data is added (`CheckInEvent.actorApiClientId` names a machine
client, not a person) and no email kind is added. Revisit when the write
routes ship (they add the routes, the idempotency keys and the OpenAPI
contract) or when custom roles (6.3) want API clients to hold role-based
permissions instead of scopes.

## 2026-12-25: Following an organisation: the organiser chooses each announcement, counts only, unsubscribing ends the follow

Roadmap item 3.3 ([Followers](FOLLOWERS.md)).

- **The organiser chooses at publish** whether to email followers (owner
  decision: open question 1, recommended option accepted by the owner). The
  publish dialog's tick box starts unticked, the Emails tab offers the same
  announcement later, and each event can be announced once. Nothing sends
  automatically when an event goes live.
- **Organisers see the follower count only, never addresses** (owner
  decision: open question 2, recommended option accepted by the owner). No
  screen, export, API or webhook returns follower addresses.
- **Unsubscribing from an organisation's announcements ends the follow**, and
  following again removes that opt-out. Keeping a follower who opted out would
  make the count include people who will never be emailed; keeping an opt-out
  after someone asks to follow would make the follow silently useless. The
  follow row stores an HMAC email key so the unsubscribe token, which knows
  only the key, can find it.
- **An unverified account follows by email confirmation, untied to the
  account.** Tying it to the account before the address is proved would let
  an account claim, see or remove someone else's follow.
- **Which events notify**: live, released, listed (Everyone, or approval with
  listing on) and not ended; invite-only, unlisted approval and hidden-link
  events never notify. The plan's "approval-only unlisted" is read as
  unlisted approval events; a listed approval event is public on the
  organisation page and Discover, so it may notify.
- **The publish dialog is on the Overview's Publish button**, the only
  publish dialog Yuyu has. Publishing from the event form has no dialog, so
  the Emails tab carries the same announcement.
- **New permission `followers.email`** (owners and admins, grantable), rather
  than reusing `guests.email`: followers are not an event's guests, and a
  custom role may want one without the other. Follower counts sit under
  `analytics.view`.
- **No row means not following; no history is kept.** Growth is counted from
  current followers by the month they confirmed, so people who stopped are
  not counted. A follow-history table would hold personal data for little
  gain.
- **No preferences page link to re-follow.** The part 2 preferences page may
  resubscribe an address to announcements; without a follow there is nothing
  to send, so the person follows again from the organisation page.
- **Migration name.** The build plan reserved `20270202140000`, and the
  branch first used `20270205020100_organisation_followers`, but CI requires a
  new migration to sort after every migration already on the base branch
  (`scripts/check-migration-order.mjs`), and
  `20270205153140_wallet_pass_updates` and then
  `20270206180000_integrations_framework` landed first, so it is
  `20270206180100_organisation_followers`.

## 2026-12-25: Account deletion: 7-day grace, past registrations anonymised, organisations never left without an owner

Roadmap item 2.2 for signed-in accounts ([Account deletion](ACCOUNT_DELETION.md)).
Two owner answers apply (open questions 3 and 4, recommended options accepted
by the owner on 2026-12-25): past registrations are **anonymised**, not
deleted, and deletion waits a **7-day grace period** with a Keep my account
link. Where the plan was silent or the code differs, the safest generic
choice was taken:

- **Ownership hand-over does not exist yet** (`org.transferOwnership` is
  reserved in the permission catalogue). The "transfer ownership first"
  blocker therefore links to the organisation's members page and says to
  remove the other members or delete the organisation from its settings, the
  only ways out that exist (no screen can make another member an owner). When
  a hand-over screen ships, the blocker links to it; nothing else changes.
- **An organisation the person is the only member of is deleted at request
  time**, not after the grace period, once its exact name is typed. Deleting
  it later would let someone join through an old invite link during the grace
  period and leave it ownerless. Keep my account does not restore it, and the
  page says so. Super-admin support never deletes an organisation; it refuses
  instead.
- **Owners whose deletion is pending do not count as owners**, for the
  deletion blocker and for leaving an organisation. The request locks every
  organisation the person owns, so two co-owners asking at once cannot both
  pass. The scheduler re-checks and waits, with an operational alert, rather
  than leave an organisation without an owner.
- **Judge scores: not decided here, left open.** The roadmap says judge
  scores stay, shown as "Removed account". This pull request does not build
  that: scores and reviews are still deleted with the account, as they were
  before it (the existing `User` cascade). This is **not** an owner decision
  or an accepted recommended option; it is an open follow-up recorded in
  [Roadmap 2027](ROADMAP_2027.md) (2.2; open question 11 since 2.2 shipped)
  that needs the owner's sign-off.
  Results count only reviews by someone who can still judge the event (a
  revoked judge drops out the same way), so a deleted judge's scores count
  until the account is deleted and stop counting from then on. Keeping them
  would need a nullable judge column that merges several removed judges into
  one null key in the judging record and progress queries. The open-review
  blocker stops a judge deleting mid-review while judging is open.
- **The open-review blocker** counts only unsubmitted reviews on events whose
  judging is open where the person can still judge, so an organiser removing
  them as a judge clears it ("submit or leave").
- **Crew organisers are told by email** (`crew-removed-notice`, essential) to
  the organisation's owners and admins, naming the event and the crew role,
  not the person, whose details are about to be anonymised.
- **Cancellations use the ordinary cancellation** (`cancelRsvpForUser`) and
  record the existing `guest-cancel` status-history reason; a dedicated reason
  would need a CHECK constraint change for no behavioural gain. A registration
  that cannot be cancelled (checked in meanwhile, a project in judging, a
  declined one) is anonymised instead.
- **Registrations made while signed out are included only for a verified
  account email**, as the plan says; for an unverified address they are left
  alone, since anyone could have typed it.
- **Sign-in while pending** says the account is scheduled for deletion only
  after a correct password and second factor (as `email_verification_required`
  does), so it reveals nothing to someone without the password. The mobile app
  gets the existing `INVALID_REQUEST` code with that message: no contract
  change.
- **Email change confirms from the new address only** (superseded on
  2026-12-28: it also needs a session of the account that asked, see that
  entry) and signs out
  everywhere, because every issued session carries the old address. An address
  another account uses gets the same answer and no email. The old address gets
  a notice with the new one masked.
- **Keep-account and email-change links live in `VerificationToken`**
  (`keep-account:`, `email-change:` identifiers, SHA-256 digests), so the
  existing hourly purge and the account-deletion handler cover them without a
  new table.
- Guests without an account (`/my-data`) are the next pull request
  (`feat/guest-data-requests`).

## 2026-12-25: Integrations framework: explicit columns, no bearer links, marks from the webhook commit points, quotas in PostgreSQL

Roadmap item 7.2, first PR ([Integrations](INTEGRATIONS.md)). The plan in the
roadmap (owners and admins only, encrypted tokens, explicit columns audited by
name, the outside-retention warning, turn-taking within provider quotas,
Resync, disconnect revokes) was accepted by the owner on 2026-12-25 with the
rest of the roadmap ("recommended option accepted by the owner"). Choices made
here:

- **No ticket or other bearer links in a sync, ever.** Owner decision on open
  question 8 (2026-12-25) is that the machine API never returns ticket,
  check-in, certificate or other bearer links. A sync sends registrations to
  a third-party service that others may share, so the same line applies:
  the column catalogue has no link columns and refuses unknown keys, unlike
  the attendee CSV (which a signed-in admin downloads directly). Revisit only
  together with question 8.
- **Recent sign-in to start a sync or add columns**, as for webhooks and API
  access: those steps decide which personal data leaves Yuyu. Resync, removing
  columns, stopping and disconnecting reduce or repeat what is sent and need
  none.
- **`integrations.manage` is not grantable to custom roles**; it stays with
  owners and admins. Roadmap 7.2 (accepted by the owner) limits sending
  personal data to an outside service to owners and admins, and a sync keeps
  copying after the person who set it up has gone, unlike a one-off CSV
  download. Revisit only with an explicit owner decision, and then change the
  catalogue entry, the refusal text, the page gate and docs/PERMISSIONS.md
  together.
- **Changes are marked at the existing webhook commit points.**
  `emitWebhookEvent` is already called after every registration create,
  status change, check-in and undo commits (26 call sites); marking there
  covers all of them without a second hook in each. Edits that emit no
  webhook (guest details and answers, team moves and renames) mark
  explicitly. Marking runs in the background like emission, so a lost mark is
  caught up by the next change or by Resync rather than slowing or failing a
  registration.
- **A deleted registration is found through the foreign key.**
  `IntegrationSyncRow.rsvpId` is `ON DELETE SET NULL`: cancelling or removing
  needs no code path to remember the outside row, and the worker deletes rows
  whose `rsvpId` is NULL. Rows hold the provider's row id and nothing personal.
- **`dirty` plus `version`.** The worker clears `dirty` only when `version`
  is unchanged, so a change that lands while a row is being written is
  written again instead of lost.
- **Quotas are counted in PostgreSQL** (`IntegrationQuotaWindow`, one row per
  provider and per connection, reset each clock minute), not Redis: the
  worker already needs the database, replicas share it, and an instance
  without Redis still cannot overrun a provider. A batch the minute cannot
  hold shrinks to one request's worth.
- **Both providers are enum values now** (`GOOGLE_SHEETS`, `NOTION`), so the
  adapter PRs need no enum migration and no rollback note. The framework ships
  no adapter; a provider without one shows "Not available on this server".
  The test fake (`tests/helpers/fakeIntegrationAdapter.ts`) can be swapped in
  only under the test runner (`setIntegrationAdapterForTests` refuses
  otherwise); there is no test provider a production build could enable.
- **Credentials are bound to the organisation** (associated data in
  AES-256-GCM, own HKDF label), so a ciphertext copied to another tenant's
  row is useless there. Unreadable credentials turn the connection
  `NEEDS_RECONNECT` rather than failing silently.
- **Personal data**: a connection stays when the member who connected it
  deletes their account (the link is cleared; owners and admins disconnect it).
  Anonymising a registration marks its rows, so the next sync overwrites the
  outside copy with the anonymised values; copies already taken from the
  service are beyond Yuyu, which the screen says.
- **Refusals**: members, co-organisers and outsiders get the same
  "Only organisation owners and admins can manage integrations." answer
  (organisation slugs are public); another tenant's connection or sync ids
  answer "not found" within the caller's own organisation.
- **One-off events only in v1.** Series dates, event-group booking answers
  and per-day columns are left out until there is a need.

## 2026-12-25: Email preferences, part 2: "all emails" means every category, account changes need a registration

Roadmap item 1.2, part 2 ([Email preferences](EMAIL_PREFERENCES.md)). It relies
on the owner's 2026-12-25 answers only where noted (recommended options
accepted by the owner); the rest are choices made while building it, where
the roadmap left them open:

- **"Stop all emails from the organisation" writes an organisation-wide row
  for every opt-out category** (`event_messages` and `org_announcements`), in
  one statement, and "Subscribe again" removes those rows only. Event rows
  stay, so restarting an organisation does not silently restart an event the
  person stopped on its own. A partial state (for example only
  announcements, after a later one-click unsubscribe from a follower email)
  is shown as "Partly unsubscribed" with both buttons. Revisit when 3.3 adds
  follower emails if people want per-category switches.
- **"Unsubscribe from all" also ends following the organisation**, in the
  same transaction, because it includes the `org_announcements` opt-out and
  the followers decision below ends a follow on that opt-out. Both screens
  say so; "Subscribe again" does not restore the follow.
- **The preferences page changes nothing when opened.** Mail scanners open
  links; only a button press records a choice, as for one-click `GET`.
- **Account → Email preferences needs a link to stop.** A signed-in person may
  stop an organisation or event only if they registered there (by
  `RSVP.userId`) or already opted out there; otherwise a stranger's account
  could probe organisation and event ids. Starting again only ever removes
  the address's own rows. Unverified addresses see nothing (as in the
  personal export).
- **No audit rows for preference changes**, from the page or the account:
  the page's actor is anonymous (as for one-click), and an account row would
  tie a named person to an organisation's opt-out in a log organisation
  admins can read, telling them no more than the guest-row marker does.
- **Rate limits count in memory when Redis is down** (`emailPreferences`, 30 a
  minute per client address and per link or account), as one-click does: an
  unsubscribe must not be lost to an outage.
- **The CSV column is last** ("Unsubscribed from event emails", "Yes" or
  empty) so existing columns keep their positions, as earlier columns were
  added. It appears in every attendee export, filtered or not.
- **The mobile API's broadcast count is unchanged** (`{ count }` only, strict
  DTO). Adding `unsubscribed` there means an OpenAPI and app change, left for
  the mobile app's next release.
- **`email` becomes a reserved organisation slug**, because the page lives at
  `/email/preferences/:token`. An existing organisation with that slug keeps
  its pages (as for every reserved slug).
- **The attendance card's "not asked" count leaves unsubscribed guests out**
  (the part 1 contract), and says how many there are. The lookup runs only when
  the organisation has an opt-out that could apply.

## 2026-12-25: Wallet pass live updates are an instance switch, noticed by triggers, with digest tokens per download

Roadmap item 5.3, version 2 ([Live updates](WALLET_PASSES.md#live-updates)).
The roadmap answers this PR relies on: the plan for version 2 itself (the
PassKit web service with a per-pass digest token, APNs pushes when the time or
place changes or the ticket is cancelled or checked in, Google object patches)
and roadmap rules 1, 7 and 8 ("recommended option accepted by the owner",
2026-12-25). Choices made here, each the safest generic reading where the plan
was silent:

- **Off until a super admin turns it on** (`walletLiveUpdatesEnabled`,
  default false). Live updates make the server call Apple and Google and keep
  per-pass rows, which an operator has to allow (egress, the Google service
  account's API access); rule 1 says nothing changes until someone opts in.
  The organisation switch still applies on top: an organisation that turns
  wallet passes off stops getting updates too, and the web service stops
  answering for its passes (privacy first: nothing more goes to Google for
  them). Their QR codes keep scanning, and the door checks the ticket itself.
- **Only passes handed out while it is on update.** Older Apple passes have no
  web service and older Google ids carry a version digest, so patching them
  would need state Yuyu never kept.
- **A new random token per Apple download, stored only as a SHA-256 digest,
  newest ten valid.** Rule 7 asks for random tokens stored as digests. A
  digest cannot be put back into a rebuilt pass, so each download gets its own
  token, and the web service answers a device with the token that device sent.
  Keeping ten covers a guest who added the pass on several phones; older ones
  stop updating, never stop scanning.
- **Database triggers, not hooks, notice changes.** Cancellations delete the
  registration on several paths and check-ins use raw SQL, so a call in each
  path would miss some. One trigger function marks `WalletPass` rows due when a
  shown column changes; it writes only that table, catches its own errors and
  never fails the original write (as the registration status history trigger
  does). The source foreign keys are `ON DELETE SET NULL` so a deleted ticket
  is still delivered as cancelled, from a snapshot without guest details.
- **A digest decides what is delivered.** The worker rebuilds the pass and
  pushes only when a digest of what it shows (status included) changed, so
  spurious marks cost a query, not a notification.
- **Voided means no QR code.** A cancelled ticket and a used single-use ticket
  are voided in Apple Wallet and leave Google's active list (`INACTIVE`,
  `COMPLETED`), and their pass carries no QR value, matching the ticket page,
  which hides a used ticket's QR. Daily check-in keeps the pass active.
- **Push tokens are encrypted, not digested.** A push needs the token itself;
  it is AES-GCM under the instance key with a purpose prefix, and the
  registration goes when Apple reports the device gone.
- **No new dependency.** HTTP/2 to APNs uses `node:http2` with the pass type
  certificate as the client certificate (Wallet does not take token
  authentication); Google's access token and patches use `fetch` and the
  existing `jose`.
- **Personal data.** The three tables are registered as personal (delivery
  state linked to a registration): not exported, deleted when the
  registration is anonymised (with the group pass of its booking), and 30 days
  after the event ends.
- **Migration name.** The build plan reserved `20270203140000`, and the
  branch first used `20270204153140_wallet_pass_updates`, but CI requires a
  new migration to sort after every migration already on the base branch
  (`scripts/check-migration-order.mjs`), and `20270205020000_speaker_call`
  landed first, so it is `20270205153140_wallet_pass_updates`.

## 2026-12-25: Call for speakers, part 1: owners run it, proposals are locked per call, `REVIEW_PROPOSALS` is reserved

Roadmap item 4.4, first pull request (`feat/speaker-call`; [Call for
speakers](SPEAKER_CALL.md)). It relies on no open question directly; the
owner accepted the recommended options for the others (questions 1 to 10,
recommended option accepted by the owner, 2026-12-25), and question 5
(confirmed speakers get tickets outside capacity like crew) applies to part 3
and the speaker portal, not here. Choices made where the plan left room or
the code differed:

- **The whole data model ships now.** All seven tables, including
  `ProposalReview` and the `eventSpeakerId`/`eventSessionId` links, are in
  this migration so the review and decision PRs need no schema change; the
  unused columns are documented and empty.
- **Owners and admins only.** "Owners and admins run the call" maps to
  `events.manage` (custom roles holding it too); no co-organiser grant,
  including `EDIT_DETAILS` and `PUBLISH_AND_SCHEDULE`, reaches it, because a
  call collects people's personal data and emails them.
- **`REVIEW_PROPOSALS` is added but reserved.** The enum value, its
  catalogue mapping (`events.manage` covers it), its rollback note and its
  `docs/PERMISSIONS.md` row are here, but nothing can assign it until the
  review workspace exists: a reviewer-only collaborator would otherwise land
  on a dashboard with nothing to do. It is isolated like `JUDGE` from day
  one, so no organiser surface ever treats it as a grant.
- **Signed in or by email, nothing in between.** A signed-in speaker's
  proposal uses the account's email (a typed one is ignored) and is managed
  on the call page; a proposal sent signed out gets the `/proposal/:token`
  link, and only its digest is stored. A signed-in speaker also sees
  proposals sent to their *verified* address, which is the way back for a
  lost link without a new "send my link again" email kind.
- **The per-person limit counts the account and the address** and every
  status but a withdrawal, under the `SpeakerCall` row lock.
- **Withdrawing outlives the call; editing doesn't.** Edits need the call to
  be open; withdrawing a submitted proposal is allowed until a decision.
- **Formats in use are archived, not deleted,** and an open call keeps at
  least one; a call with proposals can't go back to a draft.
- **Account deletion removes the person's own proposals, as the export
  defines them:** those sent signed in, and those sent signed out to the
  account's *verified* address. An unverified address matches nothing, so an
  account holding an unverified copy of someone's address can't delete their
  proposals; this keeps deletion, export and "Your proposals" on one proof.
- **The receipt is essential mail** (`proposal-received`): the person just
  submitted, as rule 6 allows; it is the only email in part 1. Co-speakers'
  addresses are stored but never emailed yet.
- **The call page is never indexed.** It follows the event page's visibility
  but is `noindex`, since it is a working page for invited speakers rather
  than event content.
- **Migration name.** The build plan reserved `20270203020000` for this item,
  but CI requires a new migration to sort after every migration already on
  the base branch (`scripts/check-migration-order.mjs`), and
  `20270204100000_custom_roles`, `20270204120000_calendar_feeds` and
  `20270204120100_badge_print_runs` had landed first, so it is
  `20270205020000_speaker_call`.

Revisit when proposal review ships (make `REVIEW_PROPOSALS` assignable and
add the reviewer workspace), if organisers ask for co-organisers to run
calls (that would be a new grant, not a reuse of `EDIT_DETAILS`), or if a
lost-link email turns out to be needed.

## 2026-12-25: Bounces: enhanced status codes only, hard bounces never retried, rates per UTC day

Roadmap item 1.3, part 1 ([Bounce handling](EMAIL_BOUNCES.md)). Decisions it
relies on:

- **All three bounce sources are built; production's choice is the owner's
  configuration later** (open question 9, owner decision 2026-12-25). This
  part builds the SMTP source and the shared recorder the other two call.
- The remaining roadmap rules (hard bounce instance-wide with essential mail
  still attempted, three soft bounces in seven days suppress for seven days,
  complaints per organisation, a typed-in lookup, alerts at 0.3% complaints
  or 5% bounces in a day) are taken as written (recommended options accepted
  by the owner, 2026-12-25).

Choices made while building it, where the roadmap left them open:

- **Only the RFC 3463 enhanced status code decides**, in a reply to
  `RCPT TO` or `DATA`. A bare `550` is also how servers refuse spam and
  policy violations, and reading the reply's wording would be guesswork in
  every language and server; a false hard bounce silently stops someone's
  mail. A refusal without an enhanced code stays an ordinary failure. Hard:
  `5.1.1`, `5.1.2`, `5.1.3`, `5.1.6`, `5.1.10`, `5.2.1`; soft: `4.2.1`,
  `4.2.2`, `5.2.2` (mailbox full is temporary even when sent as 5xx).
- **A hard bounce finishes the message at once** (it used to be retried up to
  eight times over hours) and is kept failed with `Hard bounce (<code>)` only;
  the super-admin retry leaves it alone, and it counts in the broadcast's new
  `bouncedCount`, not `failedCount`. No per-message alert: a dead address is
  the recipient's problem, and the daily rate alert is the operational signal.
  Soft bounces are retried as before, also without per-message alerts.
- **Suppressed recipients count as skipped** on a broadcast, like opt-outs:
  nothing was sent to them.
- **Rates are hard bounces / sent and complaints / sent per UTC day**, where
  sent includes messages refused as a hard bounce (both reached a verdict).
  Soft bounces are shown but not in the rate. An alert needs at least 100
  emails in the day from that scope (the instance or one organisation), so a
  handful of emails cannot raise one; it fires once per scope and day, at
  level `error` so it reaches channels that leave out warnings. The two
  thresholds are instance settings (defaults 5% and 0.3%); the minimum is
  fixed.
- **Sent counts are tallied per worker batch** and written once at its end,
  never per message; a crash mid-batch loses a few counts (rates read
  slightly high), never mail.
- **The organiser's marker covers hard and active soft bounces only.**
  Complaints are about one organisation and already work like an
  unsubscribe (1.2 part 2 marks those); manual suppressions are an operator's
  decision about a person, not a fact about the address. The marker is
  instance-wide (a dead mailbox is dead for everyone) and says nothing else.
- **A super-admin can also suppress an address by hand** (`MANUAL`), for a
  person who asks the operator to stop all non-essential mail; removal of a
  bounce suppression forgets the address's soft bounces so the count starts
  over.
- **Suppressions are in the personal export and survive account deletion**,
  like opt-outs: they are about the mailbox, keyed by an HMAC.

Revisit if a provider is found that sends mailbox-specific refusals without
enhanced codes in volume, or if instances need per-organisation thresholds.

## 2026-12-25: The agent email template reference is generated where it lists code values and tested where it teaches

Roadmap item 8.1 ([agent reference](agents/email-templates.md)), built as the
roadmap describes it (the plan as accepted by the owner, open questions taking
the recommended option). Decisions this work relies on:

- **Generated tables, checked prose.** The kind, value, allowlist and limit
  tables are written by `npm run docs:agents` from `lib/emailTemplates`
  between `<!-- BEGIN:generated:… -->` markers, and
  `tests/unit/agent-email-template-guide.test.ts` fails when they differ, so
  the guide cannot drift from the catalogue. The prose rules are hand-written
  but each worked example (one per kind family, the layout, the complete
  invitation with and without `{{unsubscribeUrl}}`, and ten mistakes) carries a
  visible **Check:** line with the result it must get, and the test runs every
  one through `checkEmailTemplate` and renders the passing ones.
- **The allowlist moved to its own pure module.** The generator runs under
  plain Node, which cannot load `sanitize.ts` (`server-only`, the sanitiser
  libraries). `lib/emailTemplates/allowlist.ts` now holds the tag, attribute
  and `<meta name>` lists unchanged, `sanitize.ts` imports them, and the guide
  is built from the same values. The rendered subject length (240) became the
  named constant `RENDERED_SUBJECT_MAX` for the same reason. No behaviour
  changed; the existing template suites pass unchanged.
- **Scripts load the TypeScript directly.** `scripts/lib/load-typescript.mjs`
  uses Node's type stripping (Node 22.18+, as `brand:generate` already needs)
  with a resolve hook for extensionless relative imports and an empty
  `server-only`, as the unit tests do. No new dependency (no `tsx`), and the
  app build is unaffected.
- **A local checker, not a new endpoint.** `npm run email-template:check`
  runs the real check and the real renderer on a local file with sample values
  and sends nothing. An HTTP or MCP validator is left to roadmap 8.2, which
  plans a `validate_email_template` tool with its own authentication, scopes
  and rate limits.
- **Agents never make a template live.** The guide says an agent's output is a
  draft an owner or admin saves in the app; nothing here changes who may save
  templates.
- **Generic.** The guide and examples use the catalogue's sample organisation
  and `example.org` addresses only. No schema change, no new personal data, no
  new permission, email kind or route; nothing for the super-admin Adoption
  page to count.

## 2026-12-25: On-the-spot registration reuses the walk-in rules, keeps overrides with registration managers, and stores the door key as a digest

Roadmap item 5.1 ([Features](FEATURES.md#on-the-spot-registration)). Decisions this work relies on:

- **Walk-ins outside a group are individual events only** (recommended option accepted by the owner: the roadmap's "Not in v1: team events, children, offline walk-ins"). The entry mode settings refuse a team event, switching an event with walk-ins to team registration is refused, and Add walk-in and the door form register one person each, never children. Walk-ins need a connection: nothing is queued offline because places are counted under the `Event` row lock.
- **The stored entry mode is now the mode that applies, in a group or not.** `effectiveEntryMode` no longer forces `REGISTRATION_ONLY` outside a group. To keep every existing event unchanged, the migration resets walk-in settings that events kept after leaving a group (they were ignored until now), and joining, leaving or deleting a group resets them from now on (walk-ins in a group and outside one are different features, so neither carries over) and deletes any door registration link, so an old QR never works again when walk-ins are turned back on. Grouped events keep pass-scan walk-ins exactly as before; Add walk-in and the door link are for events outside a group only, and pass scans stay limited to grouped events.
- **Adding past capacity at the desk needs registration management, not just CHECK_IN** (owner decision of 2026-12-23 for walk-ins, kept here; the roadmap text said "override with the `CHECK_IN` grant"). The roadmap line contradicts the earlier owner rule that overrides change capacity and belong with registration managers, so the safer, existing rule wins: CHECK_IN staff add walk-ins while there is room; organisation `events.manage`/`guests.manage` holders and `MANAGE_REGISTRATIONS` collaborators may override, audited as `EVENT_WALK_IN_CAPACITY_OVERRIDE`; the PIN station follows `stationCanAdmitWalkIns` and `stationCanOverrideCapacity`. Revisit only on an explicit owner decision.
- **The door registration link is a digest-stored bearer key, shown once** (roadmap rule 7). 256 random bits in the `k` query parameter, stored as a SHA-256 hex digest in `EventDoorRegistration`; replacing it stops the old QR at once and turning walk-ins off deletes it. The organiser downloads the QR when it is made; a lost QR is replaced, never shown again. Only `events.manage` holders manage it, like the entry mode, because it lets anyone at the venue register after online registration closed. Unknown, malformed, replaced and turned-off keys, another event's key and an event that isn't live share one 404.
- **Door registrations are confirmed walk-ins, not checked in, whatever the privacy setting.** Making the door QR is the organiser's choice to admit whoever is at the door while places last, so the registration is confirmed (also on approval-required events) and the guest shows the ticket at the desk. It is marked `registeredAtDoor`, so undoing its check-in keeps it, unlike a desk walk-in, which exists only because of its check-in and is removed with it. It uses any free place, including places held for walk-ins, exactly like a pass walk-in.
- **The door form never shows another person's ticket and says nothing about an email address** (recommended option accepted by the owner, applying owner decision D1 of December 2026 to the door). The door QR is posted at the venue, so its key is in practice public. It registers guests only (no sign-in). Without an email, the new ticket is shown on screen. With an email, the ticket is only emailed and the answer is always "We've emailed your ticket": a new address, including one that belongs to an account (as at the desk, so someone at the door is never sent to an online form that may have closed), gets a new confirmed registration; an address that already holds a registration for the event gets nothing new and is sent its existing ticket (nothing for a declined one, at most one resend per address and event every 15 minutes), like the public guest form. Places are checked before the address, so "full" says nothing about it either. The accepted residual signal is D1's: a new registration takes a place while a repeated address does not. Desk staff, who may see the guest list anyway, are told plainly that the email is already registered.
- **Online registration respects the walk-in modes outside a group too.** A walk-in only event takes no online registration (an organiser can still add someone by hand), and in "Registration and walk-in" an online registration or manual add waits once the online share (capacity minus places held) is used, as staff confirmations already did.
- **No new email kind.** A walk-in with an email gets the existing `rsvp-confirmation` ticket email (essential); door registrations count as guest sign-ups for the outbox's spreading of a flooded event's mail.
- **The migration name sorts after the newest migration on the base branch** (`20270204150000_standalone_walk_ins`) rather than the reserved `20270203100000` prefix, because `scripts/check-migration-order.mjs` and roadmap rule 4 require new migrations to sort after existing ones.
- **Personal data** (registry, 2.1): `EventDoorRegistration` is not personal (a key digest and a time). Walk-ins are ordinary `RSVP` rows (`isWalkIn`, `registeredAtDoor` are flags), so the RSVP entry covers export, deletion, anonymising and retention; a walk-in without an email has a random `walkin:` attendee key.

## 2026-12-25: Sponsor portal part 1: contacts are not accounts, links expire, changes wait for approval, files stay private

Roadmap 2027 item 6.2, part 1 ([Sponsor portal](SPONSOR_PORTAL.md)): sponsor
contacts with a portal link, profile changes that wait for approval,
deliverables, the `MANAGE_SPONSORS` grant and emailing the share kit.

- **Sponsor leads are attendee-initiated only** (open question 6;
  recommended option accepted by the owner). Nothing in this part collects
  leads; the later `feat/sponsor-leads` part builds on that answer.
- **Contacts are people an organiser adds, not accounts.** A contact never
  signs in; the emailed link is the only credential, like crew and
  attendance links. Because a contact is not linked to an account, the
  personal export leaves contacts out and account deletion does nothing to
  them (the same answer as speaker profiles); the organiser removes a
  contact, and it goes with its sponsor or event. Revisit when the speaker
  portal (4.5) links verified accounts to profiles: sponsor contacts could
  then do the same.
- **Portal links stop 90 days after the event ends** (safest generic
  choice; the roadmap is silent). Bearer links that never expire are the
  riskier default, and the later sponsor report needs some weeks after the
  event. The event's status does not close the portal: organisers often
  collect logos before an event is published, and they can turn any link
  off at once.
- **A proposed change stores the logo only when a new one was sent.** The
  description and website are copied as a whole on approval; a null logo
  means "keep the current logo", so approving never undoes a logo an
  organiser changed meanwhile. **A newer proposal replaces a pending one by
  deleting it and creating a new row** under the sponsor row lock, so an
  organiser can only approve content they have seen (the old id answers
  "already reviewed or replaced"); approval itself is a compare-and-set
  from `PENDING`.
- **`MANAGE_SPONSORS` is a separate grant from `EDIT_DETAILS`.** Adding,
  editing and publishing sponsors on the page stays `EDIT_DETAILS`, as
  before; the portal (contacts, links, approvals, deliverables, share kit
  emails) needs `MANAGE_SPONSORS`, so an organiser can hand sponsor
  relations to someone without giving them the whole page. Approving a
  change does update the public sponsor profile; that is the point of the
  grant. Like `JUDGE` it is refused on a series (sponsors belong to one-off
  events) and is web-only: the mobile DTO enum is unchanged, and the mobile
  API drops the grant instead of failing to parse it.
- **Deliverable files are stored as sent, checked by their bytes, and only
  organisers download them.** Vector logos (SVG, EPS, AI) cannot go through
  the image re-encoding pipeline, so files are kept as uploaded in private
  storage with the type read from their first bytes (a short allow-list) and
  a cleaned name, and are only ever served as an attachment with a sandbox
  CSP and `nosniff` to `MANAGE_SPONSORS` holders. Contacts do not download
  files back (they see the name and size), which keeps the public surface
  to two Server Actions. The 5 MB cap follows the 6 MB Server Action body
  limit; raising it needs an upload route with its own size and origin
  checks.
- **Both emails are organiser-pressed and transactional.** The portal
  invitation goes to one contact; the share kit to a sponsor's few contacts.
  Neither is automatic or a bulk audience send, so neither is in
  `BULK_OUTBOX_KINDS`. Both are re-checked at delivery and dropped when they
  no longer apply. **Both are `essential` in the email categories**
  (`lib/email/categories.ts`; recommended option accepted by the owner). The
  invitation carries the contact's portal link, which they need. The share
  kit is business correspondence to a sponsor's own contacts, pressed by an
  organiser for one sponsor: it is not a message to an event's audience, so
  `event_messages` (opt-out per event, built for attendees) does not fit, and
  a contact who no longer wants it is removed by the organiser. Revisit if
  share kit emails ever become automatic or go to many sponsors at once. The
  kinds are listed in `OUTBOX_KINDS_ADDED_AFTER_1_1` (roadmap rule 5), not the
  1.0 list.

## 2026-12-25: Retention policies: off by default, 14 days' notice before any removal, the instance limit is a maximum for everyone

Roadmap item 2.3 ([Retention policies](RETENTION.md)). Decisions this
change relies on:

- **Off until an owner turns it on** (open question 10, **recommended option
  accepted by the owner**, 2026-12-25). New and existing organisations keep
  every guest's details until their owner chooses a period; nothing is
  backfilled. The instance limit and the audit log retention are off too.
- **Past registrations are anonymised, not deleted** (open question 3,
  **recommended option accepted by the owner**, 2026-12-25). Retention uses the
  registry's anonymise handlers, so counts, check-ins, status history and
  analytics stay correct.
- **Nothing is removed sooner than 14 days after the owners were told.** The
  roadmap asked for "one email 14 days before an event's first removal"; we
  made it a guarantee rather than a best effort: a part is removed only when
  it is due *and* its notice is 14 days old, and the date shown is the later
  of the two. "Told" means the email was delivered: the 14 days run from
  when the outbox handed the first owner's notice to the mail server, not
  from when it was queued, so an SMTP outage or a refused address delays
  removal instead of letting it happen unannounced. A notice still
  undelivered 14 days after it was queued is sent again. The one exception
  is an organisation with no owner who can receive email (every owner
  account deleted): nobody can be told, so the notice counts as delivered
  when it is recorded rather than the policy never applying. Turning a
  policy on for events that ended years ago therefore
  gives two weeks to download what is needed instead of an immediate,
  irreversible removal. The notice is one email per owner per organisation
  per day listing every newly affected event, group and series date, not one
  email per event, so an owner turning on a policy for hundreds of past
  events gets one message.
- **A policy change withdraws pending notices.** Any change to the
  organisation's policy, an event's period or the instance limit withdraws
  every notice that still has a part left to remove, including where an
  earlier part (answers, feedback text) was already removed, so the owners
  are told again under the new policy and the 14 days start again. Saving the
  same values again is not a change. Simpler and safer than tracking which
  notice announced which date; the cost is that repeated changes postpone
  removal, which errs towards keeping data a little longer rather than
  removing it without notice.
- **The instance limit is a maximum for every organisation.** The roadmap's
  "the longest any organisation may keep guests' personal details" is read
  literally: an organisation whose own policy is off is still capped. Owners
  see the limit in their settings, and the change follows the same 14-day
  notice.
- **Who may change what.** The organisation's policy is owner only (new
  catalogue permission `org.retention`, never grantable to a future custom
  role, because it removes data from every event). One event's shorter period
  is for owners and admins (`events.manage`), not co-organisers: shortening
  removes data sooner, and the owners are still told 14 days ahead. Grouped
  events follow their group's end and cannot set their own period, because
  bookings span the group's events.
- **Scope beyond one-off events.** Event groups (bookings, passes, group
  answers) and recurring-series dates (their registrations) are covered too,
  so a policy means what it says for every guest of the organisation. A
  series' invite list stays while the series exists.
- **Feedback free text is removed only on its own setting.** Anonymised
  feedback no longer names anyone, so its free text stays unless the owner
  chooses a period; email and phone answers to feedback go with the guests
  either way, because they would still identify someone.
- **Daily, in batches, one replica at a time.** The job rides the existing
  one-minute scheduler pass (no new process or cron), claims the day's run on
  its `OperationalHeartbeat` row, works 15 seconds per pass in 200-row
  transactions under the target's row lock, and hands over to the next pass
  until done. When nothing is configured a pass costs one read.
- **New outbox kind `retention-notice`** in the new
  `OUTBOX_KINDS_ADDED_AFTER_1_1` list (the same list roadmap item 1.2 adds; the
  two merge as one). Its category under 1.2 is `essential`: an owner notice
  about their own organisation's data, not organiser mail to an audience. It
  is an automatic send allowed by roadmap rule 6, because it goes to the
  organisation's owners only, never to an audience.

To revisit: a default period for new organisations needs a new owner
decision (open question 10's second option); per-event notices or a
different notice length would change `RETENTION_NOTICE_DAYS` and the
schedule rule in `lib/retention/policy.ts`.

## 2026-12-25: Volunteer shifts: an exact MANAGE_VOLUNTEERS grant, crew roster stays with the guest list, emails by hand only

Roadmap item 6.1 ([Volunteer shifts](VOLUNTEER_SHIFTS.md)). The roadmap rules
and its recommended answers were accepted by the owner on 2026-12-25
("recommended option accepted by the owner"); this item needed no open
question. Choices made here:

- **`MANAGE_VOLUNTEERS` is exact and covers shifts only.** It manages the
  shift board, assignments, shift check-in from the board, hours, the
  sign-up switch, shift emails and the hours CSV. It does not add, edit or
  remove crew members: that issues tickets, emails them, and can turn a
  guest's registration into a crew ticket (freeing a place), which are
  guest-list decisions, so Guests → Crew keeps `MANAGE_REGISTRATIONS`. Like
  every grant, `MANAGE_REGISTRATIONS` does not imply it either. Volunteer
  coordinators see crew names, emails and crew roles (to tell people apart
  and contact them) and food preferences only as grouped meal counts.
- **The desk's Crew shifts mode follows `CHECK_IN`**, the desk's own rule,
  so door staff can check crew in to shifts without being able to change the
  rota; the board's own check-in buttons follow `MANAGE_VOLUNTEERS`.
- **Shift emails may be sent by `MANAGE_VOLUNTEERS`** although emailing
  guests stays owner/admin only: both go only to the event's crew, carry no
  free text, are sent only when someone presses **Send shift schedule** or
  ticks **Email the crew on this shift** (rule 6: no automatic bulk sends),
  and share a 20-an-hour limit (`crewShiftEmail`). A change to the people
  needed, or to a shift that has ended, sends nothing.
- **Organisers may over-assign and double-book; crew may not.** The board
  warns (coverage "7 of 6", "Clash"), because organisers know when a short
  overlap is fine. Crew signing themselves up are refused when a shift is
  full or overlaps one of their shifts, under row locks, so concurrent
  sign-ups cannot exceed the places. Crew can withdraw only from shifts they
  signed up for, before they start; organiser assignments stay put.
- **Shift sign-up is off by default per event**
  (`Event.crewShiftSignupEnabled`), per rule 1.
- **Cancelled assignments are kept** (status `CANCELLED`) so the board shows
  who was taken off or withdrew; they never count. Reassigning revives the
  row with its times cleared. An organiser's removal is recorded
  (`removedByOrganiserAt`) and blocks signing back up from the crew ticket,
  so a self-service sign-up never undoes the organiser's decision.
- **Withdrawing does not need the sign-up switch.** Turning sign-up off
  stops new sign-ups only; crew can still drop a shift they chose, before it
  starts, as the help centre says.
- **Send shift schedule is deduplicated.** Crew whose schedule from an
  earlier press is still waiting in the outbox are skipped, and an event may
  send it 3 times an hour whoever presses, so several coordinators or a
  double click never email the crew twice.
- **Hours.** Recorded hours are the organiser's override, else check-in to
  check-out; a check-in without a check-out counts until the shift's
  scheduled end. Scheduled hours are shown beside them. Volunteer
  certificates with `{{hours}}` are left for later, as the roadmap says.
- **Cross-event safety in the database.** `CrewShiftAssignment` carries
  `eventId` in both composite foreign keys, so a shift and a crew member of
  different events can never be paired, beyond the application's scoping.
- **Web-only for now.** The mobile API leaves `MANAGE_VOLUNTEERS` out of
  `GET /me` and treats a grant made only of it as no organiser access, like
  `JUDGE`; shifts in the apps are a later mobile contract change.
- **Outbox kinds.** `crew-shift-schedule` (in `BULK_OUTBOX_KINDS`) and
  `crew-shift-change` fill `OUTBOX_KINDS_ADDED_AFTER_1_1` (rule 5; created
  empty by email preferences, item 1.2). Both are `event_messages`: an
  organiser sends them to the event's crew, so crew can unsubscribe like any
  event audience, and an opted-out crew member is dropped at delivery. Payloads hold ids and the address; the crew ticket link
  is read at delivery and never stored.

## 2026-12-25: Calendar feeds mirror the public pages, the personal feed is a digest-stored link, and a trigger owns SEQUENCE

Roadmap item 3.2 ([Features](FEATURES.md#calendar-feeds)). Decisions this work relies on:

- **The ticket links decision stands** (owner decision, roadmap open question 8): no feed, `.ics` file or Add-to-calendar link carries a ticket, check-in, certificate or other bearer link. Personal entries link to the public event page, and only while it is live; the ticket page's `.ics` is reached with the token the page already holds and links back to the event page, not the ticket. The confirmation email keeps its existing Google link and attached invite; the invite now uses the same stable UID (and, for an event, `SEQUENCE`) as the feeds, so a guest who also subscribes, or gets the confirmation again, sees one entry. Queued messages without an event keep the message-ID UID.
- **No switch; the feeds mirror what is already public** (assumption: the author's reading of roadmap rule 1; the owner has not yet confirmed this point). The organisation feed is exactly the organisation page's listing filter and the programme feed exactly what a signed-out visitor sees on the programme page, so publishing a feed shows nobody anything new and an organisation that never links to it sees no change. Invite-only events never have a programme feed, even for an invited guest, because a feed URL is shared and fetched anonymously. Online events say "Online" in public entries: the stored location can be a join link that the event page itself never shows.
- **The public addresses are rewritten by the proxy instead of being folders under `app/`.** `/cal/{token}.ics` as an `app/cal` folder would shadow the event pages of any organisation that already holds the slug `cal` (static routes win over `[orgSlug]/[eventSlug]`), and the `.ics` addresses under an organisation would otherwise get the page CSP, the page cache header (which replaces a route's own) and the page render bucket. The proxy matches the five patterns in `lib/calendarPaths.ts`, limits them with their own `calendarFeed` bucket (calendar services fetch many people's feeds from a few addresses) and rewrites them to `/api/calendar/*`. `cal` is now reserved for new organisations. Revisit only if Next gains per-route header control that wins over the proxy.
- **One personal feed link per account, stored as a SHA-256 digest and shown once** (roadmap rule 7). A lost link is replaced, never recovered; replacing or turning it off makes the old link 404 at once. Changing or resetting the password and **Sign out everywhere** also delete it in the same transaction as the account's other user-bound credentials, so a link made by someone who briefly had the account stops working after recovery. It is user-bound, so it needs no permission from the catalogue (1.1) and lists only `RSVP.userId` rows, never registrations matched by email. A feed shows confirmed registrations ending at most a month ago or later; cancelled events stay, marked cancelled, so subscribed calendars show the cancellation instead of silently dropping the entry; drafts and offline events drop out.
- **Personal data** (registry, 2.1): `PersonalCalendarFeed` is personal (user id, token digest, last read). Not exported (a credential digest; the feed only repeats registrations the export already holds), deleted with the account, not reached by anonymising, kept until turned off or replaced. `lastUsedAt` is written at most once an hour per feed so a calendar app polling every few minutes adds no write load.
- **A database trigger owns `Event.calendarSequence`**, like the registration status history trigger: events change through the dashboard form, publishing, the mobile and machine APIs and event groups, and a column every path has to remember would drift. The trigger adds 1 only when the start, end, location, online flag or status really changes (`IS DISTINCT FROM`, so a form saved unchanged keeps the number), overrides any direct write to the column, and reads no other row. Sessions and series dates have no sequence column: their UID is stable and subscribed calendars re-read the whole feed, so a delay still reaches them.
- **UIDs are built from the row id alone** (`yuyu-event-<id>`, `yuyu-instance-<id>`, `yuyu-session-<id>`), without the host name, so moving the instance to a new address does not duplicate every subscribed entry. Roadmap 4.1 reuses the session UID for starred sessions.
- **Responses are deterministic.** `DTSTAMP` is the row's creation time rather than the time of the request, so the same data always gives the same bytes and the strong `ETag` only changes when an entry does.

## 2026-12-25: Event structured data follows the indexing rule and shows only what the page shows

Roadmap item 3.1 ([Features](FEATURES.md#structured-data-for-search-engines)),
built as the roadmap describes it (the plan as accepted by the owner). Where
the plan was silent or the code differs, the safest generic choice was taken:

- **No new setting.** JSON-LD appears exactly where `shouldIndexPublicEvent`
  (plus a released website, or a published group) already lets search engines
  index the page, so the organiser's **Who can find it?** choice is the
  opt-in. An organisation whose events are unlisted sees no change.
- **Online events never expose their meeting link.** An online event's
  `location` field holds the meeting URL, which the public page never shows,
  so the `VirtualLocation` points at the event page instead.
- **No currency.** Offers say `price: 0` and no `priceCurrency`: Yuyu events
  are always free and the product has no currency to name.
- **Cancelled stays private.** The builder maps a cancelled event to
  `EventCancelled`, but cancelled events are not public pages today, so none
  is emitted; making cancelled pages public would be a separate decision.
- **Mixed attendance only for groups.** A Yuyu event is online or in person,
  never hybrid; a group page is mixed when it has both kinds of part.
- **Performers respect the page.** The event page lists published speakers
  only while its **Speakers** section is on; a session page lists the
  published speakers it shows.
- **Group sub-events are indexable events only.** The group page also lists
  hidden-link events, but their addresses never go into structured data;
  sub-events are capped at 100.
- **Series dates claim no location**, because a series has no venue or online
  setting of its own.
- **Offers match the page.** No offer is claimed when the page has no way to
  register: sign-ups closed, the event or series date over, a walk-in-only
  grouped event, a grouped event whose group page isn't published, or a group
  page with no event that takes registration. The description uses the About
  text only while the **About** section is on, else only the page's
  160-character meta description.
- **Group pages show "Online", not the meeting link.** The public group page
  listed each event's raw location, which for an online event is its meeting
  link; it now shows "Online" there, so the "never the meeting link" rule
  holds on every public page.
- **Bearer links are never included** (ticket, check-in, certificate, pass,
  manage), the same rule the owner confirmed for the machine API (open
  question 8, owner decision 2026-12-25).

Revisit if organisers ask to opt a listed event out of rich results (that
would be a per-event switch, not a change to these rules), or if Yuyu ever
gains hybrid events, public cancelled pages or a currency.

## 2026-12-25: Custom roles are owner-managed permission sets for members; presets only fill in invites

Roadmap item 6.3 (scope accepted by the owner with the roadmap). It relies on
no open question; the recommended options the owner accepted for the other
items (questions 1 to 10) do not touch it. Choices made while building it,
where the plan left room:

- **Who manages roles.** Creating, editing, archiving, restoring and
  assigning custom roles, and picking one for an invite link, need
  `members.roles`, which only the owner holds, plus a sign-in within 10
  minutes. Assigning a role changes someone's access like changing their
  role does, and that has always been owner-only. Admins can still invite
  plain members and remove members. Revisit only together with
  `members.roles` itself.
- **Members only, never above an admin.** A custom role applies to the
  Member role (a CHECK in the database as well as the core). Its holder has
  `org.view` plus the role's grantable permissions; `grantable: false` ids
  are refused on save and ignored if stored, and so are unknown ids, an
  archived role and a role of another organisation (`orgPermissionsFor`).
- **Every check moved to the catalogue.** All direct role checks became
  `hasOrgPermission`; `isOrgAdmin`, `hasRoleAtLeast`, `requireOrgRole` and
  `canCreateEvent` are gone, and the unit scan now fails if a direct role
  check enforces a permission. `customRole` is a required key of
  `OrgPermissionSubject`, so a membership loaded without its role is a type
  error, not a silent refusal. Where one check had guarded several things,
  each now asks for its own permission: creating events and series
  `events.create` (cloning also `events.manage`), a status change
  `events.publish`, broadcasts and attendance checks `guests.email`, CSV
  downloads `exports.attendees` (or the real grant), comparisons and report
  PDFs `analytics.view`. The built-in roles get the same answers as before;
  `tests/integration/permission-catalogue.db.test.ts` runs every probe for
  each grantable permission alone.
- **Organisation permissions over event grants.** `events.manage` stands in
  for every co-organiser grant on every event, as its catalogue description
  says; `guests.manage` for the guest grants (`MANAGE_REGISTRATIONS`,
  `MANAGE_INVITATIONS`, `CHECK_IN`). CSV downloads are not covered: they
  need `exports.attendees` or the real grant, so a guest manager doesn't
  silently gain bulk exports.
- **Publishing is a change of status.** `updateEvent` and series edits ask
  for `events.publish` only when the status changes, so a role that manages
  events but cannot publish can still edit a live event. Built-in roles are
  unaffected (admins hold both).
- **Archiving ends the role everywhere.** Holders go back to the plain
  Member role and pending invite links drop it, in one transaction; a
  restored role comes back with no holders. That keeps "who has what"
  visible on the Members page instead of hiding inactive assignments.
- **Stale edits are refused.** The editor sends the role's `updatedAt`; a
  newer save wins and the older one is refused, so the gain/lose diff the
  owner confirmed is the change that happens.
- **Invites follow the permission that made them.** Losing `members.invite`
  or `events.collaborators` (role edit, archive, reassignment) deletes the
  unused invites of that kind the person created; demoting an admin to a
  custom role that still invites keeps their member links.
- **A custom role removes only plain members**, so it never removes a peer
  who may hold as much access.
- **Display links follow `events.publish`.** The "Now and next" display link
  check, which still tested the owner or admin role when 4.3 landed (see that
  entry), now asks for `events.publish` like publishing does: owners and
  admins as before, plus custom roles that may publish events; a co-organiser
  grant never does. The wallet passes switch on Settings asks for
  `org.settings`, and its card shows only to holders.
- **Presets are templates.** `CollaboratorPreset` only fills in the
  co-organiser invite form; grants never link back to it, so editing or
  deleting a preset changes nobody's access. Presets are managed by
  `events.collaborators` holders (owners and admins).
- **Mobile.** No contract change: `eventPermissionsFor` takes the caller's
  permission set, so custom roles reach the same flags as the web.
- Personal data: `OrganisationRole` and `CollaboratorPreset` hold
  organiser-written labels, not data about a person. `Membership.customRoleId`
  is part of the membership: the personal export now lists the active custom
  role name per organisation, and it goes when the membership goes.

## 2026-12-25: Email preferences: one-click stops the event, enforcement at delivery, an encrypted token

Roadmap item 1.2, part 1 ([Email preferences](EMAIL_PREFERENCES.md)). None of
the ten open questions in the roadmap applies to this part (the owner's
2026-12-25 answers, recommended options accepted, concern later items). The
choices below were made while building it, where the roadmap left them open,
and are flagged for the owner in the pull request:

- **One-click unsubscribe stops the event the email is about**, not the whole
  organisation. A guest who leaves
  one event's emails keeps getting the next event they sign up for; the
  preferences page (part 2) offers the organisation-wide choice. Invitations
  follow the same rule as the other event messages, so the category stays
  one rule rather than one per kind.
- **Invitations to private events are `event_messages`**, not essential: they
  are sent by an organiser to a list, unsolicited, which is exactly the mail
  one-click unsubscribe exists for.
- **Cancellations and moves go out as an organiser-marked essential notice.**
  The roadmap's category table makes "event cancelled or moved" essential, and
  Yuyu has no system email for either: organisers announce them with a
  broadcast. So the confirmation step lets the organiser mark a broadcast as
  an essential notice (only for a cancellation or a change of date, time or
  venue). It is stored on `EventBroadcast.essentialNotice`, audited, shown on
  the confirmation step and in the history, and delivered as essential mail
  without unsubscribe headers or links. This follows the roadmap's table
  (owner-approved plan) rather than adding a new rule. The risk is an
  organiser marking ordinary news; the audit row records every use, and the
  help article tells guests what the mark is for.
- **Opted-out guests are left out of "Are you still coming?" when it is
  queued**, not only at delivery, so they never count as asked or remindable;
  the confirmation step and result say how many.
- **An invitation finds its event by id.** Slugs can change after an
  invitation is queued; an invitation whose event cannot be found is dropped
  rather than sent with an organisation-wide unsubscribe link.
- **Enforcement at delivery, not at enqueue**, as the roadmap says: an
  opt-out made while a large broadcast drains (at 20 emails a minute by
  default) stops the rest of it. A skipped broadcast recipient counts in
  `skippedCount`; other event messages are dropped like any message that no
  longer applies (neither sent nor failed).
- **The token is encrypted (AES-256-GCM), not only signed.** The roadmap asks
  for a signed token that reveals nothing; authenticated encryption gives
  both, so not even the organisation and event ids or the email key are
  readable. It is versioned (`u1.`) and never expires; no row is stored per
  email.
- **The email key keeps plus tags and dots.** The address is trimmed, NFC
  normalised and lower-cased only. Folding `name+tag@` or Gmail dots (as the
  rate limits do) would let one person's opt-out silence a different mailbox
  on providers that treat them as separate.
- **No audit row for an unsubscribe.** The actor is anonymous and the row
  would only tie an organisation to an email key.
- **The one-click limit is wide and survives a Redis outage** (120 a minute
  per address, counted in memory when Redis is down, in the route and in the
  proxy's global API bucket for this path), because mail providers post from
  shared servers and a refused unsubscribe is lost: providers do not retry.
  The token is the authorisation.
- **The personal export lists opt-outs of the verified address only**, since an
  unverified address may belong to someone else. Opt-outs survive account
  deletion (roadmap). In the personal data registry `EmailPreference` owns the
  `emailPreferences` export section, and account deletion does nothing to it
  (`action: "none"`).
- **`OUTBOX_KINDS_ADDED_AFTER_1_1` is created here, empty** (roadmap rule 5):
  this part adds no email kind, and later roadmap kinds go in it.

Revisit the one-click scope if mailbox providers start treating event-scoped
unsubscribes as ignored; changing it means organisation-wide tokens for some
kinds, not a migration.

## 2026-12-25: "Now and next" screen: tracks are the rooms, display links are owner/admin only

Roadmap item 4.3 ([Features](FEATURES.md#now-and-next-screen)). Choices
the plan left open or that the code forced:

- **`?room=` matches tracks.** The plan asks for `?track=` and `?room=`
  filters, but sessions have no room: in Yuyu a programme track *is* the
  room, stage or stream (the schedule editor and `/help` say so), and venue
  rooms are a separate, unlinked list on the venue section. Rather than add a
  session-to-room link (a schema and editor change outside this item, and
  one that 4.2's room mode may want to design), `?room=` matches a track's
  name and `?track=` its name or id, ignoring case; several values show every
  matching track. Revisit if sessions gain a real room.
- **Display links are for owners and admins only.** A display link shows the
  programme of an event that isn't public to anyone holding it, which is
  closer to setting an event Live (owners and admins) than to editing the
  programme. The notice is programme content, so `PUBLISH_AND_SCHEDULE`
  co-organisers may set it. The check still tests the role directly, so it is
  listed under `events.publish` in
  [Direct organisation role checks](PERMISSIONS.md#direct-organisation-role-checks)
  and moves to `hasOrgPermission` with custom roles (item 6.3).
- **Display links work only while the event is live**, whatever its privacy,
  and are shown once and stored as a SHA-256 digest (roadmap rule 7); a lost
  link is replaced, not recovered.
- **A session that runs over stays "now" until it really ends.** A live delay
  is how late a session finishes; the programme page keeps that session's
  own times and moves only later ones, but a venue screen would otherwise say
  nothing is on while the overrunning talk is still going.
- **One generic table** (`EventNowScreen`, created on first use) rather than
  columns on `Event`, so events that never use the screen carry nothing and
  the migration takes no lock on event rows beyond the foreign key.
- No other roadmap open question applies to this item (recommended option
  accepted by the owner for the rest). It sends no email, holds no personal
  data (`EventNowScreen` is registered as not personal in the
  [personal data registry](PERSONAL_DATA.md)) and adds no catalogue
  permission.

## 2026-12-25: Machine API reads without personal data come first, each behind its own scope

Roadmap 2027 item 7.1 widens the machine API ([API](API.md)). The first part
adds only reads that hold no personal data about registrants: series and
dates (`series:read`), the published programme (`programme:read`), teams
(`teams:read`) and feedback totals (`feedback:read`). The owner agreed that
non-personal reads may ship before the personal data registry (2.1) (owner
decision); reads that return personal data wait for their registry entries.
Choices made here, so they are not loosened by accident:

- **Machine API scopes stay separate from the organisation permission
  catalogue (1.1).** A scope limits what one credential can read; it is not a
  member permission. Creating and revoking credentials stays `api.manage`,
  which only the owner holds.
- **Ticket and other bearer links are never returned** by the machine API, not
  even behind a separate scope (open question 8; owner decision). Integrators
  that send their own messages link to Yuyu's pages instead.
- **Programme: Published entries only, public fields only.** The roadmap says
  "sessions and speakers"; the code keeps Draft and Hidden speakers who may
  not have agreed to be announced, so the API returns exactly what the public
  website can show (the organiser's Published switch, the public fields, the
  live programme times computed over published sessions), whatever the
  event's own status. Speaker profiles are personal data, but the organiser
  chose to publish them; this is the safest generic reading.
- **Teams: no members.** Name, status, size and the looking-for-members flag
  only. A member list joins people to teams and waits for the
  registration scopes of the next 7.1 part (`registrations:read`), which
  will go through the personal data registry.
- **Feedback: counts and numbers, never written answers.** Every question is
  listed with how many answered; choices get counts per option and
  typed-in or outdated values are folded into "Other" (as on the Analytics
  tab and the PDF report); numbers and numeric scales get average, lowest and
  highest; text, email, phone and date questions report the count only.
  Responses are never linked to a registration or certificate.
- **Events say whether they are grouped.** `Event` gains `registrationMode`
  and `eventGroup` (`{ id, role }` or `null`), so clients know a grouped event
  registers only through its pass and that registration writes will refuse
  it with `PASS_REQUIRED`. The fields are additive; a client that rejects
  unknown fields must accept them (spec version 1.1.0).
- **Rate limits per route, with a write floor.** `handleMachineApiRequest`
  takes the route's bucket (`apiRead`, or the so far unused `apiWrite`); any
  method other than `GET`/`HEAD` always counts against `apiWrite`, so a future
  write route cannot land in the larger read bucket by mistake.
- **A machine-readable contract like the mobile one.** `docs/api-v1.openapi.yaml`
  and `docs/api-v1-fixtures/` are checked against the routes' strict Zod
  schemas and the route files by `tests/unit/api-v1-contract.test.ts`.

Revisit only together with the personal data registry (2.1): a scope that
returns personal data needs its registry entry first.

## 2026-12-25: Wallet passes v1 are static, opt-in per organisation, and built without new dependencies

Roadmap item 5.3, version 1 ([Wallet passes](WALLET_PASSES.md)). The roadmap
answers this PR relies on are the plan itself (static first, live updates
later; credentials write-only and encrypted; confirmed tickets only; one pass
per child), accepted by the owner on 2026-12-25 with the rest of the roadmap
("recommended option accepted by the owner"). Choices made here:

- **Two switches: the instance's credentials and each organisation's
  opt-in.** A super-admin's Apple or Google Wallet credentials make that
  wallet possible on the instance; an organisation shows the buttons only
  after an owner or admin turns on `Organisation.walletPassesEnabled`
  (default off, `org.settings`). This follows roadmap rule 1 ("an
  organisation that never turns it on sees no change"), which the roadmap
  rules accepted by the owner on 2026-12-25 make binding; it is not a new
  open question. The flag is checked in `ticketWalletEligible`,
  `groupPassWalletContent` and the confirmation email
  (`getOrganisationWalletAvailability`).
- **No new dependency.** The detached CMS signature (`lib/wallet/cms.ts`) and
  the ZIP writer (`lib/wallet/zip.ts`) are small purpose-built modules on
  Node's `crypto` and `zlib`; the Google JWT uses the existing `jose`. Libraries
  such as `passkit-generator` pull in `node-forge` and a ZIP library for one
  shape of signature and archive. The unit suite checks the signature with
  OpenSSL (`openssl cms -verify`) where it is installed and with Node's
  `crypto.verify` everywhere.
- **Google passes travel inside the save JWT.** Yuyu makes no call to Google
  in version 1. Because Google keeps the first copy of an id, class and object
  ids end in a digest of what the pass shows (`passVersion`), so saving again
  after a change gives a new pass; version 2 replaces this with patching. Ids
  never contain the QR value.
- **What is encrypted.** The Apple certificates and key are one encrypted
  bundle (certificates are public, but keeping the set together means it is
  always replaced whole); the pass type ID, team ID, certificate expiry,
  issuer ID and service account address are plain because the settings page
  shows them. An encrypted key's passphrase is used once to read it and not
  kept.
- **Who gets a pass.** Confirmed ordinary tickets of events that aren't
  cancelled, not yet used at the door unless the event checks guests in each
  day; event-group passes with at least one confirmed place. Used tickets lose
  their QR on the ticket page, so they get no pass either.
- **Plain text buttons.** "Add to Apple Wallet" and "Save to Google Wallet"
  are ordinary buttons, not Apple's and Google's badge artwork, which comes
  with its own licence terms; an instance can restyle them later.
- **Scope kept out of version 1.** Wallet links in the event-group booking
  email (its pass links open the pass page, which has the buttons), the mobile
  API, and venue coordinates on event groups (a group pass uses its events'
  coordinates).

## 2026-12-25: Share kits are off by default, tracked through page visits, and not emailed yet

Roadmap item 3.4 ([Features](FEATURES.md#share-kits)). Decisions this work relies on:

- **Off by default; organisers turn kits on per event** (follows roadmap rule 1, "an organisation that never turns it on sees no change"; the default was not one of the owner-settled open questions, so the owner may revisit it). The guest "Share that you're going" panel follows the same switch and would otherwise appear on the ticket page of every confirmed guest of every public event with no organiser action. `EventPage.shareKitsEnabled` defaults to false, existing events included; the **Offer share kits** switch in Event page → Page & programme turns kits on, and the Share kit dialog points there while they are off.
- **Tracked through existing page visits, no new tracking.** Links carry `utm_source=speaker|sponsor&utm_medium=social&utm_campaign=sp-<id>|sn-<id>`, which page visits already count per day in `EventTrafficSource`. There is no click redirect, pixel or per-person counter. Guest links carry only `utm_source=attendee&utm_medium=social`, never a campaign, so a visit can never be tied to a registration.
- **Invite-only events get no kits**, matching the event link card, which also hides invite-only events: their page is not public, so a public image of them would reveal more than the page does. Unlisted public and approval-only events do get kits, because anyone with the link can see their page.
- **Guest cards use the ticket token to find the registration, and show the name only on request.** The roadmap allows an attendee card "never with the QR or, unless they choose, their name". A public guest route without a token would let anyone print any name on an event's card, so the guest card hangs off the existing ticket capability (`/api/ticket/:token/share-card`, private, `no-store`, `no-referrer`), like the ticket download. The image never contains the token or the QR code, and only a name the guest gave is shown (never one made from the email address).
- **No email yet** (owner decision: emailing kits waits for 4.5 and 6.2). Speakers and sponsors have no email address until the speaker portal and sponsor contacts exist. `shareKitEmailRecipient` in `lib/shareKits.ts` is the hook; a send added later must be organiser-pressed, never automatic (roadmap rule 6), and use a categorised outbox kind.
- **Backgrounds are a short fixed list** (ink, the event colour, light, the cover image under a scrim), stored as a string with a CHECK constraint rather than a Prisma enum, so adding one later needs no enum value the previous release cannot read. Text keeps at least 4.5:1 contrast on each.
- **The ticket links decision stands** (owner decision, roadmap open question 8): nothing in a kit, its post text or its link is a ticket, check-in, certificate or other bearer link.

Revisit the default only with the owner's agreement: turning kits on by default would show the guest panel on existing tickets without organiser action, so it would need either a separate opt-in for the guest panel or an explicit exception to roadmap rule 1. The switch already exists, so the change itself is a default change plus a migration for new rows.

## 2026-12-25: Personal data registry: every model classified, handlers take the client, deletion primitives ship unwired

Roadmap item 2.1 ([Personal data registry](PERSONAL_DATA.md)). `lib/personalData/registry.ts`
is typed over `Prisma.ModelName`, so a missing model fails TypeScript, and a
unit test reads the DMMF so a model added to the schema fails until it is
classified. The test also checks the claims it can: listed columns exist,
models that reference an account, registration, booking or pass are personal,
and every "cascade" or "set null" answer matches the real foreign key, so the
registry cannot silently drift from the schema. Handlers take the database
client as an argument and never import it: the registry is readable without a
database, and every handler runs in its caller's transaction. Handlers never
audit or check access; callers keep those.

The personal export and the event-group personal-data removal now load and
remove through the registry. Their behaviour is deliberately unchanged:
export format version 1 with the same sections, selects and caps; the group
removal still clears only guardian details, consent and answers, under the
same locks, with the same audit counts. Personal data the export leaves out
today (crew card details, "Looking for a team" listings, team requests) is
marked "not in the export yet" rather than silently missing; adding it is a
follow-up.

The anonymise handlers and `deleteForUser` ship now, tested on PostgreSQL,
but nothing calls them from a route or action: self-service account deletion
(2.2) and retention policies (2.3) will, with their own access checks,
grace period and audit. They rely on the recommended option the owner
accepted for open question 3 (**recommended option accepted by the owner**,
2026-12-25): past registrations are anonymised on account deletion, not
deleted, so counts and analytics stay correct. Anonymised names read
"Deleted person"; emails become `removed+<row id>@anonymised.invalid` (a
reserved domain that never receives mail, unique per row); an email- or
account-based dedupe key becomes `removed:<id>`, while pass and child keys
(ids only, required by CHECKs) stay; a parent's child registrations are
anonymised with it; feedback is detached, its email and phone answers are
deleted and its certificate stops working. Placeholder addresses are never
mailed: broadcast recipient lists skip them and outbox delivery drops any
message queued to one before it uses the send allowance.
The registry records today's behaviour for judge scores (deleted with the
account by cascade); keeping them as "Removed account", as 2.2 plans, needs a
schema change in that item. Revisit the classification whenever a table's
contents change, not only when one is added.

## 2026-12-25: Bulk badge printing prints in the browser, in batches, and keeps no file

Roadmap item 5.2, steps 2 to 4 (recommended option accepted by the owner;
check-in staff print badges, as the plan says). Choices this relies on:

- **Browser printing, not a server PDF.** The plan offered browser printing in
  chunks of 200 *or* a `pdf-lib` PDF built in a background job, stored
  privately and deleted after 24 hours. We built the first option, browser
  printing, only (the owner accepted the first, recommended option for open
  choices on 2026-12-25). A
  badge carries the guest's check-in QR (their ticket), so a server PDF would
  be a stored file of bearer values that needs private storage, a deletion
  job and a download link; printing in the browser keeps none of that, uses
  the exact renderer the desk already prints with (so a bulk badge and a desk
  badge always match), and still gives organisers a PDF through the browser's
  own **Save as PDF**. Revisit if organisers need unattended PDFs for a print
  shop that browsers cannot produce; the run record and batch endpoint would
  stay as they are.
- **Batches of 200, runs of at most 5,000.** One print window per 200 badges
  keeps the window responsive; one run takes at most 5,000 (25 batches) and
  the rest are next under **Not printed yet**, which continues the same sort.
- **QR values only per batch, only for the run's starter, only for 24
  hours.** The page lists names and states, never a QR value. Each batch fetches its
  badges with their QR values at the moment it prints; another person, even
  an owner, starts their own audited run (**Print again**) instead of reusing
  someone else's. Losing check-in access closes the run at once.
- **The run is the record.** `BadgePrint` (who, when, layout, sort, count) and
  `BadgePrintItem` (whose badge, at which place) are written when a run
  starts, which is the step that hands out QR values; the browser cannot tell
  whether the printer actually printed. One audit row per run
  (`BADGES_PRINTED`) with counts and filter names; batch fetches are rate
  limited rather than audited one by one. No ticket token is stored with a
  run.
- **"New since the last print run" is "not printed yet".** A registration in
  no run yet, rather than one created after the latest run's time, so a run
  that was capped or filtered never hides people who were left out of it.
  Badges printed one at a time at the desk are not recorded as runs.
- **Reprint keeps the people and order, not the paper.** **Print again** uses
  the earlier run's people in its order (and its sort), with the current
  design and the paper chosen now, leaving out anyone rejected since.
- **Permissions.** `canAccessEvent` with `CHECK_IN` (owners and admins, or the
  event grant), the same people who can already print one badge at a time;
  event grants sit outside the organisation catalogue (roadmap 1.1), so no new
  catalogue entry or `EventPermission` value is added.
- **Personal data.** `BadgePrint` is an actor link (the printer is cleared when
  their account is deleted); `BadgePrintItem` points at a registration and is
  kept with it when it is anonymised. Neither is in the personal export (an
  organiser's print record holding no name, answer or QR value); both live and
  go with their event ([Personal data](PERSONAL_DATA.md)).

## 2026-12-25: Shared badge designs are saved explicitly by check-in staff, with a version check

Roadmap item 5.2, step 1, as planned (recommended option accepted by the
owner): one `EventBadgeDesign` per event holds the badge designer's settings,
validated by Zod, and a design kept in a browser is offered for saving so
every desk prints one design. The implementation choices this relies on:

- **Who saves.** Anyone who can run the check-in desk (owners, admins and the
  `CHECK_IN` grant), because they are the people who already designed badges
  in their own browser; requiring admin would leave desks staffed by
  volunteers unable to fix a badge on the day. The PIN door station has no
  account, so it reads the shared design and never saves it. The check is
  `canAccessEvent` with `CHECK_IN` (owners and admins, or the event grant);
  event grants sit outside the organisation permission catalogue (roadmap
  1.1), so no new catalogue entry or `EventPermission` value is added here.
- **Explicit save, not autosave to the server.** The designer still saves to
  the browser as you go (it works offline and on every keystroke and drag);
  **Save for all desks** is a deliberate step, so half-finished edits never
  reach desks that are printing.
- **One design for everyone, newest wins.** A save names the shared version it
  was made on; a save on top of a newer version is refused and the person
  chooses **Use theirs** or **Save mine instead**. A desk that sees a newer
  shared version switches to it even over its own unsaved changes, and says
  so, because the goal is that desks never print different badges.
- **No personal data.** The design holds layout and organiser text only; the
  last saver is a nullable reference cleared when their account is deleted
  (`ON DELETE SET NULL`), with the history in the audit log. Until the
  personal data registry (roadmap 2.1) exists this is recorded here and in the
  pull request: nothing for the personal export, nothing for retention.
- **Not copied when an event is cloned**, because printed answers refer to the
  source event's registration form, which cloning does not copy either.

Revisit if organisers ask for several named designs per event (for example
one for speakers and one for attendees); that needs a design id on the print
run, which the bulk printing step (5.2, step 2) can add without changing this
table's meaning.

## 2026-12-25: Organisation permissions are a catalogue; self-escalating permissions are never grantable

Roadmap item 1.1 (scope accepted by the owner with the roadmap; it relies on
no open question). Organisation-level checks are named once in
`lib/permissionCatalogue.ts` and the built-in roles are permission sets that
reproduce the old rules exactly, so custom roles (6.3) become data. Choices
made while building it:

- The list is finer than the roadmap's example where today's rules already
  differ: inviting members, removing members and changing roles are three
  permissions (admins invite and remove members; only the owner changes
  roles or removes admins), managing co-organisers is its own permission,
  and `org.view` names what a plain member may do. `org.transferOwnership`
  is reserved for the account-deletion work (2.2); there is no screen yet.
- Not grantable to a future custom role: every owner-only permission
  (`org.delete`, `org.transferOwnership`, `members.roles`, `api.manage`)
  and `events.collaborators`, because a holder could invite themselves as a
  co-organiser with any grant. This is the safest reading of "no role
  escalates"; revisit only with a design that bounds what a delegated
  co-organiser manager may hand out.
- Call sites keep their helpers, which now wrap `hasOrgPermission`. The one
  exception is API access: it used the role-change helper
  (`canManageMembers`), so it now calls `canManageApiAccess` (same answer,
  owner only), keeping `api.manage` meaningful when the two diverge. Checks
  that still test the role directly are listed per permission in
  [Permissions](PERMISSIONS.md#organisation-permission-catalogue), and every
  such file in
  [Direct organisation role checks](PERMISSIONS.md#direct-organisation-role-checks),
  which a unit test keeps complete; they move to `hasOrgPermission` with
  custom roles.
- The overview's "Invite people" shortcut still uses `canManageMembers`
  (owner only) although admins may invite from the Members page. Changing
  it would change what admins see, and this item changes no behaviour, so it
  is recorded under `members.roles` and moves to `members.invite` with
  custom roles.
- `hasOrgPermission` returns a plain boolean, not a type predicate, so a
  refusal does not narrow the membership to "none" for the common
  "member sees it read-only" pattern.
- Where one helper guards more than its name says, its wrapper checks the
  stronger permission: `canCreateEvent` also guards editing, cloning and
  deleting events, so it checks `events.manage`, and a future role holding
  only `events.create` would be refused rather than allowed to delete.
- Target rules (nobody changes or removes the owner, an admin removes only
  members, invite links create members) stay next to their checks rather
  than becoming permissions.
- An unknown role value fails closed: it holds no permission.

## 2026-12-25: Event group forms are counted on the group, one count per booking request

Grouped events register only through the group's form, so their own
**Registration form** and **Where people stop** cards stayed empty. The group
form is counted with the event form's rules (question keys and fixed codes
only, no cookie, Do Not Track, owners and admins never counted, the same
super-admin switch) into its own tables (`EventGroupFormDailyStat`,
`EventGroupFormFieldDailyStat`) rather than spread over the group's events,
for the same reason as group page visits: one booking can cover several
events. **A booking request counts once**, however many people or events it
holds, and **"already registered" is counted apart from new bookings**, so
repeat requests never make the completion rate look higher than it is.
Every child's part of the form shares one "Children" entry, so the number of
children never becomes a separate question row. The tracking data is taken
off before the booking is checked, so counting can never block or change a
registration. Revisit if organisers ask for per-event form numbers; that
would need a new counter, not a split of this one.

## 2026-12-24: Organisation email templates use a small purpose-built template language

Organisations can redesign the emails Yuyu sends for them ([Email templates](EMAIL_TEMPLATES.md)).
We did not adopt Handlebars or MJML: Handlebars helpers and partials are far
more than an email needs and make it harder to prove where a value lands, and
MJML would add a build step and a dependency for a feature that mostly takes
pasted HTML. Instead `{{value}}`, `{{#if}}`/`{{#unless}}`/`{{else}}` are parsed
by a small pure module, the value's declared type (not the brace count) decides
escaping, and the sanitised HTML is parsed again to check where every value
sits, so a private link can only be a whole link or visible text. Templates
are stored sanitised, rechecked at every send, and any failure falls back to
the built-in email rather than failing delivery. One layout plus per-kind
content means one change restyles every email, while an uploaded full
document opts out of the layout. Kinds are strings, not an enum, so new kinds
need no migration the previous release cannot read.

## 2026-12-24: Event group pages count visits, and a group booking is one sign-up

A grouped event registers only through its group page, so without counting
that page organisers could not see which posts or posters bring group
sign-ups. The group page is counted with the same rules as event pages
(daily totals, no cookie, daily salt, Do Not Track, owners and admins never
counted, the same super-admin switch), into its own tables
(`EventGroupPageDailyStat`, `EventGroupTrafficSource`) rather than spread
over the group's events, because one booking can cover several events and
splitting it would double-count. **A booking counts as one sign-up**, however
many people or events it holds: the question is which link brought someone
to register, and a parent registering their children made one decision. The
UI says "Bookings" for the group card. Organisation analytics adds a group's
page when any of its events started in the period, so a group is never
counted without an event in the period. Revisit if organisers ask for
people rather than bookings; that would need a second counter, not a change
to this one.
## 2026-12-24: Registration status history is written by a database trigger, without foreign keys

Organisers asked how many people cancelled, when, and how the waitlist and
approvals moved. Cancellations delete the registration and the automatic
waitlist promotion is not audited, so none of that was recorded. The history
(`RsvpStatusChange`, docs/ARCHITECTURE.md "Registration status history") is
written by an `AFTER` row trigger on `RSVP` rather than by application code,
because a dozen code paths (and raw SQL) create, move and delete
registrations, and a trigger cannot be forgotten by the next one. The
application only names a reason per transaction (`set_config`, transaction-
local); a path that does not is still recorded, as `unknown`. Reasons are
text with a CHECK, not an enum, so adding one never needs an enum rollback
note.

The trigger must never fail or slow a registration: unchanged statuses and
cascaded deletes are skipped before any write, and the insert runs in an
exception block that only logs a warning (each recorded change costs a
subtransaction; no path changes more than a family or team at once). The
table deliberately has **no foreign keys**: a key check takes `FOR KEY SHARE`
on the `Event` row, which a decline (it does not lock the event first) would
then wait for behind a booking's `FOR UPDATE`, and could deadlock with a
cancellation promoting the same person. Retention is two cleanup triggers on
`Event` and `EventInstance` instead, so history still goes with its event.
The `AuditEvent` rows (`RSVP_CANCELLED` without an event id, the `DB_RSVP_*`
fallback rows) are unchanged. Revisit if the history must outlive the event
(it would then need its own retention rule and privacy note) or if a bulk
path starts changing thousands of registrations in one transaction (move the
writer to a statement-level trigger with transition tables).
## 2026-12-24: Broadcast reach: delivery counts, utm tags on own links only, no tracking pixels

**Decision.** Each organiser broadcast keeps three counts on `EventBroadcast`
(`deliveredCount`, `failedCount`, `skippedCount`). The outbox worker adds to
exactly one of them in the transaction that finishes a recipient's message,
and only when its claim-checked update or delete changed the row, so a retry,
a second replica or a claim lost to stale-claim recovery never counts twice;
the super-admin retry takes a requeued failure back out. To show what an email
brought, a sent broadcast's links to the event page and programme (and the
event-page fallback of `{{ticketLink}}`) carry
`utm_source=yuyu&utm_medium=email&utm_campaign=b-<broadcast id>`, and the
existing page-visit sources do the counting.

**Never.** No open pixel, no click redirect, no per-recipient tracking. No
utm values on ticket, pass, feedback, certificate, manage or any other
capability link (analytics values must never travel with a secret, and those
pages are not counted anyway), none on links the organiser typed into the
message or to other sites, and none in test sends.

**Why.** Organisers asked whether their emails arrived and whether they
worked. Outbox rows are deleted after 30 days and dropped recipients are
deleted at once, so only durable counts can answer the first. Opens are not
measured: pixels track people, and Apple Mail Privacy Protection makes them
meaningless anyway. The visit counts are daily totals per campaign, so a
sign-up is never tied to a recipient.

**Revisit** only with a consented, per-recipient model and a retention policy,
or if a bulk kind other than `event-broadcast` gains a broadcast row (it would
need the same finish-and-count path, and must stay out of
`OUTBOX_KINDS_ADDED_AFTER_1_0` unless that requeue also reverses the count).
## 2026-12-24: Registration form use is counted first-party, as daily totals, without answers

Organisers asked how many people start the registration form and leave
without registering, and where. Yuyu counts this itself, next to page
visits, instead of using an outside analytics service: browser tabs (not
people) that open the form, start it, are asked to fix an answer, send it,
or leave it, and per question only the last and the furthest question
touched by those who left and the questions that needed a fix. No answer,
keystroke, timing, page address, cookie or identifier is collected, not even
a daily-salted hash: each step is sent once per tab in `sessionStorage`, and
the server-side steps are counted in `POST /api/rsvp` only for requests the
event page's form marked. The page-visits switch, Do Not Track / Global
Privacy Control and the organiser rule apply; team join links and series
dates are not tracked. Per-person session replay and saved partial answers
("resume your registration") were rejected: they would store personal data
nobody chose to send, and would need consent and a retention policy first.
Revisit only with both.
## 2026-12-24: Organisation analytics leave crew out, read periods two ways, and use the events' time zone

Organisation analytics gained custom periods, comparisons and event and
people filters (`lib/orgAnalytics/*`). Four choices were made on purpose:

- **Crew are left out of every number by default**, with a `crew=include`
  filter. Before, "Going" included crew while fill and repeat attendance did
  not, so the cards disagreed. Crew are the organiser's own team, so leaving
  them out is the honest default; the page says so under the key numbers.
  Existing totals drop by the number of crew tickets. Repeat attendance
  always leaves crew out.
- **Two readings of a period** (`basis`):

  | Metric | `held` (default): events held in the period | `activity`: activity in the period |
  | --- | --- | --- |
  | Events | Events and series dates that started in it | Events with a registration made or a check-in in it |
  | Registrations, going | All registrations of those events, whenever made | Registrations made in it, at any event (coming ones too) |
  | Checked in | Confirmed and checked in at those events | Check-ins in it (the earliest day for per-day check-in) |
  | Turnout, no-shows, fill | At finished events; fill per event | Not shown: a mixed cohort would mislead |
  | Feedback | Responses to those events, and the rate vs checked in | Responses submitted in it; no rate |
  | Repeat, new vs returning, timing | Registrations of those events | Registrations made in it |

  Event-date and registration-date reports answer different questions
  ("how did our events do" vs "how busy were we"), and mixing them in one
  number made neither trustworthy.
- **The default zone is the organisation's most common event zone**, with
  a `tz` override written to links only when it differs. UTC (the old
  behaviour) put evening events on the wrong day for most organisations;
  the viewer's browser zone would give two admins different numbers for the
  same link. Page visits stay in UTC days because they are stored that way.
- **No pre-aggregated rollup table and no date-picker library.** Live SQL
  aggregation over the capped row set (2,000 events and 2,000 series dates),
  with indexes, one REPEATABLE READ snapshot and an 8-second statement
  timeout, fits self-hosted scale and honours any people filter; a rollup
  could not. Native date inputs are accessible and localised without a new
  dependency. Saved personal views (a nullable `SavedView.eventId` and a new
  surface value) are left for a later change; built-in presets and Copy link
  cover the need without a migration.

Revisit the rollup only if a tab's p95 exceeds about 1.5 s on real data.
Waitlist-to-place conversion and cancellations are not shown because the
data does not record them; do not ship a proxy labelled as conversion.

## 2026-12-24: Page visits are counted first-party, without cookies, as daily totals

Organisers asked how people find their events. Yuyu counts visits to public
event pages itself instead of embedding a third-party analytics script: no
cookie, no stored IP address or user agent, only daily totals per event, and
a visitor recognised for one day only (a HyperLogLog over hashes with a daily
salt that never reaches PostgreSQL). Do Not Track and Global Privacy Control
are honoured, organisers previewing their own page are not counted, and the
super-admin can turn counting off (it is on by default, and the built-in
privacy policy describes it). Third-party analytics scripts stay out: they
would need a looser Content-Security-Policy and would see ticket and
invitation pages' URLs. Revisit only if organisers need per-visit detail,
which would need consent and a retention policy first.

## 2026-12-23: Yuyu is licensed under AGPL-3.0-only

**Decision.** The owner licensed Yuyu under the GNU Affero General Public
License, version 3 only (SPDX `AGPL-3.0-only`), copyright "Copyright (C) 2026
Abhiram". The unmodified licence text is `LICENSE`; `package.json`, the Docker
image labels (`org.opencontainers.image.licenses`) and the Helm chart
annotation carry the identifier. Source files get no per-file headers. The
version stays 0.1.0, and outside contributions are still not accepted
(`CONTRIBUTING.md`).

To meet section 13 (users of a network service must be offered its
corresponding source), every public page and the dashboard offer a **Source code** link: the site
footer, the event footer and the dashboard account menu. It points to
`SOURCE_CODE_URL`, a runtime server variable read by the root layout
(`lib/openSource.ts`), defaulting to the official repository. An operator who
runs a modified version sets it to their own source; a production server
refuses to start with a value that is not an absolute `https://` URL. It is
deliberately not a `NEXT_PUBLIC_` variable, so changing it needs no rebuild.

**Why.** The AGPL keeps Yuyu free for communities that self-host it and
makes hosted, modified copies share their changes with the people who use
them.

**Revisit when** the owner chooses another licence, or contributions from
outside the core team are accepted (then decide whether a contributor
agreement is needed).

## 2027-01-03: Outbox takes turns between organisations; guest sign-up mail is bounded

**Decision.** The send rate stays as decided below (20 a minute by default,
not raised). Instead, who gets the rate is shared out:

- Account access email still goes first (entry below). All other email takes
  turns between organisations (`OutboxMessage.organisationId`, recorded by the
  enqueue helpers in `lib/outbox.ts`; rows without one, such as decline
  notices and rows queued before this change, form one group): each
  organisation's oldest due message, then each one's second, and so on.
  Within a turn, the organisation served least recently goes first
  (`DeliveryTurn`), so with more organisations than one batch holds every one
  is still reached within a few batches.
- Within one organisation the tiers still hold: transactional email, then
  guests' own sign-up confirmations (`guestInitiated`, a registration with no
  account that an organiser did not add), then bulk kinds.
- Past 300 guests' own sign-ups (`RSVP.guestSelfSignUp`) on one event in an
  hour, their confirmations are spread out at that pace, never later than
  30 minutes before the event starts. The form says the ticket email may
  take a while (guests get their ticket only by email) and a warning alert
  is raised.
  Organiser adds, imports, pass and crew registrations do not count.
- Sign-up limits count per mailbox (`+tag` and Gmail dots ignored) and add
  1,000 guest sign-ups a day per client address, with its own message and
  `Retry-After`.
- Webhook deliveries take turns between organisations too, and run on their
  own timer beside the email drain.

Guest registration stays without an address confirmation step (owner
decision D1, option C): a double opt-in would change the sign-up experience
and capacity rules for every event.

**Why.** The 2026-12-23 audit (Y-04) showed that anonymous sign-ups to any
public event, 100 a minute per client address, queue confirmations five times
faster than the instance sends, and every organisation's tickets waited behind
them for hours. Raising the rate is not an option (see the 2026-11-03 entry).

**Revisit when** a per-event "confirm your email before the ticket is sent"
option is built (then guest confirmations could become a single short fixed
text), or the rate becomes high enough that one tenant can no longer fill it.

## 2026-12-23: Only pre-message SMTP failures skip the retry count; account email first

**Decision.** This narrows the "no attempt used" rule of the 2026-12-22 entry
below. A failure that certainly happened before the message was handed over
(login `EAUTH`, a connection never opened, a refused greeting or hello, a
connect/greeting/TLS timeout, or the transport being unavailable;
`isSmtpErrorBeforeMessage` in `lib/email/sendRate.ts`) still returns the
message without using an attempt and pauses the pass. A reset, timeout or 421
while the message was being sent still pauses the pass but uses one attempt
with the normal backoff. Separately, the outbox claims account access kinds
(`ACCOUNT_OUTBOX_KINDS`: password reset, email verification, collaborator
invitations) before other transactional kinds, which stay before bulk.

**Why.** Nodemailer reports socket errors against the connection, not the
SMTP phase, so "reset during DATA" and "reset before MAIL FROM" look alike. Free
requeues let a message that itself breaks the connection stay first in line
every pass and stall the queue, and a message the server accepted before its
reply was lost was resent every pass without limit. Account email expires
within the hour and a full venue registering at once (100 sign-ups a minute
per address, a limit the owner needs) queues many confirmations.

**Revisit when** the mail library reports the SMTP phase of socket errors, or
a provider's per-message 421 needs gentler handling than the normal backoff.

## 2026-12-30: Door station undo, wrong-PIN lock and offline replays

- **The station undoes only its own check-ins of the last 10 minutes.** Anyone with the PIN can use the station, so it must not take back check-ins made by staff, the app or offline devices, or delete walk-in registrations it did not add. "Its own" means made at a door station (`source = venue-station`): `CheckInEvent` has no device column and the Android station sends no extra field with `undo`, so binding to one device would need a migration or a contract change. Ten minutes covers a volunteer noticing a mistake; older ones go to the signed-in desk, which keeps its unrestricted undo. List and room check-ins at the station follow the same rule. A walk-in keeps its registration unless a station added it in the same window.
- **Known requesters are exempt from the event-wide wrong-PIN lock, not from guessing limits.** The per-address cap went from 20 to 10 an hour, so strangers need five addresses to lock a station (5 an hour was tried first, but would let a few typos by volunteers setting up on shared venue Wi-Fi block new devices, including the Android station mode, which gets neither exemption). A device whose signed proof (even expired, same event and PIN version) shows it opened the station before, and a signed-in account with the event's `CHECK_IN` access, get their own 10-an-hour allowance instead of the address and event limits; the station cookie now lives 30 days past the proof so the browser still sends it. The PIN is still required, and a new PIN forgets every device.
- **The station page no longer 404s.** Without a valid proof every address under an organisation shows the same PIN form, so the page reveals no more than the unlock API (which already answered alike) about which events exist or have a station.
- **Offline replays compare with the latest undo instead of storing mutation ids.** Storing processed `clientMutationId`s would need a table (a migration). The door log already records every undo (`CheckInEvent` `CHECK_IN_UNDONE`, per day where it applies), so a queued check-in scanned before a later undo of the same person and day is refused as an ordinary `failed` item, which every client already shows and keeps. Such an item is also settled (in `completedMutationIds`), so the web desk drops it and shows the reason instead of keeping it queued; the mobile route leaves it out of the completed list, so the apps keep it with its reason as before. The device's clock decides the scan time, as for the operating-window check, so the comparison is only as good as that clock: a clock a few minutes fast can let a replay through that was scanned just before an undo, and a slow one can refuse a real scan made just after an undo (the guest is then checked in again by hand).

## 2026-12-22: Outbox send rate is a setting; one pooled SMTP login per pass

**Decision.** The outbox sends at most a configured number of emails per clock
minute, counted across every replica and scheduler: Super admin → Settings →
SMTP → **Sending rate**, else `EMAIL_SEND_RATE_PER_MINUTE`, else **20** (the
rate from the 2026-11-03 decision below, which stays the default). The range is
1 to 600. Each pass (`drainOutbox` in `lib/outboxWorker.ts`):

- reuses one pooled SMTP connection, so one login per pass instead of one per
  email (`withPooledEmailTransport` in `lib/email/transporter.ts`); SMTP
  settings are still read fresh at the start of every pass;
- spaces sends evenly over the minute, but never slower than one a second
  (`sendSpacingMs`), so low rates still send their allowance in a short pass;
- draws each send from one per-minute allowance counted in Redis
  (`yuyu:outbox:sent:<minute>`), shared by all replicas, the in-process worker,
  `POST /api/internal/outbox` and the super-admin **Deliver now** action. If
  Redis can't be reached mid-pass, that process falls back to at most 20 a
  minute for the rest of the pass, so a Redis outage never stops password
  resets and never sends faster than the old rate per process. Without
  `REDIS_URL` (development, one process) the allowance is local;
- stops at the first SMTP login or connection failure (`EAUTH`,
  `ECONNECTION`, timeouts, TLS, DNS, or a 421/454 reply), returns that message
  to the queue without using an attempt, and leaves the rest of the queue for
  the next pass, with one "Email delivery paused" warning alert;
- still ends after 40 seconds, and still claims transactional email before
  `BULK_OUTBOX_KINDS`.

At 240 a minute (4 a second), 3,000 emails drain in about 19 one-minute passes
(160 a pass, limited by the 40-second budget), under 25 minutes
(`tests/unit/outbox-worker.test.ts`).

**Why.** The 2026-11-03 lockout came from one SMTP login per email. With one
login per pass and a hard per-minute cap shared by replicas, an operator on a
provider that allows more can safely raise the rate, and Gmail/Workspace
instances keep the default. Nothing in the code is specific to a provider.

**Revisit if** a provider limits connections per hour rather than messages
per minute, or if one pass needs to send more than about 400 emails (40
seconds at the top of the range), which would need a longer pass or a
dedicated sender process.

## 2026-11-03: Outbox sends one batch of 20 emails per minute

**Decision.** Each outbox scheduler pass sends a single batch of up to 20
emails (`OUTBOX_DRAIN_BATCH = 20`, `OUTBOX_DRAIN_MAX_BATCHES = 1` in
`lib/outboxWorker.ts`), about 20 a minute per scheduler. Transactional email
(sign-in, verification, password reset, tickets, team and submission emails)
is still claimed before bulk sends within each batch, and a batch in which
every send fails still ends the pass.

**Context.** The 2026-10-27 release (`bc3171b`, "release gate fixes") changed
the drain to batches of 50, repeated for up to 40 seconds per pass, so a
10,000-recipient send would not sit in the queue for hours. Every email builds
its own nodemailer transport (`lib/email/transporter.ts`, deliberately
uncached so SMTP settings apply on the next send), so every email is its own
SMTP connection and login. After the release, a broadcast to about 200 guests
through Google Workspace (`smtp.gmail.com`) made about 200 logins in a few
seconds, and Gmail refused them with
`EAUTH 454-4.7.0 Too many login attempts, please try again later`. The rest of
the batch kept retrying, which prolonged the lockout, and the alert webhook
posted one "Email delivery failed; will retry" warning per message. Before the
release, at 20 a minute, the same broadcasts were delivered in full.

**Why this option.** This instance sends at low volume, and a 200-guest
broadcast arriving over about 10 minutes is acceptable. Restoring the known
good rate was the smallest, lowest-risk fix. The 2,000-messages-a-day
Workspace sending limit was not the cause.

**Not done (yet).** Reusing one pooled SMTP connection per pass (with a short
send-rate cap) and stopping a batch at the first login or connection error
would let the queue drain faster without extra logins. Revisit that before
raising the drain rate again, or if broadcasts grow to thousands of
recipients; at that size, also consider Google's SMTP relay
(`smtp-relay.gmail.com`) or a dedicated sending provider.
