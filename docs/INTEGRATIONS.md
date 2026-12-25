# Integrations: Google Sheets and Notion sync

[Documentation index](README.md) · [Roadmap 7.2](ROADMAP_2027.md#72-google-sheets-and-notion-sync--xl) · [Help article](../content/help/developers/integrations.mdx)

Design contract for **Settings → Integrations**: an organisation connects an
outside account and keeps a copy of an event's registrations there, one row
(or Notion page) per registration. This page describes the framework that
every provider shares, then the [Google Sheets](#google-sheets) adapter. The
Notion adapter is a separate pull request (`feat/sync-notion`); until it
ships, and while a provider is not set up on the instance, its service shows
**Not available on this server** and no connection to it can be made.

## Who can use it

- Organisation owners and admins: the catalogue permission
  `integrations.manage` ([Permissions](PERMISSIONS.md)). Members and
  co-organisers never qualify, whatever event grants they hold. The page is
  `/dashboard/:orgSlug/settings/integrations`, behind the Settings layout's
  `guardOrgRole(ADMIN)`.
- Starting a sync and adding columns to one need a sign-in within the last
  10 minutes (`hasRecentAuthentication`), because they decide which personal
  data leaves Yuyu. Resync, removing columns, stopping a sync and
  disconnecting do not.
- Every change shares the `integrationManage` rate limit (30 per minute per
  member and address).

## Data model

| Model | Holds |
| --- | --- |
| `IntegrationConnection` | Organisation, provider (`GOOGLE_SHEETS`, `NOTION`), account label, encrypted credentials and their expiry, granted scopes, who connected it, status (`ACTIVE`, `NEEDS_RECONNECT`), last error, a rate-limit back-off and a refresh lease. Up to 10 per organisation |
| `IntegrationSync` | One event copied to one target through one connection: target id, label and link, the chosen column keys, status (`ACTIVE`, `ERROR`), Resync flag, last sync, last error, failure count, next attempt and the worker lease. Up to 3 per event and 50 per organisation |
| `IntegrationSyncRow` | Which outside row holds each registration: `rsvpId` (ON DELETE SET NULL), the provider's row id, and `dirty` with `version`. No personal values |
| `IntegrationQuotaWindow` | Requests made this minute per provider and per connection |

Deleting an event deletes its syncs; deleting a connection deletes its syncs
and their row maps. Neither touches what was copied outside.

## Credentials

Credentials (`accessToken`, optional `refreshToken`, `expiresAt` and
provider-specific `extra` values) are validated with a strict schema and
stored as AES-256-GCM ciphertext under a key derived from
`MFA_ENCRYPTION_KEY` with the HKDF label `yuyu-org-integration-credentials-v1`
(`lib/integrations/credentials.ts`). The organisation id is the associated
data, so a ciphertext copied into another organisation's row does not
decrypt. They are write-only: never selected by a read model, sent to the
browser, logged, audited or shown in an error. A connection whose credentials
no longer decrypt (a new `MFA_ENCRYPTION_KEY`) turns `NEEDS_RECONNECT`.

Provider pull requests save a connection only through
`saveIntegrationConnection` (`lib/integrations/connections.ts`), after their
OAuth callback or token form has checked `integrations.manage`, a recent
sign-in and the OAuth `state` itself. Reconnecting passes
`replaceConnectionId` and keeps the connection's syncs.

## Columns

The organiser ticks every column; nothing is ticked by default
(`lib/integrations/columns.ts`):

| Key | Header | Value |
| --- | --- | --- |
| `name` | Name | Account name, else the registered name |
| `email` | Email | Account email, else the registered email |
| `status` | Status | Confirmed, Waitlisted, Pending approval, Declined, or Crew |
| `registeredAt` | Registered at | ISO 8601 in the event's time zone, with its offset |
| `checkedInAt` | Checked in at | The same, or empty |
| `team`, `teamRole` | Team, Team role | Team events only: the team name; Leader, Member or Solo |
| `answer:<fieldId>` | The question's label | The registration answer as text (Yes/No, numbers, `YYYY-MM-DD` dates) |

Never a column, whatever a request asks for: ticket, check-in, certificate,
pass, manage or invitation links and tokens, user ids, guardian details,
attendance notes and feedback. Values are plain text without control
characters, at most 2,000 characters, and adapters write them literally,
never as formulas. Columns are stored in the event's display order. A
question deleted later keeps a "Removed question" header with empty cells
until the columns are edited, so other columns do not shift.

## What triggers a sync

- **Registration and check-in commit points.** `emitWebhookEvent`
  (`lib/webhooks/emit.ts`) is already called after every registration
  create, status change, check-in and undo commits; for those types it also
  marks the registration for its event's syncs (`markIntegrationRowsDirtyLater`
  in `lib/integrations/dirty.ts`), in the background, never failing or
  slowing the action.
- **Edits without a webhook**: an organiser's edit of a guest's name, email
  or answers (`updateRsvpRegistrationForUser`, with the children a parent's
  new email moves), team moves (`organiserMoveMember`) and team renames
  (leader and organiser).
- **Profile renames**: an account holder changing their name on the account
  page or in the mobile app (`updateAccountProfileForUser`) marks their
  registrations in synced events (`markUserIntegrationRowsDirtyLater`), since
  an account registration's Name column is the account's name.
- **Deletion**: a cancelled or removed registration is deleted; the foreign
  key clears its row's `rsvpId` and the worker deletes the outside row.
- **Anonymising** a registration (personal data registry: account deletion, a
  retention policy's guests period)
  marks its rows, so the next sync writes the anonymised values over them.
- **Resync** (and creating a sync or changing its columns) marks every
  registration of the event.

Marking is one indexed `INSERT … ON CONFLICT DO UPDATE` that sets `dirty`
and increments `version`. Anything else that changes a value (a question
renamed, a series of manual database edits) shows on the next change of that
registration or on **Resync**.

## How syncing works

The worker (`lib/integrations/worker.ts`) runs every minute on its own timer
in each app process (`startOutboxWorker`) and in `POST /api/internal/outbox`,
beside email and webhooks, never delaying either. A pass:

1. Lists the providers whose adapter says the instance is configured.
2. Claims up to 10 due syncs with work (Resync, no target yet, dirty rows or
   rows of deleted registrations) whose connection is `ACTIVE` and not backing
   off, with `FOR UPDATE SKIP LOCKED` and a lease (`lockedAt`, reclaimed after
   5 minutes). Claims take turns between organisations: each organisation's
   first due sync, then each one's second, the organisation served least
   recently first (`DeliveryTurn`, queue `integration`).
3. Processes 3 syncs at a time within a 40-second budget: refreshes the
   access token if the adapter says so (under a 1-minute lease on the
   connection, so replicas never refresh at once); on the first pass or a
   Resync creates or checks the target and writes the header (clearing it on
   Resync), then marks every registration; deletes the outside rows of
   deleted registrations; writes dirty rows in batches. At most 1,000 rows
   per sync per pass, so others get their turn.
4. Clears a row's `dirty` only if its `version` did not change while it was
   being written, so a change that lands mid-write is written again.

Each adapter call gets the decrypted credentials for that call and an
`AbortSignal` that fires after 20 seconds or at the end of the pass's budget,
whichever comes first. A sync is not started, and no token refresh or target
work begins, with less than 5 seconds of the budget left; a call cut off by
the budget is not counted as a failure, and the sync carries on next pass.

### Quotas

Before every request the worker takes it from two per-minute budgets in
`IntegrationQuotaWindow`, shared by every replica: the provider's
instance-wide budget (`perInstance`, for example Google's per-project limit)
and the connection's (`perConnection`). A batch the minute cannot hold
shrinks to one request's worth; when both are spent the sync waits for the
next pass with its progress kept. A provider's HTTP 429
(`rate_limited`) sets the connection's `backoffUntil` (the provider's
`Retry-After`, or a minute, capped at an hour).

### Failures

| Adapter error | Effect |
| --- | --- |
| `transient` (network, 5xx, timeouts, anything unexpected) | `consecutiveFailures` + 1, retry after 1, 2, 5, 10, 30 minutes, then hourly; after 10 in a row the sync turns `ERROR` (audited `INTEGRATION_SYNC_STOPPED`) |
| `target_missing` | The sync turns `ERROR` at once ("The spreadsheet was deleted…"), audited |
| `auth` | The connection turns `NEEDS_RECONNECT` (audited `INTEGRATION_CONNECTION_NEEDS_RECONNECT`); none of its syncs runs until **Connect again** |
| `token_rejected` | The access token was refused before its stated expiry: the stored token is marked expired and the next pass renews it from the refresh token, no failure counted. Refused again right after a renewal (or with no way to renew), it is `auth` |
| `rate_limited` | Connection back-off, no failure counted |

Messages are the adapter's short, UI-safe text or a generic sentence; an
unexpected error's text is never stored. **Resync** starts an `ERROR` sync
again. A provider that is not configured simply leaves its syncs waiting
(checked again every 15 minutes); nothing is deleted.

## Resync, columns, stopping and disconnecting

- **Resync** sets `resyncRequestedAt`, clears the error and failure count,
  and the next pass rewrites the header and every row. The adapter's
  `prepareTarget({ reset: true })` says whether stored row ids survive; when
  they do not (a cleared spreadsheet), every row is written as new.
- **Edit columns** validates against the event's current columns and
  triggers a Resync.
- **Stop syncing** deletes the sync and its row map; the outside copy stays.
- **Disconnect** asks the adapter to revoke the grant (10-second limit),
  then deletes the connection with its syncs, row maps and quota window in
  one transaction, even when revoking failed. The answer says whether the
  provider confirmed revocation, and the screen asks the organiser to remove
  access at the provider when it did not.

## Audit

| Action | Metadata |
| --- | --- |
| `INTEGRATION_CONNECTED`, `INTEGRATION_RECONNECTED` | provider, scope names |
| `INTEGRATION_DISCONNECTED` | provider, whether revocation was confirmed, sync count |
| `INTEGRATION_SYNC_CREATED` | provider, event id, column count and column names |
| `INTEGRATION_SYNC_COLUMNS_CHANGED` | provider, column count and names, columns added and removed |
| `INTEGRATION_SYNC_RESYNC_REQUESTED`, `INTEGRATION_SYNC_REMOVED` | provider (and event id) |
| `INTEGRATION_SYNC_STOPPED`, `INTEGRATION_CONNECTION_NEEDS_RECONNECT` | provider or reason (worker, no actor) |

Never a token, an account label, or a registration value. The connect,
disconnect and sync-change actions are listed with the security events on
the super-admin pages.

## Outside Yuyu's retention

The settings page and the **Add sync** dialog say that data in the outside
service is outside Yuyu's retention and deletion, and starting a sync
requires ticking that acknowledgement (`acknowledgeOutsideRetention: true`).
Yuyu keeps the copy in step (deleted registrations are deleted, anonymised
ones overwritten), but downloads, shares and version history at the
provider, and anything left after a sync is stopped or the account
disconnected, are the organisation's responsibility.

## Writing a provider adapter

An adapter implements `IntegrationAdapter` (`lib/integrations/adapter.ts`) and
is added to `BUILT_IN_ADAPTERS` in `lib/integrations/adapters.ts`:

- `isConfigured()`: whether the instance holds what it needs (its OAuth
  client). `connectPath(orgSlug, reconnectId?)`: a same-origin route that
  starts connecting, which checks permission and a recent sign-in and saves
  through `saveIntegrationConnection`.
- `quota`: `perConnection`, `perInstance` and `rowsPerRequest`.
- `needsRefresh` / `refreshCredentials`, `ensureTarget`, `prepareTarget`,
  `upsertRows` (returns the provider id for each `rowKey`, which is the
  `IntegrationSyncRow` id, never a registration id), `deleteRows` (ids already
  gone are fine) and `revoke`.
- `externalIdIsRowKey`: set when the provider's row id is the `rowKey`
  itself. The worker then sends every deleted registration's key to
  `deleteRows`, even when no id was stored because a write failed part-way
  after some rows had landed, so no guest's row is left behind.
- Every request honours the `AbortSignal`, pins its own provider host, writes
  values literally, and throws `IntegrationProviderError` with a kind and a
  short, safe message.

`tests/helpers/fakeIntegrationAdapter.ts` is an in-memory adapter that
behaves like a spreadsheet; `tests/integration/integrations.db.test.ts`
drives the whole framework through it.

## Google Sheets

The Google Sheets adapter (`lib/integrations/google/`) copies each sync to a
spreadsheet that Yuyu creates in the connected Google account's Drive.

### Instance setup

Off by default. It is available to organisations only when all of these hold
(`loadGoogleSheetsConfig` in `lib/integrations/google/config.ts`, read on
every request):

1. A super admin turned on **Super admin → Settings → Google Sheets sync**
   (`InstanceSetting.googleSheetsSyncEnabled`, audited
   `GOOGLE_SHEETS_SYNC_SETTING_UPDATED`, listed with the security events).
2. The instance Google OAuth client is configured: the same client as Google
   sign-in (Super admin → Settings, else `AUTH_GOOGLE_ID` and
   `AUTH_GOOGLE_SECRET`). An unreadable saved secret makes Sheets sync
   unavailable, as it does Google sign-in.
3. The instance has a canonical public address (`NEXT_PUBLIC_BASE_URL`, else
   `AUTH_URL`).

The operator also enables the **Google Sheets API** on that client's Google
Cloud project, optionally the **Google Drive API** (only to show connected
accounts by address), and adds the authorised redirect URI
`<public address>/api/integrations/google-sheets/callback`, which the
settings card shows. The project's OAuth consent screen must be published
(publishing status **In production**): while it is in **Testing**, Google
expires refresh tokens after 7 days, so every connection would need
**Connect again** each week. Turning the switch off hides **Connect** and leaves
existing syncs waiting; nothing is deleted.

### Connecting

| Step | Route | What it checks |
| --- | --- | --- |
| **Connect Google Sheets** / **Connect again** | `GET /api/integrations/google-sheets/start?organisation=<slug>[&reconnect=<id>]` | A navigation from Yuyu itself (`Sec-Fetch-Site` same-origin or none, else 403); signed in; `integrations.manage` and the `integrationManage` limit; the instance setup above; a sign-in within the last 10 minutes; the connection limit, or that the connection to replace is this organisation's Google Sheets connection |
| Google's consent screen | `accounts.google.com` | The person approves the `drive.file` scope only |
| Callback | `GET /api/integrations/google-sheets/callback` | The sealed state cookie (same browser), the same signed-in member, the same `state` (constant-time comparison), issued within 10 minutes; `integrations.manage` again; then the code exchange with the PKCE verifier |

The start route sends Google's authorisation URL with `scope=drive.file`,
`access_type=offline`, `prompt=consent`, a 256-bit `state` and a PKCE S256
challenge, and no `include_granted_scopes`, so a sign-in grant made through
the same client is never merged in. The state, the PKCE verifier, the member,
the organisation, the connection being replaced and the time are sealed with
AES-256-GCM (HKDF label `yuyu-google-sheets-oauth-state-v1` from
`MFA_ENCRYPTION_KEY`) into the `yuyu-gsheets-oauth` cookie: HttpOnly,
SameSite=Lax, path `/api/integrations/google-sheets`, 10 minutes, Secure on an
HTTPS address. The callback clears it whatever the outcome, so an attempt
works once.

A grant without the Drive permission (Google's granular consent lets people
untick it) or without a refresh token is refused. The tokens go to
`saveIntegrationConnection` (encrypted, audited `INTEGRATION_CONNECTED` or
`INTEGRATION_RECONNECTED` with the scope name only), with the account's
address from Drive's `about` resource as the label, or "Google account" when
the Drive API is not enabled. Reconnecting replaces the credentials and keeps
the syncs. The browser returns to Settings → Integrations with a fixed result
code (`?google=connected`, `cancelled`, `expired`, `scope`, `reauth`, …)
whose text is fixed; nothing from Google or the query string is shown.
A token that could not be saved is not revoked, because Google revokes per
account and client and that would also end another connection of the same
Google account.

### The spreadsheet

- One spreadsheet per sync, created on the first pass and titled
  "<event title> registrations", with one tab, **Registrations** (sheet id 0).
- Row 1 is the header, bold and frozen. Column A, **Yuyu row**, is hidden and
  holds each row's key: the `IntegrationSyncRow` id (random; never a
  registration or user id), which is also the stored `externalId`.
- Every write reads column A, updates the rows where their keys are now and
  appends the rest, so sorting, filtering or inserting rows by hand between
  passes does not make Yuyu overwrite the wrong guest. The read and the write
  are two requests, though: a row moved by hand in the moment between them
  can be written over or removed, so avoid reordering rows while a sync is
  writing, and use **Resync** to rewrite the tab if that happens. Deleting
  removes every row holding the key (bottom-up, merged into ranges, keeping
  one blank row when the last guest goes, which Google requires below a
  frozen row).
- Because the key is known before the write, a deleted registration's row
  is removed even when the pass that wrote it failed part-way and stored no
  row id (`externalIdIsRowKey`).
- Values are written as `stringValue` cells through
  `spreadsheets.batchUpdate`: literal text, never a formula. The grid is
  widened when a sync gains columns.
- **Resync** clears the whole Registrations tab (other tabs are never
  touched), rewrites the header and writes every registration again. When
  the spreadsheet or its tab was deleted, or the account lost access, the sync
  stops with "Choose Resync to start a new spreadsheet", and Resync creates a
  new one.

### Requests, quotas and errors

Requests go only to `oauth2.googleapis.com`, `sheets.googleapis.com` and
`www.googleapis.com` over HTTPS, with no redirects, the access token in the
`Authorization` header only, and the worker's abort signal. Budgets: 40
requests a minute per connection and 200 per instance, 50 rows per write;
an adapter call makes at most one read and one write per quota unit, below
Google's 60 per account and 300 per project a minute.

| Google answers | Kind |
| --- | --- |
| 401 | `token_rejected`: renewed on the next pass; `auth` only if renewing fails |
| 403 for a missing scope | `auth`: connect again |
| 429, or 403 with a rate-limit reason | `rate_limited`, honouring `Retry-After` |
| 403 otherwise, 404, a deleted tab (on an existing spreadsheet) | `target_missing` |
| 403 or 404 when creating a spreadsheet (a full Drive, a Workspace policy) | `transient`, "Google refused to create a spreadsheet…" |
| 403 "API not enabled" | `transient`, "ask the server's administrator" |
| 5xx, 408, 413, other 400s, network failures | `transient` |

The access token is refreshed two minutes before it expires. A refresh
refused with `invalid_grant` (access removed at Google) is `auth`; a refused
client (`invalid_client`) is the instance's problem, so it is `transient`
and never marks the organisation's connection. **Disconnect** revokes the
refresh token at Google, which ends the grant for that Google account and
the instance's client, including other connections of the same account.

## Not in this version

- Recurring series dates (only one-off events, including grouped ones).
- Event-group "each person" and "once per booking" answers, pass details,
  per-day and check-in list columns.
- Reading changes back from the outside service: Yuyu is the source, and
  manual edits in the copy are overwritten.
- Syncing into an existing spreadsheet the organiser picks (that needs the
  Google Picker and a browser API key): every Google Sheets sync creates its
  own spreadsheet.
