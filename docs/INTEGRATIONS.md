# Integrations: Google Sheets and Notion sync

[Documentation index](README.md) · [Roadmap 7.2](ROADMAP_2027.md#72-google-sheets-and-notion-sync--xl) · [Help article](../content/help/developers/integrations.mdx)

Design contract for **Settings → Integrations**: an organisation connects an
outside account and keeps a copy of an event's registrations there, one row
(or Notion page) per registration. This page describes the framework that
every provider shares. The Google Sheets and Notion adapters are separate
pull requests (`feat/sync-google-sheets`, `feat/sync-notion`); until one
ships, its service shows **Not available on this server** and no connection
to it can be made.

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
- Every request honours the `AbortSignal`, pins its own provider host, writes
  values literally, and throws `IntegrationProviderError` with a kind and a
  short, safe message.

`tests/helpers/fakeIntegrationAdapter.ts` is an in-memory adapter that
behaves like a spreadsheet; `tests/integration/integrations.db.test.ts`
drives the whole framework through it.

## Not in this version

- Recurring series dates (only one-off events, including grouped ones).
- Event-group "each person" and "once per booking" answers, pass details,
  per-day and check-in list columns.
- Reading changes back from the outside service: Yuyu is the source, and
  manual edits in the copy are overwritten.
