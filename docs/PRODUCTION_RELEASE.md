# Production release checklist

[Documentation index](README.md)

Yuyu must not be released until every item below is complete and recorded in the deployment change.

## Required managed services

- PostgreSQL with TLS, encryption at rest, daily backups, point-in-time recovery, and a documented restore drill.
- Redis configured through `REDIS_URL`. The application deliberately rejects security-sensitive traffic when Redis is unavailable in production.
- Private S3-compatible object storage configured with `S3_BUCKET` and `S3_REGION`. Use an IAM workload role where possible; keep the bucket private.
- A transactional email provider with a verified sending domain, SPF, DKIM, DMARC, bounce handling, and alerting.
- The self-hosted Node.js service runs an in-process outbox worker once per minute. Keep `POST /api/internal/outbox` with `Authorization: Bearer $CRON_SECRET` available as an independent scheduler or recovery trigger, and monitor both delivery and cleanup results.
- WAF/CDN and TLS termination in front of the app. Forward only the configured trusted client-IP header, overwritten with the address the edge saw (never appended to a client-supplied value).
- A reverse proxy or ingress that does not buffer `/api/ticket/:token/events` and allows idle reads of at least 30 seconds (see [Production operations](production-operations.md)).
- Centralized PII-scrubbed logs, error reporting, uptime checks, and alerts for database, Redis, outbox, mail, and backup failures.

## Deployment procedure

1. Configure the canonical production hostname. Set both `AUTH_URL` and `NEXT_PUBLIC_BASE_URL` to it (for example `https://events.example.com`); they must match exactly. Configure DNS, a valid TLS certificate, CDN/WAF origin routing, and the trusted proxy-IP header.
2. If Google OAuth is enabled, register `https://events.example.com/api/auth/callback/google` (your hostname) as an authorized callback URL.
3. Review and approve the pending Prisma migrations (see [Recent schema migrations](production-operations.md#recent-schema-migrations) and the [changelog](../CHANGELOG.md) upgrade notes); take a backup before applying them. For the first deploy over production `bf7a04d`, follow [Upgrading from production `bf7a04d`](#upgrading-from-production-bf7a04d).
4. Run `node scripts/check-instance-secrets.mjs` with the production environment so `MFA_ENCRYPTION_KEY` is known to decrypt the settings saved in Super admin → Settings. The same run warns, without failing, when the `SUPER_ADMIN_EMAIL` account has no authenticator; enrol one in Account → Security before go-live.
5. Run `npm ci`, `npm run production:check`, `npm run db:deploy`, `npm run db:verify`, `npm run storage:migrate`, `npm run lint`, `npx tsc --noEmit`, `npm run test:coverage`, and `npm run build` in staging.
6. Exercise auth, organisation permissions, RSVP capacity, duplicate RSVP, upload rejection, email delivery, and offline-check-in sync in staging. Publish a draft event from the Overview checklist and confirm its public page, RSVP, and short link work at once, and that an open ticket tears on check-in through the production proxy without waiting for its 15-second status check.
7. Build an immutable image with the stable build-only `NEXT_BUILD_ACTION_SALT` as the BuildKit secret `next_build_action_salt` (never `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, which the server reads at runtime only), inject the stable runtime key, run the authenticated `/api/health/db` readiness probe, and verify the outbox scheduler.
8. Use **Send test email** in Super admin → Settings, and **Send test message** for the alerts webhook if one is configured. If the mobile apps are released, set `GOOGLE_MOBILE_CLIENT_IDS` (Google sign-in in the apps stays off without it), `ANDROID_APP_SHA256_CERT_FINGERPRINTS`, and `APPLE_APP_IDS` and check `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association`.
9. Confirm alert delivery and record the release, backup point, migration version, and rollback owner.

## Domain changes

When replacing the current hostname, update the two canonical URL variables, OAuth callback/origin settings, DNS, TLS, CDN/WAF, scheduler, monitoring targets, and any trusted host configuration in one deployment. Rebuild the application because public environment values are embedded at build time. Preserve an HTTPS redirect from the old host so shared event, ticket, certificate, and invitation links continue to work; users may need to sign in again because cookies are host-specific.

## Required operating controls

- Publish privacy, cookie, acceptable-use, retention, and incident-response policies.
- Define organiser data export approvals, account export/delete handling, retention periods, and a subprocessor register.
- Run periodic restore drills, access reviews, dependency scans, load tests, and security tests.
- Require high-risk organisers to enable authenticator MFA from `/account/security`; Google-based users must also be covered by the organisation's Google MFA policy. Super-admin access additionally requires a fresh TOTP step-up and cannot be used until application MFA is enrolled. Session revocation is available from the same page.
- Set `TRUSTED_PROXY_IP_HEADER` (and `TRUSTED_PROXY_HOPS` with `x-forwarded-for`) for the proxies in front of the application as described in [Client address behind proxies](CONFIGURATION.md#client-address-behind-proxies); do not expose the application directly to the internet. The edge must also set `Host`/`X-Forwarded-Host` itself and should refuse `TRACE`.
- Preserve `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` across every container serving a release. It is a runtime secret only; the image does not contain it. Rotating it (change it and restart every container together) invalidates outstanding Server Action forms.

## Cover-image safety

Cover images are signature/pixel validated, decoded, metadata-stripped, resized, and re-encoded as WebP before entering a private object-store bucket. Only generated derivatives are delivered through the application. Run `npm run storage:migrate` once after configuring S3 to remove legacy database blobs.

## Upgrading from production `bf7a04d`

The 2026-10-27 release deploys the latest `main` (including the release-gate
fixes from pull requests #27 and #29) over production `bf7a04d`, the 1.0.0 release of 2026-10-21. It
brings about 125 commits and 13 migrations: team registration, hackathon
submissions and judging, event crew, attendance confirmation, custom check-in
lists, organisation webhooks, saved views and filtered exports, large-event
paging and indexes, mobile teams, judging and programme routes, and the
in-app help centre. What changed is in the [changelog](../CHANGELOG.md).
This section is the release runbook. It was rehearsed on an isolated copy
with production-shaped data (an upgrade from `bf7a04d`, old data on the new
build, the old build on the new schema, and a restore drill).

### What the upgrade changes

- **Migrations.** 13 forward-only migrations, all dated after production's
  last one, none editing an earlier migration. `bf7a04d` has 56 migrations;
  after the upgrade there are 69.

  | Migration | Lock impact |
  | --- | --- |
  | `20261022000000_event_broadcast_drafts` | New table only |
  | `20261023000000_check_in_lists` | New tables only |
  | `20261023010000_org_webhooks` | New tables only |
  | `20261024000000_team_registration` | `ALTER TABLE` on `Event` and `RSVP` (brief ACCESS EXCLUSIVE locks), new tables |
  | `20261024010000_hackathon_judging` | Adds the `JUDGE` permission value; `ALTER TABLE "Event"`; new tables |
  | `20261024020000_judging_results_announced` | `ALTER TABLE "Event"` (nullable column) |
  | `20261025000000_judging_ops` | `ALTER TABLE "Event"` (defaulted columns and a CHECK) |
  | `20261025010000_saved_views` | New table only |
  | `20261026000000_large_event_indexes` | Six `CREATE INDEX IF NOT EXISTS`: blocks writes to `RSVP`, `Team`, `Submission` and `EventInvite` while they build |
  | `20261027000000_drop_orphan_event_session_type` | Drops an unused enum; no table changes |
  | `20261028000000_attendance_confirmation` | `ALTER TABLE "Event"`; new table with foreign keys to `RSVP` and `Event` |
  | `20261028010000_hackathon_email_toggles` | `ALTER TABLE "Event"` (constant defaults, no rewrite) |
  | `20261029000000_event_crew` | Adds the `CREW` page section value; `ALTER TABLE "RSVP"` plus a CHECK validated under that lock; new tables |

  Details for each are in
  [Recent schema migrations](production-operations.md#recent-schema-migrations).
- **Measured timings.** On a 51 MB rehearsal database (20,120-registration
  event, 40,000 answers, 3,000 check-ins) all 13 migrations applied in
  0.61 s wall time (about 0.07 s of database time). At one million
  registrations they took 3.3 s wall time. The only material step is
  `large_event_indexes`, which blocks registration and check-in writes for
  about 2 s per million registrations; `event_crew` validates its `RSVP`
  CHECK under its lock in about 70 ms per million. Production is far smaller
  than either test, so expect well under a second.
- **Existing data.** Every pre-existing table keeps its rows unchanged. Old
  events get the new defaults: individual registration, judging not started,
  and both hackathon email switches off. Machine API v1 responses are
  unchanged; mobile API responses only gain fields.
- **No new required environment variables and no new cron job.** Webhook
  delivery runs in the same in-process outbox pass as email.
- **Behaviour organisers will notice.** Hackathon results and
  submission-receipt emails are off by default on every event (Judging →
  Setup); team mode cannot be switched on for an event that already has
  registrations; attendance confirmation is sent only by hand.

### Before the deploy window

1. **Choose the commit.** Deploy the latest `origin/main`, and
   confirm its Quality gate run is green (it builds the Docker image and
   smoke-tests the container). Fetch first: a local `main` checkout may be
   behind `origin/main`.
2. **Image publishing.** The **Publish Docker Hub images** workflow is paused
   (its trigger is commented out), so build the images from source. To turn
   it back on, uncomment the trigger; the workflow then needs the
   repository variables `DOCKERHUB_USERNAME` and `DOCKERHUB_NAMESPACE` and the
   secret `DOCKERHUB_TOKEN`, plus the `NEXT_PUBLIC_BASE_URL` variable and the
   `NEXT_BUILD_ACTION_SALT` secret ([Docker Hub Actions](DOCKERHUB_ACTIONS.md)).
   Without them the publish fails. The runtime Server Actions key is no longer
   a workflow secret.
3. **Environment.** Remove `WEBHOOKS_ALLOW_PRIVATE_TARGETS`, `CI` and
   `ALLOW_INSECURE_PRODUCTION_TESTS` if any is set (`npm run production:check`
   refuses the first, and a server refuses to start with the last two). Keep `NEXT_PUBLIC_BASE_URL` on `https`: in production
   the outbox refuses and deletes capability emails (verification, password
   reset, attendance confirmation and similar) whose links would be `http`.
   Make sure `TRUSTED_PROXY_IP_HEADER` names the header your edge fills in
   (for example `cf-connecting-ip` behind Cloudflare); a wrong value puts
   every user in one per-IP budget of 10 sign-ins a minute. With
   `x-forwarded-for`, Yuyu now reads the entry `TRUSTED_PROXY_HOPS` places from
   the right (default 1, the last entry) instead of the first: set it to the
   number of proxies that append to the header. Server Actions are now refused
   (`403`) from any origin other than `NEXT_PUBLIC_BASE_URL` or a host in
   `ALLOWED_ACTION_ORIGINS`, so list any other hostname that serves the app.
   After the deploy, run the forged-header check in
   [Client address behind proxies](CONFIGURATION.md#client-address-behind-proxies):
   eleven sign-in posts with a different forged `X-Forwarded-For` each must
   still end in `429`. Allow outbound HTTPS on 443 and 8443 for organisation
   webhooks.

   **This release refuses to start on two settings that earlier releases
   accepted.** Before the deploy window, run this release's
   `npm run production:check` (from a checkout of the commit you deploy) with
   the production environment, and fix everything it reports:
   - **Database TLS.** A remote `DATABASE_URL` must end in
     `sslmode=require&sslaccept=strict`; plain `sslmode=require` (the form
     these docs used to recommend) and `sslmode=verify-full` are refused. If the
     provider signs with its own certificate authority (Amazon RDS, Google
     Cloud SQL and others), download its CA bundle, make it available to the
     application and the migrator (Helm: `database.caSecret`; Docker: a
     read-only bind mount) and add `&sslcert=/path/to/ca.pem`. Only if the
     certificate cannot be verified at all, set
     `DATABASE_TLS_ALLOW_UNVERIFIED=1`, knowing that the connection can then
     be impersonated ([Database TLS](CONFIGURATION.md#database-tls)).
   - **Secrets.** `AUTH_SECRET`, `CRON_SECRET`, `HEALTHCHECK_SECRET`,
     `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` and `MFA_ENCRYPTION_KEY` must each be
     an independent generated value (`openssl rand -base64 32`): a placeholder
     from the templates, a predictable value, or one value used for two
     secrets is refused. Rotating `AUTH_SECRET` signs everyone out and
     invalidates recovery codes; a new `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`
     needs only a restart of every container (images built before 2026-12-30
     also contain the old key: keep them private); when the Server Actions key and the MFA key
     are equal, change the Server Actions key and keep the MFA key, which
     decrypts stored seeds and panel secrets. See
     [Configuration](CONFIGURATION.md) for the full rules.
4. **Database time zone.** Any server `TimeZone` works: raw SQL converts
   timestamps to UTC explicitly. `SHOW timezone;` is still worth knowing when
   reading rows by hand.
5. **Container memory.** Date formatters are cached, so opening a
   15,000-registration event dashboard takes about 0.3 s, and 20 concurrent
   opens peak at about 1.4 GB. Keep the Helm default limit of 4 GiB.
6. **Record the rollback point.** Note the running image tag. Then, on a
   trusted host with PostgreSQL client tools and the production
   `DATABASE_URL` (the production form, `sslmode=require&sslaccept=strict`), run `npm run db:backup`.
   Without `BACKUP_AGE_RECIPIENT` (age encryption, see
   [Production operations](production-operations.md#backup-and-incident-minimums))
   it warns that the archive is not encrypted, and with `--s3-bucket` it keeps
   the local archive but refuses to upload it (exit 1); add `--allow-unencrypted` only if a plaintext archive is intended.
   Copy the `.dump` (or `.dump.age`) and its `.json` sidecar off the host and write down
   the file name. Keep the backup until the new release has run for a while:
   it is the full rollback path. With `sslaccept=strict` the backup tools run
   with `PGSSLMODE=verify-full`: add `sslcert=` to the URL for a provider CA, or
   use PostgreSQL client 16 or newer, which can use the system trust store
   (`PGSSLROOTCERT=system`); older clients fail the backup otherwise
   ([Database TLS](CONFIGURATION.md#database-tls)).
7. **Read-only pre-checks.** With the production environment, run
   `node scripts/check-instance-secrets.mjs`. From a checkout of `bf7a04d`, run
   `npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma`
   to spot hand-made drift. Expect only three known differences, which this
   release's migrations resolve: the definition of the RSVP attendance index
   `RSVP_eventId_status_checkedInAt_createdAt_id_idx`, the
   `EventFeedbackForm_eventId_idx` index, and the orphaned `EventSessionType`
   enum. Resolve anything else before upgrading.
8. **Pick a quiet window.** Avoid exports, PDF reports and large sends during
   it. Optionally pre-build the large-event indexes on `RSVP` and
   `EventInvite` with `CREATE INDEX CONCURRENTLY` so the migration skips them
   ([lock checklist](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations)).
9. **Tell organisers** about the behaviour changes above, and that an
   attendance confirmation or broadcast to about 10,000 guests drains at the
   outbox rate. Each pass sends one batch of 20 (about 20 a minute), and
   password-reset, ticket and verification email is always sent before bulk
   sends, so it does not wait behind them.

### Deploy steps

1. **End long transactions.** Just before migrating, list open transactions
   and end long reports and `idle in transaction` sessions:

   ```sql
   SELECT pid, now() - xact_start AS age, left(query, 80)
   FROM pg_stat_activity
   WHERE datname = current_database() AND xact_start IS NOT NULL
   ORDER BY xact_start;
   ```

2. **Migrate with a lock timeout.** Run the new release's migrator (the
   `migrator` image, the Helm migration Job, or `npm run db:deploy` from a
   checkout of the commit) with a lock timeout on the migrator's
   `DATABASE_URL` only, for example by appending
   `&options=-c%20lock_timeout%3D5s` (`?options=…` when the URL has no query
   string). If a migration fails with `lock timeout`, it has already rolled
   back as a whole: find and end the blocker, mark it with
   `npx prisma migrate resolve --rolled-back <migration_name>`, and run
   `npm run db:deploy` again. Never kill a running migration job.
3. **Check the instance secrets** with `node scripts/check-instance-secrets.mjs`
   in the same image and environment. It fails if `MFA_ENCRYPTION_KEY`
   cannot decrypt the settings saved in Super admin → Settings.
4. **Verify the schema.** `npm run db:verify`, `npx prisma migrate status`
   (up to date), and
   `npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code`,
   which must exit 0.
5. **Swap the application without overlap.** The old release's outbox worker
   permanently fails the new email kinds (`team-created`,
   `team-member-added`, `submission-received`, `submission-link`,
   `results-published`, `attendance-check`), so the old and new releases must
   not run side by side. With Docker, stop and rename the old container, then
   start the new one, as in the
   [Docker upgrade order](DEPLOYMENT_DOCKER.md#upgrade-an-existing-installation).
   With Helm, deploy with
   `--set updateStrategy.type=Recreate --set updateStrategy.rollingUpdate=null`
   (a short outage). As a safety net, the new release returns to the queue,
   once, any new-kind email the old worker failed in the last 7 days.
6. **Watch the start.** With an alerts webhook configured, each new process
   posts an *Instance started* note. A release that refuses its configuration
   prints every problem in one `Invalid production environment configuration`
   message and exits with status 1, so the container restarts or stays exited
   and `/api/health` does not answer; see
   [If the new release refuses to start](DEPLOYMENT_DOCKER.md#if-the-new-release-refuses-to-start). Then use **Send test email** and **Send
   test message** in Super admin → Settings.

### After the deploy

- `GET /api/health` returns 200, and `GET /api/health/db` with
  `Authorization: Bearer $HEALTHCHECK_SECRET` returns 200.
- The outbox heartbeat advances about every 60 seconds:
  `SELECT key, "lastSucceededAt", "lastSent", "lastFailed", "lastError" FROM "OperationalHeartbeat";`
  (the `outbox-scheduler` row). Keep the independent once-a-minute call to
  `POST /api/internal/outbox`; it doubles throughput.
- No new email has failed permanently:
  `SELECT kind, count(*) FROM "OutboxMessage" WHERE status = 'FAILED' AND "lastError" LIKE '%PermanentOutboxError%' AND "createdAt" > now() - interval '1 day' GROUP BY kind;`
  (Super admin → Email shows the queue by kind). If any appeared during an
  overlap, use **Retry failed email (last 7 days)** in Super admin →
  Operations.
- Smoke-test `/help`, one published event page, one old ticket, one short
  link, a check-in, and a machine API v1 call.

### Fixed by the release gate

The release gate on `a952faf` found no blocker. Pull requests
[#27](https://github.com/twilighty-abhi/yuyu/pull/27) and
[#29](https://github.com/twilighty-abhi/yuyu/pull/29) fixed what it found and
are part of this release. The fixes cover large-event dashboard memory, outbox
throughput and transactional-first ordering, raw SQL time zones, the false MFA
"Sign-in failed" alert, and missing sections on new events' public pages. They
also cover the submission receipt message, edits to live events, and the iOS
app-link exclusions.

### Rollback

Migrations cannot be reversed in place. Choose the path by whether
new-feature data exists yet.

**Image-only rollback** is safe only while no new-feature data exists. The
old release's Prisma client cannot read the new enum values, so once a
`JUDGE` co-organiser grant or a `CREW` event-page section has been saved, the
old public event pages answer 500 and its dashboards throw. Check first:

```sql
SELECT count(*) FROM "EventPageSection" WHERE type = 'CREW';
SELECT count(*) FROM "EventCollaborator" WHERE 'JUDGE' = ANY(permissions);
```

When both are 0, stop the new release and start the recorded `bf7a04d`
image. In rehearsal the old release served 61 of 61 sampled public, machine
and mobile responses unchanged on the migrated schema. It ignores crew,
team, judging and attendance-confirmation data (it counts crew against
capacity and treats team events as individual events), and its outbox worker
marks any queued email of the new kinds `FAILED`.

Page visit counting adds the tables `EventPageDailyStat` and
`EventTrafficSource` and the column `InstanceSetting.pageAnalyticsEnabled`, but no
enum values. An older image ignores all three, so an image-only rollback past
it is safe; the counts made in the meantime stay in the tables, and visits
are not counted while the older image runs.

Registration form counting adds the tables `EventFormDailyStat` and
`EventFormFieldDailyStat`, again without enum values. An older image ignores
both tables and the `funnel` field of a registration request, so an
image-only rollback past it is safe; form use is not counted while the older image runs.
Counting event group forms adds `EventGroupFormDailyStat` and
`EventGroupFormFieldDailyStat` in the same way, and an older image ignores
them too.

The machine API reads without personal data (`series:read`, `programme:read`,
`teams:read`, `feedback:read`) add no schema change: scopes are text on
`ApiClientScope`. An older image grants nothing for a scope it does not know
and hides it on **Settings → API access**; saving a client's scopes on the
older image drops the hidden ones, so re-tick them after rolling forward.

Retention policies (`20270204130100_retention_policies`) add nullable columns
and the `RetentionState` table, but no enum values. An older image ignores
them, so an image-only rollback past it is safe: no retention job runs while
it is in place (nothing is removed, no notices are sent), and the saved
policies apply again after the roll-forward. Personal details already
removed stay removed. A `retention-notice` email queued just before the
rollback fails once on the older worker and is requeued by this release.

The machine API reads with personal data (`registrations:read`,
`participants:contact:read`, `participants:answers:read`, `checkins:read`)
behave the same way: an older image grants nothing for them and drops them
when a client's scopes are saved there. Their schema changes,
`20270207200100_check_in_recorded_at` and
`20270207200110_check_in_recorded_at_index`, are below.

A release that includes the MFA key-derivation change writes new authenticator
seeds as `v2.` values and new recovery-code hashes as `v2:` values. An older
image cannot read either, so an account that turned two-step verification on
after that upgrade cannot pass the code step on the older image (and the
super-admin step-up fails for it). Seeds stored earlier are left unchanged
and keep working on both. Before an image-only rollback past that change,
count the affected accounts:

```sql
SELECT count(*) FROM "User" WHERE "mfaSecretEncrypted" LIKE 'v2.%';
```

When it is not 0, roll forward instead, or accept that those users must set
two-step verification up again after an operator clears it for them.

A release that binds encrypted settings to their purpose writes every
instance setting it saves (Super admin → Settings and Email: SMTP password,
Google client secret, alert webhook URL, bounce mailbox password, wallet,
push and Notion keys, email-provider webhook secrets) as `v2.` values, and
every venue station PIN it sets as a `v3.` value. An older image cannot read
either: a setting saved after the upgrade stops working on it (email, Google
sign-in, alerts or that provider fail as for an unreadable key) and the PIN
of a station turned on or rotated after the upgrade can't be revealed there
(the PIN itself keeps unlocking the station). During a rolling deploy, a
setting saved while old replicas still run fails on those replicas until
they are replaced, so avoid saving settings until the rollout finishes.
Values stored earlier are unchanged and work on both. Push subscriptions,
app device tokens and Apple pass push tokens keep the old form. Before an
image-only rollback past that change, check:

```sql
-- Any encrypted column of the settings row that starts with "v2.".
SELECT count(*) FROM "InstanceSetting" s WHERE row_to_json(s)::text LIKE '%"v2.%';
SELECT count(*) FROM "EmailProviderWebhook" WHERE "secretEncrypted" LIKE 'v2.%';
SELECT count(*) FROM "Event" WHERE "checkInStationPinEncrypted" LIKE 'v3.%';
```

When any is not 0, roll forward, or re-enter those settings and rotate those
station PINs on the older image afterwards.

**Restore the backup** once new-feature data exists. This discards
everything written since the backup.

1. Stop the application.
2. Create a new, **empty** database for the restore (for example
   `yuyu_restore`; the name must not contain a `dev` or `test` segment).
   `db:restore` runs `pg_restore --clean` in one transaction, which fails on
   the upgraded database because the new tables depend on the old ones.
3. From a checkout of `bf7a04d`, with `DATABASE_URL` pointing at the empty
   database, run
   `npm run db:restore -- --file backups/<name>.dump --production --confirm-database <dbname>`.
   The host must not be `localhost`, `127.0.0.1` or `::1`; through a local
   tunnel, address it as `localhost.` (with the trailing dot). The command
   then runs `db:status` and `db:verify`; run `npm run db:status` and
   `npm run db:verify` again if you want to see them yourself. Do not use
   the new release's `db:restore` for this backup: the data restores, but its
   follow-up `db:status` sees 13 unapplied migrations and reports "Restore
   failed."
4. Point the application at the restored database (or rename the databases
   while nothing is connected), and start the `bf7a04d` image.

The rehearsed restore took 1.4 s and matched the pre-upgrade data exactly.

**If a restore is not acceptable**, the minimum cleanup before running
`bf7a04d` on the upgraded database is to remove the values its Prisma client
cannot read, accepting that crew pages and judge access are lost:

```sql
BEGIN;
DELETE FROM "EventPageSection" WHERE type = 'CREW';
DELETE FROM "EventCollaborator" WHERE permissions = ARRAY['JUDGE']::"EventPermission"[];
UPDATE "EventCollaborator"
SET permissions = array_remove(permissions, 'JUDGE'::"EventPermission")
WHERE 'JUDGE' = ANY(permissions);
COMMIT;
```

**A failed migration** is not a rollback case: it rolled back atomically.
Mark it with `npx prisma migrate resolve --rolled-back <migration_name>`, fix
the cause (usually a lock held by another session), and run
`npm run db:deploy` again.

## Migrations after the 2026-10-27 release

These apply on top of the release above, in order, with `npm run db:deploy`.
Each entry gives its lock profile (details in
[Recent schema migrations](production-operations.md#recent-schema-migrations))
and its rollback note.

### `20261222000000_event_groups`

- **What it adds.** [Event groups](EVENT_GROUPS.md): two new enum types,
  `EventGroupRole` (`MAIN_ENTRY`, `ACTIVITY`) and `GroupQuestionScope`
  (`BOOKING`, `PERSON`); the `EventGroup` and `EventGroupField` tables; and
  nullable `Event.eventGroupId` and `Event.groupRole`. No existing enum gains
  a value, and no existing row changes.
- **Locks.** `ALTER TABLE "Event"` takes a brief ACCESS EXCLUSIVE lock (no
  rewrite). The foreign key and the `Event_group_role_pair` CHECK are
  validated in the same transaction, a scan of `Event` under that lock, and
  `Event_eventGroupId_idx` builds on an all-NULL column; on any realistic
  event table this is well under a second. Follow the lock checklist in
  [production operations](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **Rollback.** The previous release's Prisma client never selects the new
  columns or tables, so an image-only rollback keeps working. It does not
  know about groups, though: grouped events would accept ordinary
  registrations again and could be switched to team, invite-only or approval
  registration. Before rolling back, detach the events if any group exists:

  ```sql
  SELECT count(*) FROM "EventGroup";
  UPDATE "Event" SET "eventGroupId" = NULL, "groupRole" = NULL WHERE "eventGroupId" IS NOT NULL;
  ```

  Re-adding them after rolling forward is done from the dashboard. The
  tables and types can stay; a later migration of the same feature will
  build on them.

### `20261222010000_hosting_credit`

- **What it adds.** The configurable "Hosted on" credit
  (`lib/hostingCredit.ts`, Super admin → Settings → **Hosting credit**):
  `InstanceSetting.hostingCreditEnabled` and
  `InstanceSetting.hostingCreditShowLogo` (both `NOT NULL DEFAULT true`) and
  nullable `hostingCreditName`, `hostingCreditUrl` and
  `hostingCreditDescription`. No enum changes, no constraints, no new
  tables, and no existing row changes: with nothing saved, every instance
  keeps showing the built-in credit.
- **Locks.** `ALTER TABLE "InstanceSetting"` takes a brief ACCESS EXCLUSIVE
  lock on the one-row settings table; the defaults are constants, so nothing
  is rewritten.
- **Rollback.** The previous release's Prisma client never selects the new
  columns, so an image-only rollback keeps working and shows the built-in
  credit again, ignoring any saved change. The columns can stay; rolling
  forward picks the saved values up again.

### `20261223000000_group_passes`

- **What it adds.** [Event-group passes](EVENT_GROUPS.md#bookings-and-passes):
  the `PassBooking`, `Pass` and `PassAnswer` tables (cascading from
  `EventGroup` and `PassBooking`); nullable `RSVP.passId` (foreign key
  `ON DELETE NO ACTION`, unique with `eventId`, indexed); nullable
  `EventGroup.accentColor`; and the CHECKs `RSVP_pass_attendee_key`,
  `RSVP_crew_without_pass` and `EventGroup_accent_color_hex`. No enum
  changes, and no existing row changes. It also adds the outbox kind
  `group-booking`, listed in `OUTBOX_KINDS_ADDED_AFTER_1_0`, so messages the
  previous release's worker failed while both releases ran are requeued once.
- **Locks.** `ALTER TABLE "RSVP" ADD COLUMN` (nullable, no default, no
  rewrite) takes ACCESS EXCLUSIVE on `RSVP`, held for the whole migration
  transaction: the two new `RSVP` indexes build on an all-NULL column, and
  the two `RSVP` CHECKs each scan the table. Reads and writes on `RSVP`
  (registrations, check-ins, guest lists) wait until it commits, typically a
  few seconds on a large instance. Run it outside a live event's check-in.
  Follow the lock checklist in
  [production operations](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **Rollback.** The previous release's Prisma client never selects the new
  columns or tables, so an image-only rollback keeps working, with these
  effects: pass registrations show in guest lists as ordinary guests under
  the contact's email; their attendee keys (`pass:<id>`) don't collide with
  anything the old release writes; the `/pass/` pages and the group page
  404; and `group-booking` emails still queued fail permanently on the old
  worker (they are requeued once by the next release). Once a group has
  been published, real bookings exist: the old release reads only ticket
  codes, so pass QR codes don't scan, and door staff check pass holders in
  by searching their name. Detach grouped events first, as for `20261222000000_event_groups`
  above, so they stop refusing ordinary registrations under the old code.
  On the old release, editing a pass registration in Guests rebuilds its
  attendee key as `guest:<email>`, which the `RSVP_pass_attendee_key` CHECK
  refuses (an error, nothing saved); delete pass registrations instead of
  editing them while rolled back.
- **Before deploying.** The new routes take over two paths: an event whose
  slug is exactly `g` loses its sub-pages under `/{org}/g/…` to the group
  page, and an organisation whose slug is `pass` loses its pages to
  `/pass/…`. New slugs can't be either any more, but check existing data and
  rename any match first:

  ```sql
  SELECT "id", "organisationId", "slug" FROM "Event" WHERE "slug" IN ('g', 'i');
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'pass';
  ```

### `20261224000000_outbox_rate`

- **What it adds.** The configurable email **Sending rate**
  ([Configuration](CONFIGURATION.md), docs/DECISIONS.md 2026-12-22):
  nullable `InstanceSetting.emailSendRatePerMinute` and the
  `InstanceSetting_email_send_rate_range` CHECK (1 to 600). No enum changes,
  no new tables, and no existing row changes: with nothing saved the outbox
  uses `EMAIL_SEND_RATE_PER_MINUTE`, then the existing 20 a minute.
- **Locks.** `ALTER TABLE "InstanceSetting"` and the CHECK validation take a
  brief ACCESS EXCLUSIVE lock on the one-row settings table only.
- **Rollback.** The previous release's Prisma client never selects the
  column, so an image-only rollback keeps working and sends at its fixed 20
  a minute, ignoring the saved rate and the environment value. A large
  broadcast queued at a higher rate simply takes longer to drain. The column
  can stay; rolling forward picks the saved rate up again.

### `20261225000000_daily_check_in`

- **What it adds.** [Separate check-in for each day](DAILY_CHECK_IN.md):
  `Event.dailyCheckIn` (default `false`) and `Event.checkInDayStartMinute`
  (default 240) with the `Event_check_in_day_start_range` CHECK; nullable
  `CheckInEvent.day` and `CheckInList.eventDay`; and the `RsvpDayCheckIn`
  table with the `RsvpDayCheckIn_known_source` CHECK, which adds the new
  source `enable-backfill`. No enum changes, and no existing row changes:
  every event keeps the setting off and every existing check-in history row
  keeps `day` `NULL`.
- **Locks.** `ALTER TABLE` on `Event`, `CheckInEvent` and `CheckInList`
  takes ACCESS EXCLUSIVE on each, held until commit through the CHECK
  validation (a scan of `Event`). The new columns have constant defaults or
  none, so nothing is rewritten and the migration is quick, but reads and
  writes of those tables, including check-in, wait for it. Run it outside
  doors-open hours and follow the lock checklist in
  [production operations](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **Rollback.** The previous release's Prisma client never selects the new
  columns or table, so an image-only rollback keeps working, but it checks
  in once per event: per-day events behave as whole-event check-in again, and
  their day rows are ignored. `RSVP.checkedInAt` already holds each person's
  first entry, so nobody looks un-checked-in. If you roll back during a
  multi-day event, tell the door teams that a person checked in on an earlier
  day will show as "Already checked in". To see which events use the
  setting first:

  ```sql
  SELECT count(*) FROM "Event" WHERE "dailyCheckIn";
  ```

  The columns and table can stay; rolling forward picks the day rows up
  again.

### `20261228000000_instance_branding`

- **What it adds.** [Instance branding and home page](CONFIGURATION.md):
  nullable `InstanceSetting.instanceName`, `InstanceSetting.instanceLogoKey`
  and `InstanceSetting.instanceHomePath`. No enum changes, no new tables, and
  no existing row changes: every instance keeps Yuyu's own name, logo and
  marketing home page until a super-admin saves something.
- **Locks.** `ALTER TABLE "InstanceSetting"` takes a brief ACCESS EXCLUSIVE
  lock on the one-row settings table; the columns have no default, so
  nothing is rewritten.
- **Rollback.** The previous release's Prisma client never selects the new
  columns, so an image-only rollback keeps working: it shows Yuyu's own
  branding and marketing page again and ignores the saved values. An
  uploaded logo stays in storage (key `instance/instance-logos/…`); the old
  release's upload route doesn't serve that key, which only matters if an
  email sent by the new release is opened during the rollback. Rolling
  forward picks the saved values up again.

### `20261229000000_privacy_settings`

- **What it adds.** [Privacy page settings](CONFIGURATION.md#privacy-page)
  and [removing personal details](EVENT_GROUPS.md#removing-personal-details):
  on `InstanceSetting`, nullable `privacyOperatorName`, `privacyContactEmail`,
  `privacyChildrenText` and `privacyUpdatedAt`, and `privacyChildrenEnabled`
  (default `false`); nullable `EventGroup.personalDataRemovedAt` and
  `PassBooking.dataRemovedAt`. No enum changes, no constraints, and no
  existing row changes: with nothing saved, `/privacy` reads exactly as
  before. Personal details are only ever removed by an organiser's explicit
  action, never by the migration.
- **Locks.** `ALTER TABLE` on `InstanceSetting`, `EventGroup` and
  `PassBooking` takes a brief ACCESS EXCLUSIVE lock on each. The new columns
  are nullable or have a constant default, so nothing is rewritten or
  scanned; the migration is effectively instant.
- **Rollback.** The previous release's Prisma client never selects the new
  columns, so an image-only rollback keeps working: `/privacy` shows the
  built-in policy again and the organiser action disappears. Details already
  removed stay removed; on the old release a booking's export shows the
  cleared fields as blank (`isMinor: false`) instead of "removed". The
  columns can stay; rolling forward picks the saved settings up again.

### `20261230000000_walk_in_entry`

- **What it adds.** [Walk-in entry](EVENT_GROUPS.md#walk-in-entry) for events
  in an event group: the new enum type `EventEntryMode`
  (`REGISTRATION_ONLY`, `WALK_IN`, `BOTH`), `Event.entryMode` (default
  `REGISTRATION_ONLY`), nullable `Event.walkInPlaces`,
  `Event.stationCanAdmitWalkIns` and `Event.stationCanOverrideCapacity`
  (both default `false`), and `RSVP.isWalkIn` (default `false`), with the
  CHECK constraints `Event_walk_in_places_range`,
  `Event_walk_in_places_mode` and `RSVP_walk_in_needs_pass` (replaced by
  `RSVP_walk_in_shape` in `20270204150000_standalone_walk_ins`). No existing row
  changes: every event stays registration only and nobody is added by a scan
  until an organiser picks another entry mode.
- **Locks.** `ALTER TABLE` on `Event` and `RSVP` takes ACCESS EXCLUSIVE on
  each, held until commit through the CHECK validations (one scan of `Event`
  and one of `RSVP`). The new columns have constant defaults or none, so
  nothing is rewritten, but reads and writes of both tables, including
  registration and check-in, wait for it: typically a few seconds on a large
  instance. Run it outside doors-open hours and follow the lock checklist in
  [production operations](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **Rollback.** The previous release's Prisma client never selects the new
  columns, so an image-only rollback keeps working, with these effects:
  every event behaves as registration only again (scans answer "Not
  registered for this event"), walk-in-only events take online registrations
  again through the group page, held walk-in places are released to online
  registration, and undoing a walk-in's check-in keeps its registration.
  Walk-in registrations stay as ordinary confirmed pass registrations. To see
  which events use walk-ins first:

  ```sql
  SELECT count(*) FROM "Event" WHERE "entryMode" <> 'REGISTRATION_ONLY';
  ```

  The new enum values are only in the new columns, which the previous
  release never reads. The columns can stay; rolling forward picks the
  settings up again.

### `20270102000000_legal_pages`

- **What it adds.** [Editable legal pages](CONFIGURATION.md#legal-pages): on
  `InstanceSetting`, nullable `privacyPolicyBody`,
  `privacyPolicyBodyUpdatedAt`, `termsBody` and `termsUpdatedAt`. No enum
  changes, no constraints, no backfill and no existing row changes: with
  nothing saved, `/privacy` and `/terms` read exactly as before.
- **Locks.** `ALTER TABLE "InstanceSetting"` takes a brief ACCESS EXCLUSIVE
  lock on the one-row settings table; the columns have no default, so
  nothing is rewritten.
- **Rollback.** The previous release's Prisma client never selects the new
  columns, so an image-only rollback keeps working: `/privacy` and `/terms`
  show the built-in text again (the privacy page with its saved privacy
  settings) and the saved text is ignored. The columns can stay; rolling
  forward shows the saved text again.

### `20270103000100_mfa_attempt_lockout`

- **What it adds.** On `User`, `mfaFailedAttempts` (integer, default 0) and
  nullable `mfaLastFailedAt`: consecutive wrong authenticator or recovery
  codes and the time of the latest one (`lib/mfaLockout.ts`). A correct code
  resets them. No enum changes, no constraints, no backfill.
- **Locks.** `ALTER TABLE "User"` takes a brief ACCESS EXCLUSIVE lock. The
  integer column has a constant default and the other is nullable, so no row
  is rewritten.
- **Rollback.** The previous release never reads the columns, so an
  image-only rollback keeps working without the code-entry pause. The columns
  can stay; rolling forward uses them again.

### `20270103000200_mobile_refresh_token_history`

- **What it adds.** A new table `MobileRefreshTokenHistory` (SHA-256 digests
  of refresh tokens a rotation replaced, per mobile session, cascading with
  the session) with an index on `sessionId`. A stale refresh token presented
  again is then recognised as a copy and ends the session. No changes to
  existing rows.
- **Locks.** Creating the table and its index takes no lock on existing
  tables; adding the foreign key briefly blocks writes to `MobileSession`.
- **Rollback.** The previous release never reads the table, so an image-only
  rollback keeps working with its older reuse check. The table can stay;
  rows are removed with their sessions and by retention.

### `20270103000500_outbox_organisation`

- **What it adds.** Nullable `OutboxMessage.organisationId` and two indexes
  (`organisationId`; `status, kind, createdAt`), the new `DeliveryTurn` table
  (when the email and webhook queues last served each organisation) and
  `RSVP.guestSelfSignUp` (`NOT NULL DEFAULT false`, no rewrite). The new
  release records the organisation on every queued email and takes turns
  between organisations when sending. Rows queued before the migration keep
  NULL and are sent as one group, as before. Existing registrations keep
  `guestSelfSignUp = false`. No enum changes.
- **Locks.** Brief ACCESS EXCLUSIVE locks on `OutboxMessage` and `RSVP`
  (registration and check-in wait for the `RSVP` one until commit; nothing
  is rewritten); the two index builds block queueing new email until they
  finish (normally instant; see
  [production operations](production-operations.md) for pre-building them
  concurrently on a large backlog). Run it outside doors-open hours.
- **Rollback.** The previous release never selects the new columns or the
  table, so an image-only rollback keeps working and sends in its old order.
  Guest confirmations deferred by the new release keep their later
  `availableAt` and are sent then. The columns, indexes and table can stay.
- **Optional backfill.** Pending rows queued before the deploy share one
  group. To restore their per-organisation order, run after the deploy:

  ```sql
  UPDATE "OutboxMessage" m SET "organisationId" = COALESCE(e."organisationId", s."organisationId")
  FROM "RSVP" r LEFT JOIN "Event" e ON e."id" = r."eventId"
    LEFT JOIN "EventInstance" i ON i."id" = r."eventInstanceId" LEFT JOIN "EventSeries" s ON s."id" = i."eventSeriesId"
  WHERE m."status" = 'PENDING' AND m."organisationId" IS NULL AND r."checkInToken" = m."payload"->>'checkInToken';
  ```

### `20270103000600_broadcast_idempotency`

- **What it adds.** Nullable `EventBroadcast.idempotencyKey` with a unique
  index on (`eventId`, `createdByUserId`, `idempotencyKey`). No enum changes;
  existing broadcasts keep NULL.
- **Locks.** Brief ACCESS EXCLUSIVE lock on `EventBroadcast` and one index
  build over it.
- **Rollback.** The previous release never sets or reads the key, so an
  image-only rollback keeps working (without double-send protection). The
  column can stay.

### `20270103000700_org_invite_token_hash`

- **What it changes.** Organisation invite links are stored only as a
  SHA-256 digest: the migration adds `OrganisationInvite.tokenHash` (unique,
  with the `OrganisationInvite_token_hash_shape` CHECK) and hashes every
  stored `OrganisationInvite.token` into it. The raw `token` column stays
  `NOT NULL` for the previous release's Prisma client, but now holds only a
  placeholder (`hashed:<id>`; new invites get `hashed:<uuid>`), which
  contains `:` and so can never be a link token. A later release drops the
  column. The migration also adds `EventCollaborator.updatedAt` (existing
  rows take their `createdAt`), which co-organiser invite acceptance compares
  with the invite's age. Links already sent keep working with the new
  release, but an admin can no longer copy an existing link from the Members
  page: a link is shown once, when it is created.
- **Locks.** `ALTER TABLE` and one `UPDATE` of every row on
  `OrganisationInvite` and on `EventCollaborator`, each under ACCESS
  EXCLUSIVE until commit. Both tables are small and neither is used by
  registration or check-in; invite acceptance and the Members page wait for
  it, typically well under a second.
- **During a rolling deploy.** Old replicas keep working on the migrated
  schema. An invite link they create meanwhile is stored raw; the new
  release still accepts it once (it looks the raw value up, then hashes and
  clears it). To hash any such leftovers straight away, re-run the
  migration's idempotent `UPDATE` once every replica runs the new release:

  ```sql
  UPDATE "OrganisationInvite"
  SET "tokenHash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
      "token" = 'hashed:' || "id"
  WHERE "tokenHash" IS NULL AND "token" NOT LIKE 'hashed:%';
  ```

  `npm run db:verify` warns while unhashed invite links remain.
- **After the upgrade.** The previous release showed the newest open link
  to every admin, so a person who was an admin then may still hold a link
  someone else created. Revoking open links that predate the upgrade
  (Members, **Open links**) closes that.
- **Rollback.** An image-only rollback keeps working: the previous release
  reads the placeholder without error. Open links created before the
  rollback no longer work on it (it looks up raw tokens, and its accept
  action refuses the placeholder's `:`), and its Members page shows a
  placeholder URL for them: revoke them and create new links. Co-organiser
  grants and invites are unaffected; the new columns are ignored.

### `20270103000800_feedback_certificate_rules`

- **What it adds.** `EventFeedbackForm.certificateRequiresCheckIn` (default
  `false`): the organiser switch "Certificates only for guests who checked
  in". No enum changes, no constraints, and no existing row changes: every
  form keeps issuing certificates to confirmed guests until an organiser
  turns the switch on. The Prisma-side default of
  `EventFeedbackResponse.certificateToken` is also dropped; it never existed
  in the database, so it needs no SQL.
- **Locks.** `ALTER TABLE "EventFeedbackForm"` takes a brief ACCESS EXCLUSIVE
  lock on that table only (not a registration or check-in table). The
  constant default is stored without a rewrite; the migration is effectively
  instant.
- **Rollback.** The previous release's Prisma client never selects the new
  column, so an image-only rollback keeps working; it ignores the switch and
  issues certificates to every confirmed guest again. The previous release
  also shows certificate links on screen for an e-mail typed on the form
  again (the behaviour this release removes). The column can stay.

### Upload URL clean-up

Image fields now accept only the plain delivery path of an upload. Values
saved before this release may still hold an older shape (dot segments, a
query string, percent-encoding). Once, after deploying, report them and then
clear them with the migrator image and the application's environment:

```bash
docker run --rm --env-file /secure/path/yuyu.env \
  registry.example.com/yuyu-migrator:${YUYU_VERSION} \
  node scripts/clear-invalid-upload-urls.mjs          # report only
docker run --rm --env-file /secure/path/yuyu.env \
  registry.example.com/yuyu-migrator:${YUYU_VERSION} \
  node scripts/clear-invalid-upload-urls.mjs --apply  # clear them
```

On Kubernetes, run the same command in a one-off pod from the migrator image
with the release's environment, for example
`kubectl run yuyu-upload-urls --rm -it --restart=Never --image=<migrator image> --overrides='<pod spec with the release env>' -- node scripts/clear-invalid-upload-urls.mjs`.
The report prints row ids only. `--apply` refuses to run without
`NEXT_PUBLIC_BASE_URL` and stops without clearing anything when more than 10%
of a column would be cleared; check those rows by hand and add `--force` only
if they really are invalid. A cleared image simply disappears from its page.

### `20270103000900_series_schedule_delay_occurrence`

- **What it adds.** Nullable `EventScheduleItem.delayInstanceId`: the
  recurring-series occurrence a running-order delay was set for. No enum
  changes, no constraints and no foreign key. Existing non-zero delays are
  attached to their series' current or next occurrence, so a delay on a
  series running during the upgrade keeps showing there; on a series with no
  upcoming occurrence they stay unattached and stop showing.
- **Locks.** `ALTER TABLE "EventScheduleItem"` takes a brief ACCESS EXCLUSIVE
  lock (nullable column without a default: no rewrite), and the backfill
  updates only items with a non-zero delay. `EventScheduleItem` is not a
  registration or check-in table.
- **Rollback.** The previous release's Prisma client never selects the
  column, so an image-only rollback keeps working: a delay shows on every
  occurrence of the series again, as before. The column can stay.

### `20270104000000_parent_child_registration`

- **What it adds.** Parents registering their own children in one form
  ([Features](FEATURES.md), "Registering children";
  [Event groups](EVENT_GROUPS.md#registering-children)):
  `Event.allowChildren` and `EventGroup.allowChildren` (default `false`),
  `Event.maxChildrenPerRegistration` and
  `EventGroup.maxChildrenPerRegistration` (default 3, CHECKs
  `Event_max_children_range` and `EventGroup_max_children_range`, 1–10),
  nullable `Pass.age` (CHECK `Pass_age_range`, 0–24), `Pass.isChild`
  (default `false`), nullable `RSVP.guardianRsvpId` (foreign key to `RSVP`
  with `ON DELETE SET NULL`, index `RSVP_guardianRsvpId_idx`, CHECK
  `RSVP_guardian_child_key`: only a `child:%` attendee key may point at a
  parent's registration), and the nullable child snapshot and consent record
  `RSVP.guardianName`, `guardianEmail`, `guardianConsentAt` and
  `guardianConsentVersion` (CHECK `RSVP_child_guardian_recorded`: every
  `child:%` registration has the parent's email and the consent time and
  version). No enum changes. No existing row changes: every event and group
  keeps children off, every pass `isChild` false
  until an organiser turns it on, and `EventGroup.maxPeoplePerBooking` keeps
  its value as a legacy column (no longer shown or accepted for new
  bookings; bookings made with it keep working).
- **Locks.** `ALTER TABLE` on `Event`, `EventGroup`, `Pass` and `RSVP` takes
  ACCESS EXCLUSIVE on each, held until commit through the CHECK validations
  (one scan of each table, two of `RSVP` for its two CHECKs); the new columns have constant defaults or none,
  so nothing is rewritten. The `RSVP` index is built inside the same
  transaction with one scan of `RSVP`. Registration and check-in wait for
  the migration: run it outside doors-open hours and follow the lock
  checklist in
  [production operations](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **Outbox.** No new email kind. The `rsvp-confirmation` payload gains an
  optional `children` list of ticket tokens and an optional
  `childrenNotAdded` count, and the `rsvp-status` payload an optional
  `children` list; a worker of the previous release ignores them while both
  releases run (it sends the parent's ticket alone, and no "children were
  not added" note).
- **Rollback.** The previous release's Prisma client never selects the new
  columns, so an image-only rollback keeps working, with these effects: the
  children options disappear from the forms and dashboards (registrations
  with children are no longer accepted), the group page shows the old
  layout and offers **Me and others** again where `maxPeoplePerBooking` is
  above 1, and children already registered stay as ordinary registrations
  and passes (single-event children keep their `child:` keys and tickets;
  their parent link is not shown). Families stop moving as one unit: the
  previous release promotes, approves and cancels one registration at a
  time, so a family can be split after a rollback (a parent's cancellation
  no longer takes the children along). The previous release's organiser
  **Edit registration** rebuilds a guest's `attendeeKey` from the email, which
  the `RSVP_guardian_child_key` and `RSVP_child_guardian_recorded` CHECKs
  refuse on a child's row (or it collides with the parent's key), so editing
  a child's registration fails until rolling forward. To see what uses it
  first:

  ```sql
  SELECT count(*) FROM "Event" WHERE "allowChildren";
  SELECT count(*) FROM "EventGroup" WHERE "allowChildren";
  SELECT count(*) FROM "RSVP" WHERE "attendeeKey" LIKE 'child:%';
  SELECT count(*) FROM "Pass" WHERE "isChild";
  ```

  The columns can stay; rolling forward picks the settings up again.

### `20270105000000_event_group_short_code`

- **What it adds.** Short links for event groups
  ([Event groups](EVENT_GROUPS.md#short-links)): a nullable
  `EventGroup.shortCode` with the unique index `EventGroup_shortCode_key`,
  like `Event.shortCode`. No enum changes, no CHECKs, and no existing row
  changes: every group starts without a short link.
- **Locks.** `ALTER TABLE "EventGroup"` takes ACCESS EXCLUSIVE briefly; the
  column has no default, so nothing is rewritten, and the unique index is
  built with one scan of the (small) `EventGroup` table.
- **Rollback.** The previous release's Prisma client never selects the
  column, so an image-only rollback keeps working: group short links stop
  resolving (they show not-found) and the control disappears from the group
  page. Rolling forward makes the same codes work again. The column can stay.

### `20270110000000_page_analytics`

- **What it adds.** Cookieless page visit counts ([Features](FEATURES.md),
  "Page visits"): the tables `EventPageDailyStat` (primary key event and
  day, CHECK `EventPageDailyStat_counts_non_negative`) and
  `EventTrafficSource` (primary key event, day, source, medium and campaign,
  CHECKs `EventTrafficSource_counts_non_negative` and
  `EventTrafficSource_value_shape`), both with `ON DELETE CASCADE` foreign
  keys to `Event`, and `InstanceSetting.pageAnalyticsEnabled`
  (`NOT NULL DEFAULT true`). No enum changes and no existing row changes.
- **Locks.** The new tables are empty, so their CHECKs and indexes cost
  nothing; adding the two foreign keys takes a brief SHARE ROW EXCLUSIVE lock
  on `Event` (reads go on; writes wait for the catalogue change only).
  `ALTER TABLE "InstanceSetting"` has a constant default, so nothing is
  rewritten.
- **Rollback.** The previous release ignores the tables and the column, so
  an image-only rollback keeps working; visits are not counted while it
  runs, and the counts made before stay. Counters still waiting in Redis
  (`yuyu:pa:*`) expire after three days.

### `20270111000000_event_group_page_analytics`

- **What it adds.** Page visit counts for event group pages
  ([Event groups](EVENT_GROUPS.md#page-visits)): the tables
  `EventGroupPageDailyStat` (primary key group and day, CHECK
  `EventGroupPageDailyStat_counts_non_negative`) and `EventGroupTrafficSource`
  (primary key group, day, source, medium and campaign, CHECKs
  `EventGroupTrafficSource_counts_non_negative` and
  `EventGroupTrafficSource_value_shape`), both with `ON DELETE CASCADE`
  foreign keys to `EventGroup`. No new columns, no enum changes and no
  existing row changes.
- **Locks.** The new tables are empty, so their CHECKs and primary keys cost
  nothing; adding the two foreign keys takes a brief SHARE ROW EXCLUSIVE lock
  on `EventGroup` (reads go on; group edits and bookings wait for the
  catalogue change only). No registration or check-in table is touched.
- **Rollback.** The previous release ignores the tables, so an image-only
  rollback keeps working: group page visits are no longer counted (its
  `POST /api/visits` refuses a body with `g` and still answers an empty
  204), and the counts made before stay. Group counters still waiting in
  Redis (`yuyu:pa:g:*`, queued in `yuyu:pa:g:dirty`, which the previous
  release never reads) expire after three days. Event page counting is
  unchanged in both directions. The tables can stay.
### `20270113000000_rsvp_status_changes`

- **What it adds.** The registration status history ([Architecture](ARCHITECTURE.md),
  "Registration status history"): the `RsvpStatusChange` table (opaque ids,
  the two statuses, a text `reason` with the CHECK
  `RsvpStatusChange_known_reason`, `RsvpStatusChange_one_target` and
  `RsvpStatusChange_changed`, the crew and walk-in flags and the time; two
  indexes; no foreign keys), the functions `record_rsvp_status_change` and
  `delete_rsvp_status_history`, the trigger `rsvp_status_history` on `RSVP`
  and the cleanup triggers `rsvp_status_history_cleanup_event` on `Event`
  and `rsvp_status_history_cleanup_instance` on `EventInstance`. No enum
  changes, no existing row changes and no backfill: history starts at the
  upgrade, and the Analytics tab says from when.
- **Locks.** Creating the table and its indexes touches no existing table.
  Each `CREATE TRIGGER` takes a SHARE ROW EXCLUSIVE lock on `RSVP`, `Event`
  and `EventInstance` and holds it until the migration commits: reads go on,
  but registrations, cancellations, check-ins and event edits wait. Nothing
  is scanned, so the wait is the migration's own few milliseconds plus any
  long transaction already holding those tables. **Run it outside
  doors-open hours** and, as for every migration here, see the
  [lock checklist](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **Grants.** The trigger runs as the role that writes the registration. If
  the runtime role is separate from the migration role and does not get
  default privileges on new tables, grant it
  `SELECT, INSERT, DELETE ON "RsvpStatusChange"`. Without the grant nothing
  fails: the trigger logs `rsvp_status_history: change not recorded
  (SQLSTATE 42501)` as a warning and the registration write goes ahead
  unrecorded.
- **Rollback.** Image-only rollback is safe: the previous release never
  reads the table, and the trigger keeps recording its changes (with reason
  `unknown`, since the old code names none). A full rollback deletes the
  history only:

  ```sql
  DROP TRIGGER IF EXISTS "rsvp_status_history" ON "RSVP";
  DROP TRIGGER IF EXISTS "rsvp_status_history_cleanup_event" ON "Event";
  DROP TRIGGER IF EXISTS "rsvp_status_history_cleanup_instance" ON "EventInstance";
  DROP FUNCTION IF EXISTS "record_rsvp_status_change"();
  DROP FUNCTION IF EXISTS "delete_rsvp_status_history"();
  DROP TABLE IF EXISTS "RsvpStatusChange";
  DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270113000000_rsvp_status_changes';
  ```

  Drop the triggers first: a writer trigger without its table would only
  log warnings, but there is no reason to leave it.
- **Audit unchanged.** `AuditEvent` keeps its current rows: `RSVP_CANCELLED`
  still has no event id, and the `DB_RSVP_*` fallback rows are still
  written. The history is a separate read model, not an audit trail.

### `20270113000100_broadcast_delivery_counts`

- **What it adds.** Per-broadcast delivery counts ([Features](FEATURES.md),
  "Email reach"): nullable `EventBroadcast.deliveredCount`, `failedCount`
  and `skippedCount` with the CHECK `EventBroadcast_delivery_counts_shape`
  (all three null or all three set, none negative). Existing broadcasts keep
  NULL and show "Delivery not tracked"; broadcasts sent by the new release
  start at 0. No enum changes and no existing row changes. The campaign tags
  on broadcast links need no schema change (they reuse `EventTrafficSource`).
- **Locks.** `ALTER TABLE "EventBroadcast"` takes a brief ACCESS EXCLUSIVE
  lock on a small table written only when an organiser sends (no default, so
  no rewrite). The CHECK is added `NOT VALID` and then validated under SHARE
  UPDATE EXCLUSIVE, which does not block reads or writes; every existing row
  is NULL. `npm run db:verify` checks the columns and that the CHECK is
  validated.
- **Rolling update.** While both releases run, a message the previous
  release's worker finishes is not counted, so a broadcast sent during the
  overlap can show fewer delivered than it had (its counts then add up to
  less than its recipients; the Emails tab shows "sending" only for messages
  still in the queue). Broadcasts the previous release creates have no counts.
- **Rollback.** The previous release never selects the columns, so an
  image-only rollback keeps working; messages it sends are simply not
  counted, and its new broadcasts are untracked. To remove the columns:

  ```sql
  ALTER TABLE "EventBroadcast" DROP CONSTRAINT "EventBroadcast_delivery_counts_shape",
    DROP COLUMN "deliveredCount", DROP COLUMN "failedCount", DROP COLUMN "skippedCount";
  ```

### `20270113000200_form_analytics`

- **What it adds.** Registration form counts ([Features](FEATURES.md),
  "Registration form"): the tables `EventFormDailyStat` (primary key event
  and day, CHECK `EventFormDailyStat_counts_non_negative`) and
  `EventFormFieldDailyStat` (primary key event, day and question key, CHECKs
  `EventFormFieldDailyStat_counts_non_negative` and
  `EventFormFieldDailyStat_key_shape`), both with `ON DELETE CASCADE` foreign
  keys to `Event`. No enum changes and no existing row changes; the switch is
  the existing `InstanceSetting.pageAnalyticsEnabled`.
- **Locks.** The new tables are empty, so their CHECKs and primary keys cost
  nothing; adding the two foreign keys takes a brief SHARE ROW EXCLUSIVE lock
  on `Event` (reads go on; writes wait for the catalogue change only).
- **Rollback.** The previous release ignores both tables, so an image-only
  rollback keeps working; form use is not counted while it runs, and the
  counts made before stay. Counters still waiting in Redis (`yuyu:fa:*`)
  expire after three days. The tables can stay; if they must go,
  `DROP TABLE "EventFormFieldDailyStat", "EventFormDailyStat";` loses only
  these counts.
### `20270113000300_org_analytics_indexes`

- **What it adds.** Three indexes for organisation analytics with periods,
  filters and "Activity in" ([Features](FEATURES.md), "Organisation
  analytics"): `Event_organisationId_startDateTime_idx`,
  `RSVP_eventInstanceId_createdAt_idx` and
  `EventFeedbackResponse_formId_submittedAt_idx`, all
  `CREATE INDEX IF NOT EXISTS`. No table, column, constraint or enum
  changes, and no row changes.
- **Locks.** Each build takes a SHARE lock on its table: reads go on, writes
  wait. `Event` and `EventFeedbackResponse` build in moments. The `RSVP`
  index blocks registrations and check-ins until it is built, so run the
  migration outside doors-open hours. On a large instance, build the three
  indexes first with `CREATE INDEX CONCURRENTLY` and the same names (as for
  `20261026000000_large_event_indexes`); the migration is then a no-op.
- **Rollback.** The previous release does not use the indexes, so an
  image-only rollback keeps working. To remove them: `DROP INDEX
  "Event_organisationId_startDateTime_idx",
  "RSVP_eventInstanceId_createdAt_idx",
  "EventFeedbackResponse_formId_submittedAt_idx";`.

### `20270113000400_org_analytics_people_index`

- **What it adds.** `RSVP_attendeeKey_eventId_idx` on `RSVP("attendeeKey",
  "eventId")`, for "New and returning people" and the "New or returning"
  filter (one probe per person for an earlier place in the organisation).
  Kept in its own migration because it is the largest new index (one entry
  per registration) and adds a little write cost to every registration.
- **Locks.** A SHARE lock on `RSVP` while it builds, which blocks
  registrations and check-ins: run it outside doors-open hours, or build it
  first with `CREATE INDEX CONCURRENTLY "RSVP_attendeeKey_eventId_idx" ON
  "RSVP"("attendeeKey", "eventId");`, which makes the migration a no-op.
- **Rollback.** The previous release does not use it; an image-only rollback
  keeps working. Remove it with `DROP INDEX "RSVP_attendeeKey_eventId_idx";`
  (new vs returning then reads every registration of the organisation's
  events and may hit the 8-second statement timeout on large instances).

### `20270115000000_organisation_email_templates`

- **What it adds.** Organisation email templates ([Email templates](EMAIL_TEMPLATES.md)):
  the table `OrganisationEmailTemplate` (unique `(organisationId, kind)`,
  CHECKs `OrganisationEmailTemplate_kind_shape`, `_html_length`,
  `_subject_length` and `_accent_shape`), with an `ON DELETE CASCADE` foreign
  key to `Organisation` and an `ON DELETE SET NULL` key to `User`. No enum
  changes and no existing row changes. The release also adds the outbox kind
  `email-template-test` (listed in `OUTBOX_KINDS_ADDED_AFTER_1_0`).
- **Locks.** The table is empty; adding the two foreign keys takes a brief
  SHARE ROW EXCLUSIVE lock on `Organisation` and `User` for the catalogue
  change only.
- **Rollback.** The previous release ignores the table, so an image-only
  rollback keeps working: every email goes out in Yuyu's built-in design
  while it runs, and saved templates are used again after the roll-forward.
  A test send queued just before the rollback fails once on the older
  worker and is requeued by this release.

### `20270116000000_group_form_analytics`

- **What it adds.** Registration form counts for event group forms
  ([Event groups](EVENT_GROUPS.md#registration-form)): the tables
  `EventGroupFormDailyStat` (primary key group and day, CHECK
  `EventGroupFormDailyStat_counts_non_negative`) and
  `EventGroupFormFieldDailyStat` (primary key group, day and question key,
  CHECKs `EventGroupFormFieldDailyStat_counts_non_negative` and
  `EventGroupFormFieldDailyStat_key_shape`), both with `ON DELETE CASCADE`
  foreign keys to `EventGroup`. No new columns, no enum changes and no
  existing row changes; the switch is the existing
  `InstanceSetting.pageAnalyticsEnabled`.
- **Locks.** The new tables are empty, so their CHECKs and primary keys cost
  nothing; adding the two foreign keys takes a brief SHARE ROW EXCLUSIVE lock
  on `EventGroup` (reads go on; group edits and bookings wait for the
  catalogue change only). No registration or check-in table is touched.
- **Rollback.** The previous release ignores both tables, so an image-only
  rollback keeps working: group form use is no longer counted while it runs,
  and the counts made before stay. Group counters still waiting in Redis
  (`yuyu:fga:*`, which the previous release never reads) expire after three
  days. Event form counting is unchanged in both directions. The tables can
  stay; if they must go,
  `DROP TABLE "EventGroupFormFieldDailyStat", "EventGroupFormDailyStat";`
  loses only these counts.

### `20270201120000_event_badge_designs`

- **What it adds.** Shared badge designs ([Features](FEATURES.md), "Badge
  printing"; roadmap 5.2, step 1): the table `EventBadgeDesign` (unique
  `eventId`, CHECKs `EventBadgeDesign_design_object`, `_design_size` and
  `_version_positive`), with an `ON DELETE CASCADE` foreign key to `Event` and
  an `ON DELETE SET NULL` key to `User`. No enum values and no existing row
  changes. `npm run db:verify` checks the table, its CHECKs, index and keys.
- **Locks.** The table is empty; adding the two foreign keys takes a brief
  SHARE ROW EXCLUSIVE lock on `Event` and `User` for the catalogue change
  only, which does not block reads or writes of those rows.
- **Rollback.** The previous release ignores the table, so an image-only
  rollback keeps working: desks print with the design kept in their own
  browser, exactly as before, and the shared design is used again after the
  roll-forward. Nothing needs to be removed.

### `20270201120500_share_kits`

- **What it adds.** Share kit settings on the event page ([Features](FEATURES.md#share-kits)):
  `EventPage.shareKitsEnabled BOOLEAN NOT NULL DEFAULT false` and
  `EventPage.shareKitBackground TEXT NOT NULL DEFAULT 'ink'`, with the CHECK
  `EventPage_share_kit_background_known` (`ink`, `accent`, `light`, `cover`).
  No enum values, no new tables, no existing value changes. Kits start off
  for every event, existing ones included, so nothing changes until an
  organiser turns them on.
- **Locks.** Both columns have constant defaults, so `ADD COLUMN` changes the
  catalogue only (no table rewrite). Prisma applies the file as one
  transaction, so the ACCESS EXCLUSIVE lock on `EventPage` from `ADD COLUMN`
  is held until it commits, including while the CHECK (added `NOT VALID`) is
  validated. The lock is brief: the column is new and holds the constant
  default on every row, so the validation scan is trivial.
- **Rollback.** The previous release never reads the columns, so an
  image-only rollback keeps working; share kit routes simply do not exist
  there. To remove them: `ALTER TABLE "EventPage" DROP CONSTRAINT
  "EventPage_share_kit_background_known", DROP COLUMN "shareKitsEnabled",
  DROP COLUMN "shareKitBackground";` (organisers' kit settings are lost).

### `20270201140000_wallet_passes`

- **What it adds.** [Wallet passes](WALLET_PASSES.md), version 1: nullable
  `InstanceSetting` columns `appleWalletPassTypeId`, `appleWalletTeamId`,
  `appleWalletKeysEncrypted`, `appleWalletCertExpiresAt`,
  `googleWalletIssuerId`, `googleWalletAccountEmail` and
  `googleWalletKeyEncrypted`; `Organisation.walletPassesEnabled` (boolean,
  `NOT NULL DEFAULT false`, a catalogue-only change with no table rewrite);
  and nullable `Event.latitude` and `Event.longitude` (double precision) with
  the CHECK `Event_venue_coordinates` (both or neither, within range). No
  enum values, no backfill, no new outbox kind.
- **Locks.** `ALTER TABLE` on the one-row `InstanceSetting`, on
  `Organisation` and on `Event` takes ACCESS EXCLUSIVE on each until commit; the CHECK is added `NOT VALID`
  and validated in the same transaction, one scan of `Event` with every new
  value NULL. Event reads and writes, including registration, wait for it:
  quick, but run it outside doors-open hours.
- **Rollback.** The previous release ignores the columns, so an image-only
  rollback keeps working; wallet buttons disappear while it runs and come back
  after the roll-forward with the saved settings. To remove the schema:
  `ALTER TABLE "Event" DROP CONSTRAINT "Event_venue_coordinates", DROP COLUMN
  "latitude", DROP COLUMN "longitude";`, `ALTER TABLE "Organisation" DROP
  COLUMN "walletPassesEnabled";` and drop the seven `InstanceSetting`
  columns (this deletes saved wallet credentials, organisations' choices and
  venue coordinates).

### `20270208180000_session_check_in`

- **What it adds.** Session check-in ([Session check-in](SESSION_CHECK_IN.md)):
  `Event.sessionCheckIn` and `Event.stationSessionCheckIn` (`BOOLEAN NOT
  NULL DEFAULT false`), `CheckInList.sessionId` (nullable, unique, foreign
  key `ON DELETE CASCADE` to `EventSession`) and `CheckInList.stationEnabled`
  (`BOOLEAN NOT NULL DEFAULT false`); the `CheckInList_station_custom_only`
  CHECK; the two list source CHECKs widened to accept `venue-station`; and
  `CheckInList_eventId_active_name_key` re-created for organisers' own lists
  only (`... AND "sessionId" IS NULL`). No enum value, no backfill, no
  existing row change.
- **Locks.** `ADD COLUMN` with constant defaults is catalogue-only but takes
  ACCESS EXCLUSIVE on `Event` and `CheckInList` until the file commits. The
  CHECKs are added `NOT VALID`, so nothing scans `CheckInListRecord`,
  `CheckInListEvent` or `CheckInList` under that lock. The two index builds
  and the foreign key validation read `CheckInList` only (at most 30 open
  lists per event). Sub-second on a normal installation; like every
  migration touching `Event`, run it outside doors-open hours.
- **Mixed releases.** The previous release never reads the new columns and
  never writes `venue-station`. While both run, the old release would show
  session lists as ordinary lists on its desk (named after their sessions,
  allowing rename and archive there), and its station has no list access.
  Its list cap counts every list of the event, session lists included, so it
  refuses new organiser lists on an event with 30 or more lists in all. Its
  undo of a removed registration fails ("Could not restore this RSVP
  safely.") when the guest has a `venue-station` list check-in or more than
  30 list check-ins. Keep session check-in and station list access off until
  the old release is gone.
- **Rollback.** An image-only rollback is safe while no event has turned
  session check-in on: `SELECT count(*) FROM "Event" WHERE "sessionCheckIn";`
  and `SELECT count(*) FROM "CheckInList" WHERE "sessionId" IS NOT NULL;`. With
  session lists in place the old release still works but shows them among
  the organiser's lists; turn tracking off first (which archives them) to
  hide them from its desk. Archived session lists still count towards its
  30-list cap, so it may refuse new organiser lists on those events. Its undo
  snapshots accept only the old sources and at most 30 list check-ins, so
  Undo fails for a removed registration with a `venue-station` list check-in
  or more than 30 list check-ins (the snapshot holds the source as it was);
  restore such registrations before rolling back. To remove the change: drop the
  foreign key, the `sessionId` unique index and the four columns, restore the
  two source CHECKs without `venue-station` (after deleting or relabelling
  those rows), and re-create the active-name index without the `sessionId`
  condition (it fails while two open lists of one event share a name).
- **Check.** `npm run db:verify` reports the columns, the station CHECK, the
  cascading foreign key, the `sessionId` index, the narrowed name index and
  the `venue-station` source.

### `20270207160100_agenda_switch`

- **What it adds.** The organiser's personal agenda switch
  ([Features](FEATURES.md#personal-agenda)): `EventPage.agendaEnabled BOOLEAN
  NOT NULL DEFAULT false`. Agendas are off on every existing event until an
  organiser turns them on. No enum values, no backfill, no existing row
  change.
- **Locks.** `ADD COLUMN` with a constant default is catalogue-only (no
  rewrite, no scan) but takes ACCESS EXCLUSIVE on `EventPage` until the file
  commits; the wait is sub-second.
- **Mixed releases.** The previous release never reads the column. While both
  run, the old release shows no agenda at all (it predates it) and the new one
  shows agendas only where turned on. An image-only rollback is safe.
- **Rollback.** To remove it: `ALTER TABLE "EventPage" DROP COLUMN
  "agendaEnabled";` (organisers' choices are lost; guests' stars stay in
  `AgendaItem`).
- **Check.** `npm run db:verify` reports the column.

### `20270207160000_personal_agenda`

- **What it adds.** The personal agenda ([Features](FEATURES.md#personal-agenda)):
  the `AgendaItem` table (one row per starred session: registration id,
  session id, creation time; primary key `(rsvpId, sessionId)`, an index on
  `sessionId`, and foreign keys `ON DELETE CASCADE` to `RSVP` and
  `EventSession`). No enum values, no backfill, no change to an existing
  column, row or outbox kind.
- **Locks.** `CREATE TABLE` and its index touch no existing table. Each
  foreign key takes SHARE ROW EXCLUSIVE on `RSVP` and on `EventSession` while
  it validates the new, empty table, held until the file commits: reads
  continue, registrations, check-ins and programme edits wait a sub-second
  moment. Run it outside doors-open hours, like every migration that touches
  `RSVP`.
- **Mixed releases.** The previous release never reads the table; while both
  run, stars made on the new release are simply not shown by the old one, and
  deleting a registration or a session on either release still cascades. An
  image-only rollback is safe.
- **Rollback.** To remove it: `DROP TABLE "AgendaItem";` (every guest's
  starred sessions are lost; subscribed calendars drop the session entries at
  their next refresh).
- **Check.** `npm run db:verify` reports the table, its primary key, the
  session index and both cascading foreign keys.

### `20270204150000_standalone_walk_ins`

- **What it adds.** On-the-spot registration
  ([Features](FEATURES.md#on-the-spot-registration)): the
  `EventDoorRegistration` table (one row per event with a door registration
  link: key SHA-256 digest with a 64-hex CHECK and a unique index, minutes
  before the start it opens with a 0–1,440 CHECK, creation times;
  `ON DELETE CASCADE` to `Event`), `RSVP.registeredAtDoor BOOLEAN NOT NULL
  DEFAULT false`, and a relaxed walk-in rule: `RSVP_walk_in_needs_pass` (a
  walk-in is always a pass registration) is dropped and replaced by
  `RSVP_walk_in_shape` (a pass registration, or an event registration that is
  not crew and not a child) plus `RSVP_door_registration_shape`
  (`registeredAtDoor` only on a walk-in without a pass). Both new CHECKs are
  added `NOT VALID` and deliberately not validated: every existing row
  satisfies them already, and validating inside the migration's transaction
  would scan `RSVP` under ACCESS EXCLUSIVE. It also resets the walk-in
  settings (`entryMode`, `walkInPlaces`, both station switches) of events
  outside a group that kept them after leaving one; until now they were
  ignored there, and from this release they would apply. No enum values.
- **Locks.** The `UPDATE` takes row locks on those few events only. `ADD
  COLUMN` with a constant default and the CHECK changes take ACCESS
  EXCLUSIVE on `RSVP` until the file commits, without a rewrite or a scan.
  The foreign key takes SHARE ROW EXCLUSIVE on `Event` while it validates the
  new, empty table. All of it is sub-second; run it outside doors-open hours
  like every migration that touches `RSVP`.
- **Mixed releases.** The previous release never reads the table or the
  column and keeps refusing walk-in settings outside a group. Its
  `effectiveEntryMode` ignores the entry mode of events outside a group, so
  while both releases run an event with walk-ins on this release looks
  registration only to the old one (online registration stays open there,
  and its desks don't offer Add walk-in). Turn walk-ins on outside a group
  only after every replica runs this release.
- **Rollback.** An image-only rollback is safe as above. To remove the schema:
  set walk-ins back to registration only on events outside a group first
  (`UPDATE "Event" SET "entryMode" = 'REGISTRATION_ONLY', "walkInPlaces" = NULL,
  "stationCanAdmitWalkIns" = false, "stationCanOverrideCapacity" = false WHERE
  "eventGroupId" IS NULL;`), then `DROP TABLE "EventDoorRegistration"; ALTER
  TABLE "RSVP" DROP CONSTRAINT "RSVP_door_registration_shape", DROP
  CONSTRAINT "RSVP_walk_in_shape", DROP COLUMN "registeredAtDoor";`.
  Restoring `RSVP_walk_in_needs_pass` (`CHECK (NOT "isWalkIn" OR "passId" IS
  NOT NULL)`) fails while walk-ins outside a group exist: clear their
  `isWalkIn` flag first (`UPDATE "RSVP" SET "isWalkIn" = false WHERE
  "isWalkIn" AND "passId" IS NULL;`; they stay ordinary registrations).
- **Check.** `npm run db:verify` reports the table, its CHECKs, the unique
  index, the cascading foreign key, the column and both walk-in CHECKs.

### `20270204120000_calendar_feeds`

- **What it adds.** Calendar feeds ([Features](FEATURES.md#calendar-feeds)):
  `Event.calendarSequence INTEGER NOT NULL DEFAULT 0`, the
  `PersonalCalendarFeed` table (one row per account that made a personal
  feed link: user id, token SHA-256 digest with a 64-hex CHECK, creation and
  last-read times; unique on `userId` and `tokenHash`; `ON DELETE CASCADE`
  to `User`), and the `BEFORE UPDATE` trigger `Event_calendar_sequence`
  (function `bump_event_calendar_sequence`), which adds 1 to
  `calendarSequence` when an event's start, end, location, online flag or
  status changes. No enum values, no backfill, no existing value changes.
- **Locks.** `ADD COLUMN` with a constant default changes the catalogue only
  (no table rewrite) but takes ACCESS EXCLUSIVE on `Event` until the file
  commits; `CREATE TRIGGER` takes SHARE ROW EXCLUSIVE on `Event`, already
  covered by that lock. The foreign key takes SHARE ROW EXCLUSIVE on `User`
  while it validates the new, empty table. All of it is sub-second; run it
  outside doors-open hours like every migration that touches `Event`.
- **Mixed releases.** The previous release never reads the column or the
  table. The trigger keeps working under it (it only touches
  `calendarSequence` on that release's own event updates), so an image-only
  rollback is safe; the feed addresses simply 404 there.
- **Rollback.** To remove it: `DROP TRIGGER "Event_calendar_sequence" ON
  "Event"; DROP FUNCTION "bump_event_calendar_sequence"(); DROP TABLE
  "PersonalCalendarFeed"; ALTER TABLE "Event" DROP COLUMN
  "calendarSequence";` (people's feed links stop working; subscribed
  calendars keep their last copy).
- **Check.** `npm run db:verify` reports the column, the trigger, the table,
  its CHECK, both unique indexes and the cascading foreign key.

### `20270201141300_event_now_screen`

- **What it adds.** "Now and next" screen settings ([Features](FEATURES.md#now-and-next-screen)):
  the table `EventNowScreen` (primary key `eventId`, unique
  `displayTokenHash`, CHECKs `EventNowScreen_notice_length`,
  `_notice_single_line` and `_display_token_shape`), with an `ON DELETE
  CASCADE` foreign key to `Event`. No enum changes and no existing row
  changes; rows appear only when an organiser sets a notice or a display link.
- **Locks.** The table is empty; adding the foreign key takes a brief SHARE
  ROW EXCLUSIVE lock on `Event` (reads go on; writes wait for the catalogue
  change only).
- **Rollback.** The previous release ignores the table, so an image-only
  rollback keeps working: `/now` and `/display/` are not found while it runs
  and come back, with the saved notice and display link, after the
  roll-forward. Remove it with `DROP TABLE "EventNowScreen";` (display links
  are lost and must be created again).
- **Before deploying.** The new `/display/{token}` route takes over the
  path `/display/…`: an organisation whose slug is exactly `display` loses
  its event pages there (they answer "not found"); its `/display` home page
  keeps working. New slugs can't be `display` any more, but check existing
  data first. Organisers can't change a slug themselves, so if a row comes
  back, agree a new slug with the organisation's owner and rename it before
  deploying (links that used the old slug stop working either way):

  ```sql
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'display';
  -- Only if a row came back, with the agreed slug:
  -- UPDATE "Organisation" SET "slug" = '<new-slug>' WHERE "slug" = 'display';
  ```

### `20270208070000_google_sheets_sync`

- **What it adds.** Google Sheets sync ([Integrations](INTEGRATIONS.md#google-sheets);
  roadmap 7.2, second PR): the column
  `InstanceSetting.googleSheetsSyncEnabled BOOLEAN NOT NULL DEFAULT false`,
  the super admin's switch. No enum change, no new table, no new outbox kind;
  existing instances keep Google Sheets sync off. `npm run db:verify` checks
  the column.
- **Locks.** Adding a column with a constant default changes only the
  catalogue (no rewrite); it takes a brief ACCESS EXCLUSIVE lock on the
  single-row `InstanceSetting` table.
- **Operator steps (only to turn it on).** Enable the Google Sheets API (and
  optionally the Google Drive API) on the Google client's project, add
  `<NEXT_PUBLIC_BASE_URL>/api/integrations/google-sheets/callback` as an
  authorised redirect URI, publish the project's OAuth consent screen
  (**In production**; in **Testing** Google expires refresh tokens after
  7 days, so connections would need connecting again weekly), then turn on
  **Super admin → Settings → Google Sheets sync**.
- **Rollback.** An image-only rollback ignores the column: Google Sheets
  connections and syncs stay in the integrations tables and simply wait (the
  previous image ships no Google adapter), resuming after the roll-forward.
  To remove the column: `ALTER TABLE "InstanceSetting" DROP COLUMN
  "googleSheetsSyncEnabled";`.

### `20270206180000_integrations_framework`

- **What it adds.** The integrations framework ([Integrations](INTEGRATIONS.md);
  roadmap 7.2, first PR): the tables `IntegrationConnection`,
  `IntegrationSync`, `IntegrationSyncRow` and `IntegrationQuotaWindow`, with
  CHECKs `IntegrationConnection_account_label_length`,
  `IntegrationConnection_last_error_length`, `IntegrationSync_columns_count`,
  `IntegrationSync_last_error_length`, `IntegrationSync_failures_nonnegative`,
  `IntegrationSyncRow_version_positive` and
  `IntegrationQuotaWindow_used_nonnegative`; foreign keys to `Organisation`
  (cascade), `User` (set null), `Event` (cascade) and `RSVP`
  (`IntegrationSyncRow.rsvpId`, set null, indexed). Three **new enum types**:
  `IntegrationProvider` (`GOOGLE_SHEETS`, `NOTION`),
  `IntegrationConnectionStatus` (`ACTIVE`, `NEEDS_RECONNECT`) and
  `IntegrationSyncStatus` (`ACTIVE`, `ERROR`). No value is added to an existing
  enum, no existing row changes, and no new outbox kind. `npm run db:verify`
  checks the tables, the CHECKs, the two row-map indexes and the three
  foreign-key actions that matter.
- **Locks.** The tables are empty; adding the foreign keys takes a brief SHARE
  ROW EXCLUSIVE lock on `Organisation`, `User`, `Event` and `RSVP`. Reads
  continue, but inserts, updates and deletes on those tables wait while it is
  held, and the lock itself queues behind any long-running transaction, so
  migrate with a lock timeout (step 2 of the release checklist above).
  After the deploy, every registration delete also checks
  `IntegrationSyncRow` through the `rsvpId` index (an empty index until an
  organisation adds a sync).
- **Rollback.** The previous release never reads these tables or enum types,
  so an image-only rollback keeps working: syncs simply stop while it runs
  and resume, from the changes marked since, after the roll-forward (changes
  made while the older image runs are not marked; **Resync** catches them up).
  The new enum types are only used by the new tables, so no row an older
  image reads holds one of their values. To remove the schema:
  `DROP TABLE "IntegrationSyncRow", "IntegrationSync", "IntegrationConnection",
  "IntegrationQuotaWindow"; DROP TYPE "IntegrationSyncStatus",
  "IntegrationConnectionStatus", "IntegrationProvider";` (this deletes
  connected accounts' encrypted credentials and every sync; outside copies are
  untouched, and grants at the providers stay until revoked there).

### `20270207200400_notion_integration`

- **What it adds.** Notion sync ([Integrations](INTEGRATIONS.md#notion);
  roadmap 7.2): the nullable columns `InstanceSetting.notionClientId` and
  `InstanceSetting.notionClientSecretEncrypted` (the instance's Notion app,
  set in **Super admin → Settings → Notion app**), and the nullable
  `IntegrationSync.targetState` (what a sync's adapter keeps about its target,
  for Notion the ids of the properties Yuyu manages) with the CHECK
  `IntegrationSync_target_state_length` (at most 8,000 characters). No
  default, no backfill, no enum value. `npm run db:verify` checks the
  InstanceSetting columns and the CHECK.
- **Locks.** `ADD COLUMN` without a default changes only the catalogue: a
  brief ACCESS EXCLUSIVE lock on the one-row `InstanceSetting` table and on
  `IntegrationSync`, each waiting behind any open transaction on it. The
  CHECK scans `IntegrationSync` (one row per configured sync, all NULL) once
  under that lock. Migrate with the usual lock timeout.
- **Rollback.** An image-only rollback is safe: the previous release ignores
  the columns. Notion connections stay in `IntegrationConnection` and their
  syncs wait (the previous release has no Notion adapter) until the
  roll-forward. To remove the schema:
  `ALTER TABLE "InstanceSetting" DROP COLUMN "notionClientId", DROP COLUMN "notionClientSecretEncrypted";`
  and `ALTER TABLE "IntegrationSync" DROP COLUMN "targetState";`
  (this forgets the Notion app; connections made with it keep their tokens
  but can no longer be refreshed or revoked from Yuyu).
- **Outbound network.** Syncing to Notion needs outbound HTTPS from the app
  to `api.notion.com`. For **Connect with Notion**, register
  `NEXT_PUBLIC_BASE_URL/api/integrations/notion/callback` as the redirect URI
  of the Notion integration.

### `20270201141800_email_preferences`

- **What it adds.** Unsubscribe and email preferences, part 1
  ([Email preferences](EMAIL_PREFERENCES.md)): the table `EmailPreference`
  (HMAC email key, organisation, optional event, category, time) with CHECKs
  `EmailPreference_email_key_shape`, `_known_category` and
  `_announcements_organisation_wide`, the partial unique indexes
  `EmailPreference_organisation_scope_key` and `EmailPreference_event_scope_key`,
  three plain indexes (one on `emailKey`, for the personal export), and
  `ON DELETE CASCADE` foreign keys to `Organisation` and `Event`; and the
  column `EventBroadcast.essentialNotice BOOLEAN NOT NULL DEFAULT false` (an
  organiser-marked cancellation or move, delivered as essential mail). No enum
  values (the category is a string), no backfill. No new outbox kind; `OUTBOX_KINDS_ADDED_AFTER_1_1` is
  created empty for later roadmap kinds.
- **Locks.** The table is empty; adding the two foreign keys takes a brief
  SHARE ROW EXCLUSIVE lock on `Organisation` and `Event` for the catalogue
  change only, which blocks writes to those tables (event edits, not
  registrations or check-ins) for that moment. The new column has a constant
  default, so PostgreSQL 11+ adds it without rewriting `EventBroadcast`; the
  ACCESS EXCLUSIVE lock lasts only for the catalogue change.
- **Configuration.** Unsubscribe links need `NEXT_PUBLIC_BASE_URL` and
  `MFA_ENCRYPTION_KEY`, both already required in production. The email keys
  and tokens derive from `MFA_ENCRYPTION_KEY`: rotating it voids every stored
  opt-out and every unsubscribe link already sent.
- **Rollback.** The previous release ignores the table, so an image-only
  rollback keeps working. While it runs, its worker neither adds unsubscribe
  links and headers nor enforces opt-outs, so guests who unsubscribed may get
  organiser emails it delivers; their opt-outs apply again after the
  roll-forward. Recorded opt-outs are never lost by a rollback. The previous
  release ignores `essentialNotice` (it sends every broadcast to everyone
  anyway) and the `eventId` in invitation payloads.

### `20270206180100_organisation_followers`

- **What it adds.** Follow an organisation ([Followers](FOLLOWERS.md)): the
  table `OrganisationFollower` (organisation, optional account, normalised
  address, HMAC email key, confirmation time, source, confirmation token
  digest and expiry) with CHECKs `OrganisationFollower_known_source`,
  `_email_key_shape`, `_token_hash_shape` and `_email_trimmed`, unique indexes
  on `(organisationId, email)` and `confirmTokenHash`, four plain indexes, and
  `ON DELETE CASCADE` foreign keys to `Organisation` and `User`; and the
  nullable columns `Event.followersNotifiedAt` and
  `Event.followersNotifiedCount` (no default). No enum values (the source is
  text), no backfill. Two new outbox kinds, `follower-confirm` and
  `follower-new-event`, listed in `OUTBOX_KINDS_ADDED_AFTER_1_1`.
- **Locks.** The table is empty; the two foreign keys take a brief SHARE ROW
  EXCLUSIVE lock on `Organisation` and `User` for the catalogue change only.
  The two `Event` columns are nullable without a default, so PostgreSQL adds
  them without rewriting `Event`; the ACCESS EXCLUSIVE lock lasts only for
  the catalogue change.
- **Configuration.** None. Follower email keys derive from
  `MFA_ENCRYPTION_KEY` like email preferences; rotating it means an
  unsubscribe no longer finds the follow to end (the opt-out itself still
  stops the emails at delivery).
- **Rollback.** No enum values, so an image-only rollback keeps working: the
  previous release ignores the table and columns. A previous-release worker
  fails any `follower-confirm` or `follower-new-event` row it claims; this
  release requeues them once after the roll-forward. To remove the feature's
  data entirely (not needed for a rollback): `DROP TABLE "OrganisationFollower";`
  and `ALTER TABLE "Event" DROP COLUMN "followersNotifiedAt", DROP COLUMN "followersNotifiedCount";`.
- **Before deploying.** The new `/follow/confirm/{token}` route takes over
  only `/follow/confirm/…`: an organisation whose slug is exactly `follow`
  keeps its home page and event pages, and loses only the sub-pages of an
  event whose slug is `confirm`. New slugs can't be `follow` any more; check
  existing data first:

  ```sql
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'follow';
  ```

### `20270205020000_speaker_call`

- **What it adds.** [Call for speakers](SPEAKER_CALL.md), part 1 (roadmap 4.4):
  the enums `SpeakerCallStatus`, `SpeakerProposalStatus`, `ProposalLevel` and
  `ProposalRecommendation`; the **new `EventPermission` value
  `REVIEW_PROPOSALS`**; and the tables `SpeakerCall` (unique `eventId`, CHECKs
  `SpeakerCall_intro_length`, `_max_proposals_range`, `_window_order`),
  `SpeakerCallFormat` (CHECKs `_name_length`, `_duration_range`,
  `_description_length`), `SpeakerCallField` (unique `(callId, key)`),
  `SpeakerProposal` (unique `manageTokenHash`, `eventSpeakerId` and
  `eventSessionId`; CHECKs `_title_length`, `_text_length`,
  `_submitter_shape`, `_manage_token_hash_shape`), `ProposalSpeaker` (CHECK
  `ProposalSpeaker_shape`), `ProposalAnswer` and `ProposalReview` (unique
  `(proposalId, reviewerUserId)`, CHECKs `_score_range`, `_comment_length`).
  Foreign keys cascade from `Event` and `User` (reviews), set null from
  `User` (proposals), `EventSpeaker` and `EventSession`, and use `NO ACTION`
  from a proposal to its format (formats in use are archived, never
  deleted). No existing column and no existing row changes; no backfill. The
  release also adds the outbox kind `proposal-received` (listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_1`, so a receipt an older worker failed is
  requeued once). `npm run db:verify` checks the tables, the main CHECKs and
  unique indexes.
- **Locks.** The tables are empty, so their indexes and CHECKs cost nothing.
  `ALTER TYPE "EventPermission" ADD VALUE` changes the catalogue only.
  Adding the foreign keys takes a brief SHARE ROW EXCLUSIVE lock on `Event`,
  `User`, `EventSpeaker` and `EventSession` (reads go on; writes to those
  tables wait for the catalogue change). No registration or check-in table
  is touched.
- **Ordering.** Named to sort after every migration on the base branch
  when it was written (`20270204120100_badge_print_runs`,
  `scripts/check-migration-order.mjs`); it depends on none of them.
- **Rollback (new enum value).** The previous release's Prisma client cannot
  read `REVIEW_PROPOSALS`. This release never lets anyone assign it (invites,
  grant changes and presets refuse it), so no row should hold it; check
  before an image-only rollback:

  ```sql
  SELECT count(*) FROM "EventCollaborator" WHERE 'REVIEW_PROPOSALS' = ANY(permissions);
  SELECT count(*) FROM "EventCollaboratorInvite" WHERE 'REVIEW_PROPOSALS' = ANY(permissions);
  SELECT count(*) FROM "CollaboratorPreset" WHERE 'REVIEW_PROPOSALS' = ANY(permissions);
  ```

  When all are 0, the previous release keeps working on the migrated schema
  and ignores the new tables: call pages and `/proposal/` links are not found
  while it runs, its worker fails a queued `proposal-received` receipt (this
  release requeues it once after the roll-forward, within seven days), and
  calls and proposals come back unchanged after the roll-forward. If a row
  does hold the value (only possible once a later release makes it
  assignable), remove it first:

  ```sql
  BEGIN;
  DELETE FROM "EventCollaborator" WHERE permissions = ARRAY['REVIEW_PROPOSALS']::"EventPermission"[];
  UPDATE "EventCollaborator" SET permissions = array_remove(permissions, 'REVIEW_PROPOSALS'::"EventPermission") WHERE 'REVIEW_PROPOSALS' = ANY(permissions);
  DELETE FROM "EventCollaboratorInvite" WHERE permissions = ARRAY['REVIEW_PROPOSALS']::"EventPermission"[];
  UPDATE "EventCollaboratorInvite" SET permissions = array_remove(permissions, 'REVIEW_PROPOSALS'::"EventPermission") WHERE 'REVIEW_PROPOSALS' = ANY(permissions);
  DELETE FROM "CollaboratorPreset" WHERE permissions = ARRAY['REVIEW_PROPOSALS']::"EventPermission"[];
  UPDATE "CollaboratorPreset" SET permissions = array_remove(permissions, 'REVIEW_PROPOSALS'::"EventPermission") WHERE 'REVIEW_PROPOSALS' = ANY(permissions);
  COMMIT;
  ```

  PostgreSQL cannot drop an enum value; the value and tables can stay.
- **Proposal review (call for speakers, part 2; no migration).** The
  release with proposal review makes `REVIEW_PROPOSALS` assignable (the
  **Review proposals** co-organiser grant, invites and presets) and starts
  writing `ProposalReview` rows. It adds no schema change. Rolling back to
  the part 1 release keeps working: that release reads the value, treats it
  as an isolated grant that opens nothing (reviewers lose access until the
  roll-forward) and ignores the reviews, which come back unchanged. While it
  runs, an owner who edits such a co-organiser's grants must leave out
  **Review proposals** (the older release refuses it). Rolling back further,
  to a release without the enum value, needs the counts above to be 0 first:
  run the removal block, which now finds rows.
- **Before deploying.** The new `/proposal/{token}` route takes over the
  path `/proposal/…`: an organisation whose slug is exactly `proposal` loses
  its event pages there (they show "This link is no longer valid"); its
  `/proposal` home page keeps working. New slugs can't be `proposal` any
  more, but check existing data first. Organisers can't change a slug
  themselves, so if a row comes back, agree a new slug with the
  organisation's owner and rename it before deploying (links that used the
  old slug stop working either way):

  ```sql
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'proposal';
  -- Only if a row came back, with the agreed slug:
  -- UPDATE "Organisation" SET "slug" = '<new-slug>' WHERE "slug" = 'proposal';
  ```

### `20270209060000_proposal_decisions`

- **What it adds.** [Call for speakers](SPEAKER_CALL.md#decisions), part 3:
  a new enum type `ProposalDecision` (`ACCEPTED`, `WAITLISTED`, `REJECTED`)
  and four nullable columns on `SpeakerProposal`: `decision`,
  `decisionSentAt`, `respondedAt` and `responseTokenHash` (unique index
  `SpeakerProposal_responseTokenHash_key`, CHECK
  `SpeakerProposal_response_token_hash_shape`), plus CHECK
  `SpeakerProposal_decision_pending_only` (a decision only while the status
  is `SUBMITTED` or `WAITLISTED`). It also swaps the unique index
  `SpeakerProposal_eventSpeakerId_key` for the plain index
  `SpeakerProposal_eventSpeakerId_idx`: one submitter's confirmed proposals
  in a call now share one programme speaker. No backfill; no existing row
  changes. The release also adds the outbox kinds `proposal-accepted`,
  `proposal-waitlisted` and `proposal-rejected` (essential, listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_1`). `npm run db:verify` checks the two CHECKs
  and the index.
- **Locks.** `ADD COLUMN` without a default is a catalogue change (a brief
  ACCESS EXCLUSIVE lock on `SpeakerProposal` only). Both CHECKs are added
  `NOT VALID` and then validated (SHARE UPDATE EXCLUSIVE: reads and writes
  go on). The unique index is built in the migration transaction (SHARE
  lock on `SpeakerProposal`, so proposal writes wait while it builds; the
  table holds hundreds of rows per call, so milliseconds); the plain
  `eventSpeakerId` index is built the same way before the unique one is
  dropped. No registration, check-in or event table is touched.
- **Ordering.** Named to sort after every migration on the integration
  branch and the open pull requests when it was written
  (`scripts/check-migration-order.mjs`); it depends only on
  `20270205020000_speaker_call`.
- **Rollback.** No existing enum gains a value: the `SpeakerProposalStatus`
  values this release starts writing (`ACCEPTED`, `WAITLISTED`, `REJECTED`,
  `CONFIRMED`, `DECLINED`) already exist since `20270205020000_speaker_call`,
  and the previous release's Prisma client never selects the new columns.
  An image-only rollback therefore keeps working: proposals show their
  status, an unsent decision waits unseen, the acceptance link
  (`responseTokenHash`) is not recognised (the speaker's original manage
  link still works, and signed-in speakers find the proposal on the call
  page, though the older release has no Confirm button), and a queued
  decision email fails once in the older worker and is requeued after the
  roll-forward (within seven days). The columns, enum and constraints can
  stay. Don't recreate the unique `eventSpeakerId` index once two proposals
  share a speaker; the older release never relies on it.

### `20270204100000_custom_roles`

- **What it adds.** [Custom roles](PERMISSIONS.md#custom-roles): the tables
  `OrganisationRole` (CHECKs `OrganisationRole_name_length`,
  `_description_length`, `_permissions_count`; partial unique index
  `OrganisationRole_organisationId_active_name_key` on
  `(organisationId, lower(name))` for active roles) and `CollaboratorPreset`
  (unique `(organisationId, name)`, CHECKs `CollaboratorPreset_name_length`
  and `_permissions_count`), both `ON DELETE CASCADE` from `Organisation`;
  nullable `Membership.customRoleId` and `OrganisationInvite.customRoleId`
  (`ON DELETE SET NULL`) with the CHECKs `Membership_custom_role_member_only`
  and `OrganisationInvite_custom_role_member_only`, and the index
  `Membership_customRoleId_idx`. No enum values and no backfill: every
  existing membership keeps `customRoleId` NULL and exactly its access.
- **Locks.** `ALTER TABLE` on `Membership` and `OrganisationInvite` takes a
  brief ACCESS EXCLUSIVE lock each (no default, no rewrite); the two CHECKs
  are added `NOT VALID` and validated in the same transaction, a scan of
  those small tables under that lock. The foreign keys take a SHARE ROW
  EXCLUSIVE lock on `Organisation`, `OrganisationRole`, `Membership` and
  `OrganisationInvite` until commit. No registration or check-in table is
  touched.
- **Rollback.** The previous release ignores the tables and columns, so an
  image-only rollback keeps working, but **members with a custom role fall
  back to the plain Member role** while it runs (the old checks look at the
  role only), and the old checks still treat owners and admins as before.
  Nothing is lost: the roles and assignments apply again after the
  roll-forward. Roles archived or changed meanwhile cannot be changed from
  the old release, which has no screen for them.

### `20270204120100_badge_print_runs`

- **What it adds.** Bulk badge printing ([Features](FEATURES.md), "Bulk badge
  printing"; roadmap 5.2, steps 2 to 4): the tables `BadgePrint` (CHECKs
  `BadgePrint_badge_count_range`, `_known_layout` and `_known_sort`; index on
  `eventId, createdAt`) and `BadgePrintItem` (primary key on run and place,
  unique run and registration, index on `rsvpId`, CHECK
  `BadgePrintItem_position_range`), with `ON DELETE CASCADE` keys to `Event`,
  `RSVP` and the run and an `ON DELETE SET NULL` key to `User`. No enum
  values, no existing row changes and no tokens. `npm run db:verify` checks
  the tables, CHECKs, indexes and keys.
- **Locks.** Both tables are new and empty; adding the four foreign keys takes
  a brief SHARE ROW EXCLUSIVE lock on `Event`, `User` and `RSVP` for the
  catalogue change only, which does not block reads or writes of those rows.
- **Rollback.** The previous release ignores both tables, so an image-only
  rollback keeps working: the Print badges page and its runs are gone while
  it runs (badges still print one at a time at the desk), and the recorded
  runs are there again after the roll-forward. Nothing needs to be removed.

### `20270204130000_volunteer_shifts`

- **What it adds.** [Volunteer shifts](VOLUNTEER_SHIFTS.md): the enum
  `CrewShiftAssignmentStatus` (`ASSIGNED`, `SIGNED_UP`, `CANCELLED`), the
  value `MANAGE_VOLUNTEERS` on `EventPermission`, the boolean
  `Event.crewShiftSignupEnabled` (`NOT NULL DEFAULT false`, a catalogue-only
  change with no rewrite), the tables `CrewShift` and `CrewShiftAssignment`
  (CHECKs `CrewShift_times`, `CrewShift_people_needed`,
  `CrewShiftAssignment_check_out`, `CrewShiftAssignment_hours_override`,
  `CrewShiftAssignment_removed`; composite foreign keys that carry
  `eventId`), and a unique index on
  `EventCrewMember(id, eventId)`. No backfill. New outbox kinds
  `crew-shift-schedule` and `crew-shift-change` (in
  `OUTBOX_KINDS_ADDED_AFTER_1_1`, so this release requeues them once if an
  older worker failed them; both are opt-out-able `event_messages`).
- **Locks.** The enum value takes a brief lock on the type. `ALTER TABLE
  "Event"` takes ACCESS EXCLUSIVE until commit (no scan or rewrite).
  `CREATE UNIQUE INDEX` on `EventCrewMember` takes SHARE while it builds, so
  crew edits wait for a moment. The new tables start empty. Run it outside
  doors-open hours like any migration that touches `Event`.
- **Rollback.** The previous release cannot read an `EventCollaborator` row
  whose permissions include `MANAGE_VOLUNTEERS` (its Prisma client fails on
  the unknown enum value, so that co-organiser's dashboards throw). Before an
  image-only rollback, check:

  ```sql
  SELECT count(*) FROM "EventCollaborator" WHERE 'MANAGE_VOLUNTEERS' = ANY(permissions);
  ```

  When it is 0, an image-only rollback is safe: the older release ignores
  the shift tables and the new column, and its outbox worker fails any
  queued shift email (requeued once after the roll-forward). Otherwise
  remove the grant first, accepting that those co-organisers lose shift
  access:

  ```sql
  BEGIN;
  DELETE FROM "EventCollaborator" WHERE permissions = ARRAY['MANAGE_VOLUNTEERS']::"EventPermission"[];
  UPDATE "EventCollaborator"
  SET permissions = array_remove(permissions, 'MANAGE_VOLUNTEERS'::"EventPermission")
  WHERE 'MANAGE_VOLUNTEERS' = ANY(permissions);
  COMMIT;
  ```

  To remove the schema entirely (this deletes every shift and assignment):
  `DROP TABLE "CrewShiftAssignment"; DROP TABLE "CrewShift"; DROP TYPE
  "CrewShiftAssignmentStatus"; DROP INDEX "EventCrewMember_id_eventId_key";
  ALTER TABLE "Event" DROP COLUMN "crewShiftSignupEnabled";`. PostgreSQL
  cannot drop an enum value, so `MANAGE_VOLUNTEERS` stays in the type
  (unused once the grants are removed).

### `20270204130100_retention_policies`

- **What it adds.** [Retention policies](RETENTION.md) (roadmap 2.3, off by
  default): nullable `Organisation.retentionGuestMonths`,
  `retentionAnswerMonths` and `retentionFeedbackTextMonths` (CHECK
  `Organisation_retention_months_offered`), `Event.retentionMonths` (CHECK
  `Event_retention_months_offered`), `InstanceSetting.retentionMaxGuestMonths`
  and `auditLogRetentionMonths` (CHECKs `InstanceSetting_retention_max_offered`
  and `InstanceSetting_audit_retention_offered`), and the table
  `RetentionState` (CHECK `RetentionState_one_target`; unique `eventId`,
  `eventGroupId` and `eventInstanceId`; index `RetentionState_noticeBatch_idx`;
  every foreign key `ON DELETE CASCADE`), and the nullable
  `OperationalHeartbeat.resumeAfter` (the retention job's hand-over cursor;
  older releases never read it). No enum values, no backfill and no existing row changes. The
  release also adds the outbox kind `retention-notice` (listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_1`) and the `OperationalHeartbeat` row
  `retention-policies`, written on the first scheduler pass. `npm run
  db:verify` checks the columns, the table, its CHECKs, indexes and keys.
- **Locks.** Each `ALTER TABLE` takes a brief ACCESS EXCLUSIVE lock on
  `Event`, `Organisation` or the one-row `InstanceSetting` until commit; the
  `Event` and `Organisation` CHECKs are added `NOT VALID` and validated in the
  same transaction over all-NULL columns, so registration waits only for the
  scan of `Event` (run it outside doors-open hours on a very large instance).
  The new table's foreign keys take a brief SHARE ROW EXCLUSIVE lock on
  `Organisation`, `Event`, `EventGroup` and `EventInstance`. Adding
  `OperationalHeartbeat.resumeAfter` is a catalogue change on a table of a
  few rows.
- **After the upgrade.** Nothing changes until an owner or the super-admin
  chooses a period. The first daily run happens on the first scheduler pass;
  Super admin → Operations shows when it last completed.
- **Rollback.** The previous release ignores the columns and the table, so an
  image-only rollback keeps working (no retention runs while it is in place).
  Remove the schema only if you must, after rolling back the image:
  `DROP TABLE "RetentionState"; ALTER TABLE "OperationalHeartbeat" DROP COLUMN "resumeAfter";
  ALTER TABLE "Event" DROP COLUMN "retentionMonths";
  ALTER TABLE "Organisation" DROP COLUMN "retentionGuestMonths", DROP COLUMN
  "retentionAnswerMonths", DROP COLUMN "retentionFeedbackTextMonths"; ALTER
  TABLE "InstanceSetting" DROP COLUMN "retentionMaxGuestMonths", DROP COLUMN
  "auditLogRetentionMonths";` and delete the migration's row from
  `_prisma_migrations`. Removed personal details cannot be restored except
  from a backup.
### `20270204130200_sponsor_portal`

- **What it adds.** [Sponsor portal](SPONSOR_PORTAL.md), part 1: the
  `EventPermission` value `MANAGE_SPONSORS`, the enum types
  `SponsorRevisionStatus` and `SponsorDeliverableStatus`, and the tables
  `EventSponsorContact` (unique `portalTokenHash` and `(sponsorId, email)`;
  CHECKs `EventSponsorContact_token_digest_shape` and `_email_lower`),
  `EventSponsorRevision` (CHECK `EventSponsorRevision_review_shape`; partial
  unique index `EventSponsorRevision_one_pending`), `EventSponsorDeliverable`
  and `EventSponsorDeliverableSubmission` (unique `(deliverableId,
  sponsorId)`; CHECK `EventSponsorDeliverableSubmission_file_shape`), with
  `ON DELETE CASCADE` keys to `EventSponsor`, `Event` and
  `EventSponsorDeliverable` and `ON DELETE SET NULL` keys to
  `EventSponsorContact` and `User`. No existing row changes and no backfill.
  New outbox kinds `sponsor-portal-invite` and `sponsor-share-kit` (listed
  for the once-only requeue).
- **Locks.** The tables are new and empty. Adding their foreign keys takes a
  brief SHARE ROW EXCLUSIVE lock on `EventSponsor`, `Event`,
  `EventSponsorContact` and `User` for the catalogue change only, which does
  not block reads or writes of those rows. `ALTER TYPE "EventPermission" ADD
  VALUE` takes a brief lock on the type; the value is not used inside the
  migration, so it runs in the migration transaction on PostgreSQL 12 and
  later.
- **Rollback.** The previous release ignores the tables, but its Prisma
  client cannot read `MANAGE_SPONSORS`: once that grant is saved on any
  co-organiser or pending invitation, the previous release's dashboards and
  invitation pages fail for them. Before an image-only rollback, check
  `SELECT count(*) FROM "EventCollaborator" WHERE 'MANAGE_SPONSORS' =
  ANY(permissions);` and the same for `"EventCollaboratorInvite"`. If either
  is not 0, remove the value (co-organisers keep their other grants; one whose
  only grant it was loses access):

  ```sql
  BEGIN;
  DELETE FROM "EventCollaborator" WHERE permissions = ARRAY['MANAGE_SPONSORS']::"EventPermission"[];
  UPDATE "EventCollaborator" SET permissions = array_remove(permissions, 'MANAGE_SPONSORS'::"EventPermission") WHERE 'MANAGE_SPONSORS' = ANY(permissions);
  DELETE FROM "EventCollaboratorInvite" WHERE permissions = ARRAY['MANAGE_SPONSORS']::"EventPermission"[];
  UPDATE "EventCollaboratorInvite" SET permissions = array_remove(permissions, 'MANAGE_SPONSORS'::"EventPermission") WHERE 'MANAGE_SPONSORS' = ANY(permissions);
  COMMIT;
  ```

  Portal links stop working while the previous release runs (it has no
  `/sponsor` route) and work again after the roll-forward; a queued portal
  or share kit email the previous worker fails is requeued once by this
  release. To remove the schema: drop the four tables, then the two enum
  types (the enum value itself cannot be dropped in place; it is harmless
  once no row uses it). This deletes contacts, proposed changes,
  deliverables and the records of sent files; delete the objects under
  `organisations/*/sponsor-files/` as well.
- **Before deploying.** The new `/sponsor/{token}` route takes over the
  path `/sponsor/…`: an organisation whose slug is exactly `sponsor` loses
  its event pages there (they answer "not found"); its `/sponsor` home page
  keeps working. New slugs can't be `sponsor` any more, but check existing
  data first and, if a row comes back, agree a new slug with the
  organisation's owner and rename it before deploying:

  ```sql
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'sponsor';
  -- Only if a row came back, with the agreed slug:
  -- UPDATE "Organisation" SET "slug" = '<new-slug>' WHERE "slug" = 'sponsor';
  ```
### `20270209070000_api_idempotency_keys`

- **What it adds.** [Machine API writes](API.md#idempotency): the
  `ApiIdempotencyKey` table (SHA-256 digests of a client's key and request,
  the stored response, created and expiry times) with the CHECKs
  `ApiIdempotencyKey_digest_length`, `ApiIdempotencyKey_response_shape` and
  `ApiIdempotencyKey_expiry_after_creation`, the unique index
  `ApiIdempotencyKey_apiClientId_keyHash_key`, the index
  `ApiIdempotencyKey_expiresAt_idx` and the foreign key
  `ApiIdempotencyKey_apiClientId_fkey` to `ApiClient` (`ON DELETE CASCADE`).
  No enum values, no backfill, no new outbox kind, no existing row changes.
- **Locks.** Only the new, empty table is created and indexed; the foreign
  key takes a brief SHARE ROW EXCLUSIVE lock on `ApiClient` (client edits
  wait an instant; API reads only select it). Safe at any time.
- **Rollback.** The previous release has no write routes and never reads the
  table, so an image-only rollback keeps working; clients then get `404` or
  `405` for writes. Rows expire within 24 hours, and the previous release's
  retention pass does not remove them: drop the table once it is no longer
  needed (`DROP TABLE "ApiIdempotencyKey";`). API check-ins already in the
  door log keep source `'api'`, which the previous release reads (it is a
  CHECK value, not an enum value). Clients that hold the new write scopes
  keep them as stored strings, which the previous release ignores.

### `20270208040000_api_client_actor`

- **What it adds.** Groundwork for machine API writes ([API](API.md#writes)):
  nullable `CheckInEvent.actorApiClientId` (no default) with the index
  `CheckInEvent_actorApiClientId_idx` and the foreign key
  `CheckInEvent_actorApiClientId_fkey` to `ApiClient` (`ON DELETE SET
  NULL`); the value `'api'` in the `CheckInEvent_known_source` and
  `RsvpDayCheckIn_known_source` CHECKs (both dropped and re-added with the
  longer list); and the CHECK `CheckInEvent_api_actor_source` (only an `'api'`
  row names an API client). No enum values, no backfill, no new outbox kind.
  No route writes these values yet.
- **Locks.** `ALTER TABLE "CheckInEvent"` and `ALTER TABLE "RsvpDayCheckIn"`
  take ACCESS EXCLUSIVE on each until commit. The index build and the three
  CHECK validations each scan `CheckInEvent` (or `RsvpDayCheckIn`) once under
  that lock, and the foreign key briefly locks `ApiClient`; nothing is
  rewritten. Check-ins and undos wait until it commits: quick, but run it
  outside doors-open hours. On a large instance, pre-build the index first:
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "CheckInEvent_actorApiClientId_idx"
  ON "CheckInEvent"("actorApiClientId");` (the migration then skips it).
- **Rollback.** The previous release ignores the column and never writes
  `'api'`, so an image-only rollback keeps working. The new CHECK value is not
  an enum value, so no row stops the previous release from reading the door
  log; while no write routes exist there are no `'api'` rows. To remove the
  schema once no `'api'` row exists: `ALTER TABLE "CheckInEvent" DROP
  CONSTRAINT "CheckInEvent_api_actor_source", DROP CONSTRAINT
  "CheckInEvent_actorApiClientId_fkey", DROP COLUMN "actorApiClientId";` and
  re-add both known-source CHECKs without `'api'`.

### `20270208030000_sponsor_staff_passes`

- **What it adds.** [Sponsor portal](SPONSOR_PORTAL.md#staff-passes), part
  2: `EventSponsor.staffPassLimit INTEGER NOT NULL DEFAULT 0` (CHECK
  `EventSponsor_staff_pass_limit_range`, 0..100) and nullable
  `RSVP.sponsorId` (index `RSVP_sponsorId_idx`; foreign key
  `RSVP_sponsorId_fkey` to `EventSponsor`, `ON DELETE CASCADE`), with the
  CHECKs `RSVP_sponsor_staff_shape` (a staff pass is a confirmed one-off
  registration, not crew, a team member, a pass, a walk-in or a child, keyed
  `sponsor:…` or `removed:…`) and `RSVP_sponsor_key` (only staff passes use a
  `sponsor:` key). No enum values, no backfill, no new outbox kind (a staff
  pass's ticket is an `rsvp-confirmation`).
- **Locks.** One transaction. `ADD COLUMN` on `EventSponsor` and `RSVP` is
  stored without a rewrite but takes ACCESS EXCLUSIVE on each, held until
  commit, so every later step runs with both tables fully locked (adding the
  foreign key and CHECKs `NOT VALID` and validating them afterwards gives no
  lighter lock inside one transaction). The foreign key validation, the
  CHECK validations (one scan of `EventSponsor` and of `RSVP` each) and the
  index build (one scan of `RSVP`) all happen under that lock. Registration
  and check-in wait for the migration: run it in a quiet window on large
  instances.
- **Rollback.** The previous release ignores both columns, so an image-only
  rollback runs, with these effects while it runs: staff passes count against
  capacity again (an event can show as full or over its limit; nobody is
  moved or waitlisted), their guests can cancel them and organisers can edit
  or remove them in Guests · People (an edit that changes the status or the
  email fails on the CHECK: an email edit rewrites the key to `guest:…`),
  they are worded as ordinary confirmations, and the portal shows
  no staff section. Rolling forward restores everything. To remove the
  schema:

  ```sql
  BEGIN;
  DELETE FROM "RSVP" WHERE "sponsorId" IS NOT NULL; -- cancels every staff pass
  ALTER TABLE "RSVP" DROP CONSTRAINT "RSVP_sponsor_key", DROP CONSTRAINT "RSVP_sponsor_staff_shape", DROP CONSTRAINT "RSVP_sponsorId_fkey";
  DROP INDEX "RSVP_sponsorId_idx";
  ALTER TABLE "RSVP" DROP COLUMN "sponsorId";
  ALTER TABLE "EventSponsor" DROP CONSTRAINT "EventSponsor_staff_pass_limit_range", DROP COLUMN "staffPassLimit";
  COMMIT;
  ```

### `20270209100000_sponsor_report`

- **What it adds.** [Sponsor portal](SPONSOR_PORTAL.md#report), part 4:
  `EventSponsor.reportShared` (boolean, default false),
  `EventPageDailyStat.sponsorSectionViews` (integer, default 0; CHECK
  `EventPageDailyStat_sponsor_section_views_non_negative`, added `NOT VALID`
  and then validated) and the table `EventSponsorDailyStat` (primary key
  `(sponsorId, day)`, CHECK `EventSponsorDailyStat_counts_non_negative`,
  foreign key to `EventSponsor` `ON DELETE CASCADE`). No enum values, no
  backfill, no new outbox kind; no sponsor's portal changes until an
  organiser shares its report.
- **Locks.** One transaction. Both `ADD COLUMN`s have constant defaults, so
  neither rewrites its table, but each takes ACCESS EXCLUSIVE on
  `EventPageDailyStat` and `EventSponsor` until commit: the scheduler's page
  count flush and sponsor edits wait for the (short) commit. The CHECK
  validation scans `EventPageDailyStat` (one row per event and day) once under
  that lock. The new table's foreign key takes SHARE ROW EXCLUSIVE on
  `EventSponsor` with nothing to validate.
- **Rolling update.** The previous release's flush inserts page counts
  without the new column (the default applies); a Partners section view
  counter it takes from Redis during the overlap is dropped (a few
  best-effort counts). Its `POST /api/visits` refuses the new section view
  body with the usual empty 204, and its event page links sponsors straight
  to their websites, so `/out/sponsor/:id` is only requested by pages the new
  release rendered (an old replica that receives one answers its 404).
- **Rollback.** The previous release ignores the columns and the table, so an
  image-only rollback runs: while it runs, sponsor links go straight to the
  websites, nothing new is counted for the report and the portal shows no
  report; counts and sharing choices stay and reappear when rolling forward.
  To remove the schema (deletes every count and sharing choice):

  ```sql
  BEGIN;
  DROP TABLE "EventSponsorDailyStat";
  ALTER TABLE "EventPageDailyStat" DROP CONSTRAINT "EventPageDailyStat_sponsor_section_views_non_negative", DROP COLUMN "sponsorSectionViews";
  ALTER TABLE "EventSponsor" DROP COLUMN "reportShared";
  COMMIT;
  ```

### `20270208060000_sponsor_leads`

- **What it adds.** [Sponsor portal](SPONSOR_PORTAL.md#leads), part 3:
  nullable `EventSponsor.boothCode` (unique index `EventSponsor_boothCode_key`;
  CHECK `EventSponsor_booth_code_shape`, 22 base64url characters) and the table
  `SponsorLead` (unique `(sponsorId, rsvpId)`, indexes on `rsvpId` and
  `(sponsorId, consentAt)`; CHECKs `SponsorLead_shares_something` and
  `SponsorLead_consent_version_shape`; foreign keys to `EventSponsor` and
  `RSVP`, both `ON DELETE CASCADE`). No enum values, no backfill, no new
  outbox kind; every existing sponsor keeps lead capture off.
- **Locks.** One transaction. `ADD COLUMN` on `EventSponsor` (nullable, no
  default) is stored without a rewrite but takes ACCESS EXCLUSIVE on
  `EventSponsor` until commit; the unique index and the CHECK validation each
  scan that small table once under it. The new table's foreign keys take SHARE
  ROW EXCLUSIVE on `EventSponsor` and `RSVP` until commit: reads continue,
  registration and check-in writes wait for the (short) commit, and nothing is
  validated because `SponsorLead` is empty.
- **Rollback.** The previous release ignores the column and the table, so an
  image-only rollback runs: while it runs, the booth page is a 404, tickets
  show no **Share with sponsors**, the portal shows no **Leads** card and no
  one can withdraw (withdrawals wait for the roll forward); leads stay and
  reappear when rolling forward. To remove the schema (deletes every lead):

  ```sql
  BEGIN;
  DROP TABLE "SponsorLead";
  ALTER TABLE "EventSponsor" DROP CONSTRAINT "EventSponsor_booth_code_shape";
  DROP INDEX "EventSponsor_boothCode_key";
  ALTER TABLE "EventSponsor" DROP COLUMN "boothCode";
  COMMIT;
  ```

### `20270204150100_email_bounces`

- **What it adds.** Bounce and complaint handling, part 1
  ([Bounce handling](EMAIL_BOUNCES.md)): the tables `EmailSuppression` (HMAC
  email key, reason, source, organisation for complaints, expiry for soft
  bounces; CHECKs `EmailSuppression_email_key_shape`,
  `_complaint_organisation` and `_soft_bounce_expiry`; partial unique indexes
  `EmailSuppression_instance_key` and `EmailSuppression_organisation_key`),
  `EmailSoftBounce` (one row per message, unique `outboxMessageId`) and
  `EmailDeliveryDay` (daily counts; partial unique indexes
  `EmailDeliveryDay_instance_key` and `_organisation_key`), with
  `ON DELETE CASCADE` foreign keys to `Organisation`; the column
  `EventBroadcast.bouncedCount INTEGER NOT NULL DEFAULT 0` (CHECK
  `EventBroadcast_bounced_count_shape`); and the nullable columns
  `InstanceSetting.bounceAlertBasisPoints` and `complaintAlertBasisPoints`
  (CHECK `InstanceSetting_email_alert_thresholds`). No backfill, no new
  outbox kind.
- **New enum values (rollback note).** Two new enum types,
  `EmailSuppressionReason` (`HARD_BOUNCE`, `SOFT_BOUNCE`, `COMPLAINT`,
  `MANUAL`) and `EmailSuppressionSource` (`SMTP`, `BOUNCE_MAILBOX`,
  `PROVIDER_WEBHOOK`, `SUPER_ADMIN`). Only the new `EmailSuppression` table
  uses them, so the previous release never reads a row holding one and an
  image-only rollback is safe. To remove them after rolling back for good:
  `DROP TABLE "EmailSuppression"; DROP TYPE "EmailSuppressionReason"; DROP TYPE "EmailSuppressionSource";`
  (and `DROP TABLE "EmailSoftBounce", "EmailDeliveryDay";`,
  `ALTER TABLE "EventBroadcast" DROP CONSTRAINT "EventBroadcast_bounced_count_shape", DROP COLUMN "bouncedCount";`,
  `ALTER TABLE "InstanceSetting" DROP CONSTRAINT "InstanceSetting_email_alert_thresholds", DROP COLUMN "bounceAlertBasisPoints", DROP COLUMN "complaintAlertBasisPoints";`).
  Dropping the tables forgets every recorded bounce and complaint.
- **Locks.** The new tables are empty; adding the two foreign keys takes a
  brief SHARE ROW EXCLUSIVE lock on `Organisation` for the catalogue change
  only. The new columns have a constant default or none, so PostgreSQL 11+
  adds them without rewriting `EventBroadcast` or `InstanceSetting`; their
  CHECKs are added `NOT VALID` (no scan under the ACCESS EXCLUSIVE lock) and
  validated separately under SHARE UPDATE EXCLUSIVE, which blocks no reads or
  writes.
- **Configuration.** None. Classification needs no setup; suppressions are
  keyed from `MFA_ENCRYPTION_KEY`, already required in production (rotating
  it voids stored suppressions like stored opt-outs). The alert thresholds
  default to 5% and 0.3% and are set on Super admin → Email; alerts go to the
  existing alerts webhook.
- **Rollback.** The previous release ignores the tables and columns. While
  it runs, its worker retries hard bounces up to eight times, sends
  non-essential mail to suppressed addresses and does not count sent mail;
  recorded suppressions are kept and apply again after the roll-forward.

### `20270205153140_wallet_pass_updates`

- **What it adds.** [Wallet pass live updates](WALLET_PASSES.md#live-updates):
  `InstanceSetting.walletLiveUpdatesEnabled` (boolean, `NOT NULL DEFAULT
  false`, catalogue-only, no rewrite); new tables `WalletPass`,
  `WalletPassToken` and `WalletDeviceRegistration` (foreign keys to
  `Organisation` cascade, to `RSVP` and `Pass` `ON DELETE SET NULL`); the
  trigger function `wallet_pass_mark_changed()` with triggers on `RSVP`,
  `Event`, `EventPage`, `EventInstance`, `EventSeries`, `EventGroup`,
  `Organisation` and `Pass`, and `wallet_pass_source_removed()` on
  `WalletPass`. No enum values, no backfill, no new outbox kind. Nothing
  happens until a super admin turns live updates on; the triggers write only
  the (empty) `WalletPass` table and catch their own errors.
- **Locks.** One transaction. `ALTER TABLE "InstanceSetting"` (one row) takes
  ACCESS EXCLUSIVE briefly; the new tables' foreign keys take SHARE ROW
  EXCLUSIVE on `Organisation`, `RSVP` and `Pass`, and each `CREATE TRIGGER`
  takes SHARE ROW EXCLUSIVE on its table until commit, so registrations,
  check-ins and event edits wait. Nothing is scanned: sub-second, but run it
  outside doors-open hours.
- **Rolling deploy.** The previous release never reads the new tables; while
  both run, its writes still fire the triggers (harmless marks on an empty or
  unused table). A pass downloaded from the new release during the rollout
  may call the web service on an old replica, which answers 404: Wallet
  retries later.
- **Rollback.** Image-only rollback is safe: the old release ignores the
  column and tables, and live passes simply stop updating (their QR codes
  keep working). To remove the schema: drop the eleven `wallet_pass_*`
  triggers, the two functions, the three tables and the column (this forgets
  which passes were live; they stay static on guests' phones).

### Guests' data requests (no migration)

- **What it adds.** `/my-data` and `/my-data/:token`
  ([Account deletion](ACCOUNT_DELETION.md#guests-without-an-account)): guests
  who registered without an account get a one-hour link to cancel or remove
  their registrations. No schema change: links are `VerificationToken` rows
  (`guest-data:<address>`, purged hourly like the others). New outbox kind
  `guest-data-link` (essential, account-access tier), listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_1`.
- **Configuration.** None. The link needs `NEXT_PUBLIC_BASE_URL`, already
  required, and the rate limits use the shared Redis like the others.
- **Rollback.** Image-only rollback is safe. The previous release ignores the
  `guest-data:` rows (they expire within the hour) and its worker fails a
  queued `guest-data-link` once; this release requeues it after the
  roll-forward, and the delivery check drops it if the link has expired by
  then. Registrations already cancelled or anonymised stay so.
- **Before deploying.** The new route takes over `/my-data` and
  `/my-data/…`: an organisation whose slug is exactly `my-data` would lose its
  home and event pages. New slugs can't be `my-data` any more; check existing
  data first and rename such an organisation before deploying:

  ```sql
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'my-data';
  ```

### `20270207200300_account_deletion`

- **What it adds.** Self-service account deletion and email change
  ([Account deletion](ACCOUNT_DELETION.md)): nullable `User.deleteRequestedAt`,
  `User.deleteScheduledAt`, `User.deleteAttemptedAt` and `User.pendingEmail`
  (no defaults) and the index
  `User_deleteScheduledAt_idx`. No enum values, no backfill. New outbox kinds
  `account-deletion-scheduled`, `email-change-verification`,
  `email-changed-notice` and `crew-removed-notice`, listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_1`.
- **Locks.** Each `ADD COLUMN` is a catalogue change under a brief ACCESS
  EXCLUSIVE lock on `User` (no rewrite). `CREATE INDEX` takes a SHARE lock on
  `User` for one pass over the table: sign-ups, profile and security changes
  wait for it; reads (sign-in checks, sessions) continue. On a large instance,
  run it in a quiet window.
- **Configuration.** None. The links need `NEXT_PUBLIC_BASE_URL`, already
  required. Deletions run in the existing outbox scheduler pass (the worker or
  `POST /api/internal/outbox`).
- **Rollback.** The previous release ignores the columns. While it runs, a
  pending deletion does not run, an account pending deletion can sign in again
  (its sessions were already revoked), a pending email change cannot be
  confirmed, and its worker fails the new email kinds once; this release
  requeues them after the roll-forward. Deletions due during the rollback run
  on the first pass after the roll-forward.

### `20270207200000_email_provider_events`

- **What it adds.** Bounce and complaint handling, part 3
  ([Provider webhooks](EMAIL_BOUNCES.md#provider-webhooks)): the tables
  `EmailFeedbackReceipt` (outbox message id and reason, primary key on both;
  CHECKs `EmailFeedbackReceipt_reason_shape` and `_outbox_id_shape`) and
  `EmailProviderWebhook` (one row per provider turned on; CHECK
  `EmailProviderWebhook_value_shape`). No foreign key, no backfill, no new
  outbox kind.
- **New enum values (rollback note).** One new enum type,
  `EmailEventProvider` (`SES`, `POSTMARK`, `SENDGRID`, `MAILGUN`, `BREVO`),
  used only by `EmailProviderWebhook`, so the previous release never reads a
  row holding one and an image-only rollback is safe. To remove it after
  rolling back for good:
  `DROP TABLE "EmailProviderWebhook", "EmailFeedbackReceipt"; DROP TYPE "EmailEventProvider";`
  (this forgets the saved provider settings, which must be entered again).
- **Locks.** Two new, empty tables and a type; no existing table is altered
  and nothing references an existing table, so no lock is taken on one.
- **Configuration.** None by default: every provider webhook is off. To use
  one, the super-admin saves its topic, key or secret on Super admin → Email
  and configures the provider with the URL shown there (an absolute
  `NEXT_PUBLIC_BASE_URL` is needed for the URL to be complete). SES identity
  notifications need "Include original headers" on (or configuration-set
  event publishing, which returns the reference as tags).
- **Rollback.** The previous release ignores both tables; its route table
  has no `/api/email-events`, so providers get 404s and retry or drop the
  reports for a while. Its worker sends mail without the `X-Yuyu-Ref`
  header, so reports about mail it sent are recorded without an
  organisation or broadcast after the roll-forward (a hard bounce still
  suppresses the address).

### `20270207200100_check_in_recorded_at`

- **What it adds.** The machine API check-in feed ([API](API.md),
  `checkins:read`): nullable `CheckInEvent.recordedAt TIMESTAMP(3)`, added
  without a default, then given the default `timezone('UTC'::text, now())`
  (the UTC start time of the writing transaction). Existing rows keep NULL,
  and the feed falls back to their `occurredAt`. No enum values, no backfill,
  no new outbox kind. `npm run db:verify` checks the column and its default.
- **Locks.** Both statements change the catalogue only (no table rewrite, no
  row updated), but `ALTER TABLE "CheckInEvent"` takes ACCESS EXCLUSIVE until
  the migration commits, so check-in writes wait for that moment. It is
  quick; run it outside doors-open hours anyway.
- **Rollback.** The previous release never names the column, so its inserts
  get the database default and an image-only rollback keeps working; the
  `/api/v1/events/:eventId/check-ins` route does not exist there. To remove
  the column for good (only together with the release that added it):
  `ALTER TABLE "CheckInEvent" DROP COLUMN "recordedAt";`.

### `20270207200110_check_in_recorded_at_index`

- **What it adds.** `CheckInEvent_recordedAt_occurredAt_idx` on
  `CheckInEvent("recordedAt", "occurredAt")`. The check-in feed bounds each
  poll by the client's cursor, so a caught-up client reads only the rows
  recorded since then (and older rows without a `recordedAt` by their
  `occurredAt`) instead of every registration of the event. Additive only.
- **Locks.** A plain `CREATE INDEX IF NOT EXISTS` (Prisma runs migrations in
  a transaction): it takes a SHARE lock on `CheckInEvent`, so check-in writes
  wait while it builds. Run it outside doors-open hours; on a large instance
  create it first with
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS "CheckInEvent_recordedAt_occurredAt_idx" ON "CheckInEvent"("recordedAt", "occurredAt");`,
  which makes the migration a no-op.
- **Rollback.** The previous release never uses it; image-only rollback is
  safe. To remove it: `DROP INDEX "CheckInEvent_recordedAt_occurredAt_idx";`.

### `20270208050000_email_bounce_mailbox`

- **What it adds.** Bounce handling, part 2, the bounce mailbox
  ([Bounce handling](EMAIL_BOUNCES.md#the-bounce-mailbox)): the
  `InstanceSetting` columns `bounceMailboxEnabled BOOLEAN NOT NULL DEFAULT
  false`, `bounceMailboxAddress`, `bounceImapHost`, `bounceImapPort`
  (CHECK `InstanceSetting_bounce_imap_port`, 1..65535),
  `bounceImapSecure BOOLEAN NOT NULL DEFAULT true`, `bounceImapUser`,
  `bounceImapPasswordEncrypted`, `bounceImapFolder` and
  `bounceMailboxDeleteReports BOOLEAN NOT NULL DEFAULT true`, with CHECK
  `InstanceSetting_bounce_mailbox_complete` (on only with an address, host,
  user and password); the tables `EmailSendRecord` (outbox id, HMAC email
  key with CHECK `EmailSendRecord_email_key_shape`, organisation, broadcast,
  times; index on `createdAt`) and `EmailBounceMailboxState` (one row, CHECKs
  `_single_row` and `_last_error_shape`). No foreign keys, no backfill, no
  new outbox kind.
- **New enum values.** None (`BOUNCE_MAILBOX` exists since
  `20270204150100_email_bounces`).
- **Locks.** `InstanceSetting` is one row: the new columns are nullable or
  have a constant default, so PostgreSQL 11+ adds them under a brief ACCESS
  EXCLUSIVE lock without a rewrite; the CHECKs are added `NOT VALID` and
  validated separately under SHARE UPDATE EXCLUSIVE. The two new tables have
  no foreign keys, so no other table is locked.
- **Configuration.** None required: the mailbox is off until a super-admin
  sets it up on Super admin → Email. It needs `MFA_ENCRYPTION_KEY` (already
  required in production) for the VERP mac and the encrypted password;
  rotating the key makes VERP addresses on mail already sent stop matching.
  IMAP uses verified TLS 1.2+ in production (implicit TLS on 993, or STARTTLS
  required), with the existing transport relaxations. The scheduler must
  allow outbound IMAP from the app servers.
- **Rollback.** The previous release ignores the columns and tables. While
  it runs, its worker sends with the plain envelope sender and never polls;
  reports about those messages are not matched. To remove everything after
  rolling back for good:
  `DROP TABLE "EmailSendRecord", "EmailBounceMailboxState";` and
  `ALTER TABLE "InstanceSetting" DROP CONSTRAINT "InstanceSetting_bounce_imap_port", DROP CONSTRAINT "InstanceSetting_bounce_mailbox_complete", DROP COLUMN "bounceMailboxEnabled", DROP COLUMN "bounceMailboxAddress", DROP COLUMN "bounceImapHost", DROP COLUMN "bounceImapPort", DROP COLUMN "bounceImapSecure", DROP COLUMN "bounceImapUser", DROP COLUMN "bounceImapPasswordEncrypted", DROP COLUMN "bounceImapFolder", DROP COLUMN "bounceMailboxDeleteReports";`.

### `20270209110000_mcp_oauth`

- **What it adds.** [OAuth for hosted AI assistants](MCP.md#oauth-for-hosted-assistants-part-c)
  (roadmap 8.2, part C): four new tables. `McpOAuthClient` (dynamically
  registered clients: public `clientId`, an optional client secret digest,
  the authentication method, declared name and home page, redirect URIs;
  CHECKs on the method, the secret matching the method and 1 to 10 redirect
  URIs), `McpOAuthAuthorizationCode` (single-use code digests with the PKCE
  challenge, cascading from `McpOAuthClient`, `User` and `Organisation`;
  `grantId` set null), `McpOAuthGrant` (a member's connection: scopes, access
  and refresh token digests with unique indexes, expiries, revocation;
  cascading from `McpOAuthClient`, `User` and `Organisation`) and
  `McpOAuthRefreshTokenHistory` (rotated refresh-token digests, cascading
  from the grant). No enum values, no backfill, no change to an existing
  table. Nothing happens until an organisation has MCP on and a member
  connects an assistant.
- **Locks.** The tables are empty; their foreign keys take a brief SHARE ROW
  EXCLUSIVE lock on `User` and `Organisation` for the catalogue change only,
  and the CHECKs scan nothing.
- **Configuration.** None new. OAuth uses `NEXT_PUBLIC_BASE_URL` as its
  issuer and resource origin; production without it answers the discovery
  and token endpoints with `503`. A proxy or CDN in front of the app must
  pass `/.well-known/oauth-protected-resource`,
  `/.well-known/oauth-protected-resource/api/mcp`,
  `/.well-known/oauth-authorization-server`, `/oauth/authorize` and
  `/api/mcp/oauth/*` through unchanged.
- **Before deploying: an organisation with the slug `oauth`.** This release
  adds `oauth` to the reserved slugs and a top-level `/oauth/authorize` page.
  The reserved list only stops new organisations, and the `/oauth` route
  takes precedence over organisation pages, so an existing organisation with
  that slug would lose its public pages. Check first:
  `SELECT "id", "name" FROM "Organisation" WHERE lower("slug") = 'oauth';`.
  If a row comes back, agree a new slug with its owner, change it with an
  `UPDATE "Organisation" SET "slug" = '<new-slug>' WHERE "id" = '<id>';`
  before deploying, and tell the owner that old links change.
- **Rollback.** No enum values, so an image-only rollback keeps working: the
  previous release has no OAuth routes (they answer 404), ignores the four
  tables and refuses OAuth access tokens at `/api/mcp` with its usual `401`;
  assistants connected by API credential keep working. The previous
  release's "sign out everywhere" does not revoke grants, which no longer
  work there anyway. To remove the data:
  `DROP TABLE "McpOAuthRefreshTokenHistory", "McpOAuthAuthorizationCode", "McpOAuthGrant", "McpOAuthClient";`.

### `20270208190000_mcp_server`

- **What it adds.** The [MCP server](MCP.md) for AI assistants (roadmap 8.2,
  part A): the table `OrganisationMcpSettings` (organisation id as primary
  key, `enabled` default false, `toolGroups` text array with a CHECK of at
  most 16 entries) and the table `McpUsageDay` (organisation, UTC day, tool
  name, call count; primary key on the three, CHECKs on the tool name's shape
  and a non-negative count, an index on `day`), both with `ON DELETE CASCADE`
  foreign keys to `Organisation`. No enum values, no backfill, no change to an
  existing table. MCP stays off for every organisation until its owner turns
  it on.
- **Locks.** The tables are empty; the two foreign keys take a brief SHARE
  ROW EXCLUSIVE lock on `Organisation` for the catalogue change only.
- **Configuration.** None. The standalone build ships
  `docs/agents/email-templates.md` for the MCP guide resource
  (`outputFileTracingIncludes` in `next.config.ts`); a custom image that
  copies only `.next/standalone` keeps it.
- **Rollback.** No enum values, so an image-only rollback keeps working: the
  previous release has no `/api/mcp` route and ignores both tables (MCP calls
  then answer 404). The `mcp:use` scope stays on API clients and grants
  nothing on the previous release. To remove the feature's data:
  `DROP TABLE "McpUsageDay"; DROP TABLE "OrganisationMcpSettings";`.

### `20270209080000_push_notifications`

- **What it adds.** Push notifications, part 1 ([Push notifications](PUSH_NOTIFICATIONS.md)):
  the tables `PushSubscription` (one browser or app per account or guest
  registration; CHECKs `PushSubscription_one_owner`, `_known_platform`,
  `_app_session`, `_endpoint_hash_shape`, `_known_categories`,
  `_label_length`, `_failure_count`; unique `(endpointHash, userId)` and
  `(endpointHash, rsvpId)`; cascading foreign keys to `User`, `RSVP` and
  `MobileSession`) and `PushMessage` (the queue; CHECKs
  `PushMessage_known_category`, `_site_path`, `_text_length`, `_kind_shape`;
  unique `(subscriptionId, dedupeKey)`; cascading key to `PushSubscription`),
  and four columns on `InstanceSetting` (`webPushEnabled` default false,
  `webPushPublicKey`, `webPushPrivateKeyEncrypted`, `webPushSubject`). No
  enum values (the queue reuses `OutboxStatus`), no backfill, no outbox kind.
- **Locks.** The `ALTER TABLE` on the one-row `InstanceSetting` adds columns
  with constant defaults: a catalogue change under a brief ACCESS EXCLUSIVE
  lock. The four foreign keys take a brief SHARE ROW EXCLUSIVE lock on
  `User`, `RSVP`, `MobileSession` and the new `PushSubscription` while the
  catalogue changes; the new tables are empty, so nothing is validated. Reads
  continue; writes to those tables wait only for that moment.
- **Configuration.** None by default: push is off. To use it, a super admin
  generates a key pair and turns it on in Super admin → Settings → Push
  notifications (optionally with a `mailto:` or `https:` contact; blank uses
  `NEXT_PUBLIC_BASE_URL`). The instance must reach the browsers' push
  services over HTTPS (`fcm.googleapis.com`, `updates.push.services.mozilla.com`,
  `web.push.apple.com` and `*.push.apple.com`, `*.notify.windows.com`);
  allow them in an egress firewall. The private key is encrypted with
  `MFA_ENCRYPTION_KEY`; rotating that key makes it unreadable (generate a new
  pair; browsers turn notifications on again). Delivery runs in the existing
  scheduler pass (the worker or `POST /api/internal/outbox`).
- **Rollback.** The previous release ignores both tables and the columns:
  nothing is pushed while it runs, and notifications queued before the
  rollback expire unsent (the clean-up drops them after the roll-forward).
  An image-only rollback is safe. To remove everything after rolling back for
  good: `DROP TABLE "PushMessage", "PushSubscription"; ALTER TABLE "InstanceSetting" DROP COLUMN "webPushEnabled", DROP COLUMN "webPushPublicKey", DROP COLUMN "webPushPrivateKeyEncrypted", DROP COLUMN "webPushSubject";`.

### `20270210040000_email_template_drafts`

- **What it adds.** Email template drafts saved by AI assistants through MCP
  (roadmap 8.2, part B; [Email templates](EMAIL_TEMPLATES.md#drafts-from-ai-assistants)):
  the table `OrganisationEmailTemplateDraft` (one row per organisation and
  kind, with the saved templates' CHECKs on kind shape, HTML length, subject
  length and colour), a unique `(organisationId, kind)` index, an index on
  `savedByApiClientId`, a foreign key cascading on `Organisation` and one
  setting null on `ApiClient`. No enum values, no backfill, no change to an
  existing table. Delivery never reads the table.
- **Locks.** The table is empty; the two foreign keys take a brief SHARE ROW
  EXCLUSIVE lock on `Organisation` and `ApiClient` for the catalogue change
  only.
- **Configuration.** None. The new scopes `email_templates:read` and
  `email_templates:write` are plain strings on `ApiClientScope`; the new MCP
  tool groups are strings in `OrganisationMcpSettings.toolGroups`.
- **Rollback.** No enum values, so an image-only rollback keeps working: the
  previous release ignores the table, lists no write tools, and treats the new
  scopes and group names as unknown (they grant nothing). Drafts are not
  sent by either release. To remove the feature's data:
  `DROP TABLE "OrganisationEmailTemplateDraft";`.

### `20270210050000_speaker_portal`

- **What it adds.** [Speaker portal](SPEAKER_PORTAL.md) (roadmap 4.5): the
  `EventPermission` value `MANAGE_SPEAKERS`, the enum type
  `SpeakerRevisionStatus`, the tables `EventSpeakerRevision` (CHECK
  `EventSpeakerRevision_review_shape`; partial unique index
  `EventSpeakerRevision_one_pending`), `EventSpeakerQuestion` (unique
  `(eventId, key)`) and `EventSpeakerAnswer` (unique `(speakerId,
  questionId)`), and nullable columns `EventSpeaker.email`, `portalTokenHash`
  (unique), `invitedAt`, `lastOpenedAt` (CHECKs `EventSpeaker_email_lower`
  and `EventSpeaker_portal_token_hash_shape`; index on `email`),
  `EventSessionSpeaker.confirmedAt`, `EventResource.speakerId`, `fileName`,
  `fileSize` (CHECK `EventResource_speaker_slides_shape`; unique
  `(eventSessionId, speakerId)`; `ON DELETE CASCADE` to `EventSpeaker`) and
  `RSVP.speakerId` (CHECKs `RSVP_speaker_ticket_shape` and `RSVP_speaker_key`;
  index; `ON DELETE CASCADE` to `EventSpeaker`), and `EventPage.speakerEditsLive`
  (`NOT NULL DEFAULT false`) and `EventPage.speakerTickets` (`NOT NULL DEFAULT
  true`). No backfill: every speaker keeps a null address and no link, so
  nothing changes until an organiser invites one. New outbox kinds
  `speaker-portal-invite` and `speaker-share-kit` (listed for the once-only
  requeue).
- **Locks.** Prisma applies the file in one transaction. The `ADD COLUMN`s on
  `EventPage`, `EventResource`, `EventSessionSpeaker`, `EventSpeaker` and
  `RSVP` are catalogue-only (nullable, or a constant default) but take ACCESS
  EXCLUSIVE on each table until commit, so the CHECK validations (one scan of
  `EventSpeaker`, `EventResource` and `RSVP` each), the foreign key
  validations and the new indexes (one scan each) run while reads and writes
  of those tables wait. Registration and check-in wait for the migration:
  run it in a quiet window on large instances. `ALTER TYPE "EventPermission"
  ADD VALUE` takes a brief lock on the type; the value is not used inside the
  migration, so it runs in the migration transaction on PostgreSQL 12 and
  later.
- **Rollback.** The previous release ignores the new tables and columns, but
  its Prisma client cannot read `MANAGE_SPEAKERS`: once that grant is saved on
  any co-organiser or pending invitation, the previous release's dashboards
  and invitation pages fail for them. Before an image-only rollback, check
  `SELECT count(*) FROM "EventCollaborator" WHERE 'MANAGE_SPEAKERS' =
  ANY(permissions);` and the same for `"EventCollaboratorInvite"`. If either
  is not 0, remove the value (co-organisers keep their other grants; one whose
  only grant it was loses access):

  ```sql
  BEGIN;
  DELETE FROM "EventCollaborator" WHERE permissions = ARRAY['MANAGE_SPEAKERS']::"EventPermission"[];
  UPDATE "EventCollaborator" SET permissions = array_remove(permissions, 'MANAGE_SPEAKERS'::"EventPermission") WHERE 'MANAGE_SPEAKERS' = ANY(permissions);
  DELETE FROM "EventCollaboratorInvite" WHERE permissions = ARRAY['MANAGE_SPEAKERS']::"EventPermission"[];
  UPDATE "EventCollaboratorInvite" SET permissions = array_remove(permissions, 'MANAGE_SPEAKERS'::"EventPermission") WHERE 'MANAGE_SPEAKERS' = ANY(permissions);
  COMMIT;
  ```

  While the previous release runs, portal links and Account → Speaking answer
  404 (it has no routes for them), and speaker tickets are ordinary confirmed
  registrations it counts against capacity and lets the speaker cancel; they
  are left out of capacity again after the roll-forward. A queued portal or
  share kit email the previous worker fails is requeued once by this
  release. To remove the schema: drop the three tables, the new columns
  (removing speaker tickets first: `DELETE FROM "RSVP" WHERE "speakerId" IS
  NOT NULL;`) and the enum type (the enum value itself cannot be dropped in
  place; it is harmless once no row uses it); delete the objects under
  `organisations/*/speaker-slides/` as well.
- **Before deploying.** The new `/speaker/{token}` route takes over the path
  `/speaker/…`: an organisation whose slug is exactly `speaker` loses its
  event pages there (they answer "not found"); its `/speaker` home page keeps
  working. New slugs can't be `speaker` any more, but check existing data
  first and, if a row comes back, agree a new slug with the organisation's
  owner and rename it before deploying:

  ```sql
  SELECT "id", "slug" FROM "Organisation" WHERE "slug" = 'speaker';
  -- Only if a row came back, with the agreed slug:
  -- UPDATE "Organisation" SET "slug" = '<new-slug>' WHERE "slug" = 'speaker';
  ```

### `20270210180000_push_app_channels`

- **What it adds.** Push notifications, part 2 ([Push notifications](PUSH_NOTIFICATIONS.md#the-app-channels)):
  nine columns on `InstanceSetting` for the app channels: `fcmEnabled`
  (default false), `fcmProjectId`, `fcmServiceAccountEncrypted`,
  `apnsEnabled` (default false), `apnsTeamId`, `apnsKeyId`, `apnsBundleId`,
  `apnsPrivateKeyEncrypted` and `apnsSandbox` (default false). No new table,
  constraint or enum value; app devices use the existing `PushSubscription`
  rows (`platform` `android` or `ios`, with `mobileSessionId`).
- **Locks.** One `ALTER TABLE` on the one-row `InstanceSetting` adding
  nullable columns and constant defaults: a catalogue-only change under a
  brief ACCESS EXCLUSIVE lock on that table alone. Nothing else is locked or
  scanned.
- **Configuration.** None by default: both app channels are off. To use
  them, a super admin saves the Firebase project's service account key file
  (Android) and the APNs Team ID, Key ID, bundle ID and `.p8` signing key
  (iOS) in Super admin → Settings → Push notifications and turns each on. The
  instance must reach `oauth2.googleapis.com` and `fcm.googleapis.com`
  (Android) and `api.push.apple.com` over HTTP/2 (iOS; or
  `api.sandbox.push.apple.com` for development builds) over HTTPS; allow
  them in an egress firewall. The secrets are encrypted with
  `MFA_ENCRYPTION_KEY`; rotating that key makes them unreadable (paste them
  again). Delivery runs in the existing scheduler pass.
- **Mobile API.** Contract 1.10.0 adds `/api/mobile/v1/me/push-devices`
  (new paths only). Apps that do not call it are unaffected.
- **Rollback.** The previous release ignores the columns. While web push is
  on, its worker fails queued notifications for `android` and `ios` devices
  (it has no app channel) and, after five, deletes the phone; its mobile API
  has no route to register one. Phones get nothing until the roll-forward,
  and the app registers again then. An image-only
  rollback is safe. To remove the columns after rolling back for good:
  `ALTER TABLE "InstanceSetting" DROP COLUMN "fcmEnabled", DROP COLUMN "fcmProjectId", DROP COLUMN "fcmServiceAccountEncrypted", DROP COLUMN "apnsEnabled", DROP COLUMN "apnsTeamId", DROP COLUMN "apnsKeyId", DROP COLUMN "apnsBundleId", DROP COLUMN "apnsPrivateKeyEncrypted", DROP COLUMN "apnsSandbox"; DELETE FROM "PushSubscription" WHERE "platform" IN ('android', 'ios');`.

### `20270212060000_collaborator_granted_by`

- **What it adds.** What a member set up stops with their access
  ([Permissions](PERMISSIONS.md#when-a-member-loses-access)): one nullable
  column, `EventCollaborator.grantedByUserId` (`TEXT`, no default, no foreign
  key, no index). No backfill: existing co-organiser grants keep NULL and are
  never listed for review. No new table, constraint or enum value. New
  outbox kind `member-access-notice` (essential), listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_1` through `ACCOUNT_LIFECYCLE_OUTBOX_KINDS`.
  `WebhookEndpoint.disabledReason` gains the value `creator_lost_access` (a
  plain string, not an enum). `npm run db:verify` now requires the column.
- **Locks.** `ALTER TABLE "EventCollaborator" ADD COLUMN` with no default is
  a catalogue-only change under a brief ACCESS EXCLUSIVE lock on
  `EventCollaborator`; no rewrite and no scan. Dashboard permission checks
  for co-organisers wait for it for the length of the statement;
  registration and check-in writes do not touch the table.
- **Behaviour change to tell organisers about.** From this release, when a
  member is removed, leaves, is demoted or deletes their account, the
  integration accounts they connected are disconnected (their syncs stop)
  and the webhook endpoints they created are paused until an owner or admin
  turns them back on. Nothing changes at upgrade time: the rule applies to
  membership changes made after it. Connections and endpoints whose creator
  already left before the upgrade are not touched (their creator is still
  recorded if the account exists; review them by hand under Settings →
  Integrations and Settings → Webhooks).
- **Rollback.** The previous release ignores the column and the outbox kind
  (its worker fails a queued `member-access-notice` permanently; the roll
  forward requeues it once). It shows an endpoint paused for
  `creator_lost_access` as plainly **Disabled**, and turning it back on
  works. An image-only rollback is safe. To remove the column after rolling
  back for good: `ALTER TABLE "EventCollaborator" DROP COLUMN "grantedByUserId";`

### `20270212070000_ticket_scan_code`

- **What it adds.** [Ticket check-in codes](SECURITY.md#ticket-check-in-codes):
  the SQL function `ticket_scan_code()` (`yyp_t_` plus 27 base64url
  characters from the server's cryptographic random source), the column
  `RSVP.scanCode TEXT NOT NULL DEFAULT ticket_scan_code()`, the CHECK
  `RSVP_scan_code_shape` and the unique index `RSVP_scanCode_key`. Every
  existing registration gets its own code in the same statement, and live
  wallet passes are marked for one refresh (below). From this
  release on a ticket's QR (ticket page, downloaded image, wallet pass,
  printed badge) holds that code instead of the ticket token, and check-in
  accepts both. No enum value, no new table, no new outbox kind.
  `npm run db:verify` checks the column, its default, the CHECK, the index
  and the function.
- **Locks.** One `ALTER TABLE "RSVP"` with a volatile default: PostgreSQL
  rewrites the table and rebuilds every index on it under ACCESS EXCLUSIVE,
  held until the migration commits, and the unique index is built under the
  same lock. Registration, check-in and every read of `RSVP` (the dashboard,
  ticket pages) wait for it. Measured on a test database with 500,000 synthetic registrations
  (PostgreSQL 15 on a laptop): about 26 seconds for the rewrite and 2 for
  the index, so allow roughly 5 seconds per 100,000 registrations and
  rehearse on a copy of the latest backup. The rewrite needs free disk space of about the size of `RSVP` and
  its indexes, released when it commits. It was chosen over adding a
  nullable column and running `UPDATE`, which would fire the row triggers on
  `RSVP` (one `AuditEvent` per registration), leave the table twice its size
  and still hold the same lock. Run the migration outside doors-open hours,
  with the lock timeout from the
  [lock checklist](production-operations.md#lock-checklist-for-the-team-judging-and-large-event-migrations).
- **While both releases run.** The previous release's inserts get a code
  from the default. Until every replica runs this release, a replica of the
  previous one does not recognise a check-in code at the desk ("No matching
  ticket found"); searching by name works. Finish the rollout before doors
  open.
- **Saved offline guest lists.** An offline roster saved before the upgrade
  holds no hash of the new codes. The web desk answers "The saved list is
  out of date" for a new QR; the mobile apps have no such hint and answer
  not found (or that the code needs a connection, at an event in a group).
  Ask check-in staff to download their guest lists again after the upgrade
  (**Refresh roster** on the desk, the roster download in the apps).
- **Wallet passes.** The same migration marks the live wallet passes of
  confirmed registrations due (`UPDATE "WalletPass" … SET "refreshAt"`), row
  locks on that table only; it has one row per pass handed out while **Keep
  wallet passes up to date** was on, and none if it never was. The update
  worker of this release then delivers each of those passes again, once,
  with the check-in code in its barcode. It is paced as usual: every
  minute, 50 passes a batch within a 40-second budget, at most 120 Apple
  devices pushed a run (each pushed phone downloads its pass from the
  PassKit web service, one build and signature each) and one Google object
  PATCH per pass saved to Google Wallet; the event's shared Google class is
  patched once per run. So expect roughly one minute per 120 Apple devices,
  for example about 20 minutes for 2,500 passes, with no extra work once
  each pass is done. Passes of cancelled, waitlisted or checked-in tickets
  show no QR and are not touched. With live updates off nothing is sent:
  static passes change only when the guest adds them again
  ([Wallet passes](WALLET_PASSES.md#privacy)).
  During a rolling upgrade a worker of the previous release may check a
  marked pass first, find nothing changed and clear the mark. Once every
  replica runs this release, run the statement again (it is safe to repeat;
  a pass already refreshed is checked and left alone):
  `UPDATE "WalletPass" w SET "refreshAt" = (now() AT TIME ZONE 'UTC')::timestamp(3) FROM "RSVP" r WHERE w."rsvpId" = r."id" AND r."status" = 'CONFIRMED' AND (w."refreshAt" IS NULL OR w."refreshAt" > (now() AT TIME ZONE 'UTC')::timestamp(3));`
- **QR codes made before the upgrade.** They keep working at check-in and
  still contain the ticket link ([Security](SECURITY.md#ticket-check-in-codes)).
  Reprinting badges after the upgrade prints check-in codes.
- **Mobile API.** Contract 1.12.0 ([Mobile API](MOBILE_API.md)): additive
  fields; the roster's deprecated raw `ticketToken` now holds the check-in
  code. Clients that match roster hashes keep working unchanged, online and
  offline: that is the released Android app. A client that matches the raw
  roster `ticketToken` offline, which is what the current iOS build does,
  finds new QR codes offline but no longer finds QR codes that hold the
  ticket token (older tickets, and the QR the apps themselves draw from
  `Registration.ticketToken`) until it matches hashes; online, check-in
  accepts both. The apps' own ticket screens show a QR with the ticket
  token until they draw `scanCode`.
- **Rollback.** The previous release never names the column, so its inserts
  get the default and an image-only rollback keeps working. One caveat:
  tickets viewed, downloaded, saved to a wallet or printed on a badge while
  this release ran carry check-in codes, which the previous release cannot
  read at the desk, the station or in the apps. After such a rollback, check
  those guests in by name, or roll forward. Tickets issued earlier are
  unaffected. To remove the column for good (only together with the release
  that added it):
  `ALTER TABLE "RSVP" DROP COLUMN "scanCode"; DROP FUNCTION ticket_scan_code();`.

### Reissued event-group manage links (no migration)

- **What it changes.** A lost-pass request or a repeat registration no
  longer retires the booking's manage link: the new link waits beside it as
  a `VerificationToken` row (`pass-manage:<bookingId>`, 30 days, at most five
  per booking, purged hourly once expired), and the first change made through
  it makes it the booking's link ([Event groups](EVENT_GROUPS.md#lost-passes)).
  The built-in `group-booking` email now says the earlier link keeps working
  until the new one is used, and that an unused new link stops after 30 days.
- **Customised templates.** An organisation that saved its own
  `group-booking` template ([Email templates](EMAIL_TEMPLATES.md)) keeps its
  wording, which may still say "Earlier manage links no longer work". Owners
  and admins can open Settings → Email templates → the group booking email
  and either reset it to the Standard preset or replace that sentence with
  the new one: "Your earlier manage link keeps working until you add or
  cancel something with this one; after that, only this link works. This
  link stops working if nothing is changed with it within 30 days."
- **Rollback.** Image-only rollback is safe. The previous release ignores the
  `pass-manage:` rows, so links that were still waiting stop working (the
  booking's current link keeps working) and its worker drops a queued
  booking email whose link was still waiting; guests ask again from the group
  page.

### MCP OAuth redirect URI rule (no migration)

The release that made private-use redirect schemes an allow-list
(`lib/mcp/oauth/redirectUris.ts`, [MCP](MCP.md#redirect-uris)) changes no
schema, but registrations made before it may hold a URI the rule now
refuses (a single-word scheme other than Cursor's own callback, such as
`vscode://…`, or an operating system handler). Using such a URI shows the
member "This assistant's return address is no longer accepted by Yuyu", and
a grant of a client none of whose URIs is allowed stops refreshing, so the
assistant is disconnected within the hour. The assistant has to register
again with an allowed callback. To list affected registrations before or
after deploying (this mirrors `checkRedirectUri`; the application's check is
authoritative):

```sql
SELECT c.id, c."clientName", c."createdAt", c."lastUsedAt",
  (SELECT count(*) FROM "McpOAuthGrant" g WHERE g."clientId" = c.id AND g."revokedAt" IS NULL) AS "liveGrants",
  NOT EXISTS (
    SELECT 1 FROM unnest(c."redirectUris") AS ok(uri)
    WHERE ok.uri ~* '^https://'
       OR ok.uri ~* '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?([/?]|$)'
       OR ok.uri ~* '^cursor://anysphere\.cursor-mcp/oauth/callback([/?]|$)'
       OR (ok.uri ~* '^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+:'
           AND ok.uri !~* '^(x-apple\.|com\.apple\.|apple\.|android\.|com\.android\.|com\.google\.android\.|ms-|microsoft\.|windows\.|chrome\.|moz\.|firefox\.|edge\.|opera\.|safari\.)')
  ) AS "stopsRefreshing"
FROM "McpOAuthClient" c
WHERE EXISTS (
  SELECT 1 FROM unnest(c."redirectUris") AS u(uri)
  WHERE NOT (
    u.uri ~* '^https://'
    OR u.uri ~* '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?([/?]|$)'
    OR u.uri ~* '^cursor://anysphere\.cursor-mcp/oauth/callback([/?]|$)'
    OR (u.uri ~* '^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+:'
        AND u.uri !~* '^(x-apple\.|com\.apple\.|apple\.|android\.|com\.android\.|com\.google\.android\.|ms-|microsoft\.|windows\.|chrome\.|moz\.|firefox\.|edge\.|opera\.|safari\.)')
  )
);
```

The query prints names and dates only, never a redirect URI. Nothing needs to
be removed by hand: unused registrations are deleted by the hourly clean-up,
and members disconnect the others from Account → Connected apps.

## Deployment and CI hardening (no migration)

Upgrade notes for the release that follows the December 2026 audit. Read them
before deploying; the first two change jobs that run unattended.

1. **Database backups.** `npm run db:backup` without `BACKUP_AGE_RECIPIENT`
   still writes the local archive and exits 0, but prints a boxed
   `WARNING: this backup is NOT encrypted` to stderr; a later release may
   refuse such backups. With `--s3-bucket` it still writes the local archive
   and shows the warning, then **refuses the upload** and exits 1, naming the
   archive it kept. Set `BACKUP_AGE_RECIPIENT` (recommended,
   [Production operations](production-operations.md#backup-and-incident-minimums)),
   or pass `--allow-unencrypted` (or `BACKUP_ALLOW_UNENCRYPTED=1`) to keep
   plaintext archives on purpose, which also silences the warning. Restore and
   its safety backup are unchanged.
2. **S3 server-side encryption.** Backup uploads now ask for `AES256` by
   default. A store that rejects the header fails the upload with its error
   code and a message naming `--s3-server-side-encryption none`; any other
   upload failure gives the provider's error code (such as `AccessDenied`)
   without the hint. The local archive is kept either way. Add
   that option for such stores and enable default encryption on the bucket.
3. **Image builds.** Pass the build-only salt and drop the old secret:
   `docker build --secret id=next_build_action_salt,env=NEXT_BUILD_ACTION_SALT ...`
   instead of `--secret id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,...`; the build
   fails without the salt. To keep today's Server Action ids (so open pages and
   check-in desks need no reload), use the current
   `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` value as `NEXT_BUILD_ACTION_SALT` and
   give the runtime a newly generated key in the same deploy: the server
   refuses to start while the runtime key equals the salt stored in the
   image. Images built before this release contain the old key; keep them
   private. The Docker Hub workflow reads the secret `NEXT_BUILD_ACTION_SALT`
   instead of `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`.
4. **Insecure test mode.** `CI=true` with `ALLOW_INSECURE_PRODUCTION_TESTS=1`
   now stops a production server outside a GitHub Actions runner; remove both
   from any deployed environment. Local production browser tests also need
   `ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY=1` ([Testing](TESTING.md#browser-tests)).
5. **Helm chart 0.3.1.** The migration Job runs read-only under its own hook
   ServiceAccount; list pull secrets in `imagePullSecrets` if they were
   attached to the namespace's `default` account
   ([chart README](../charts/yuyu/README.md#upgrading-to-chart-031)).
6. **Docker and staging.** Add the hardening flags to the production
   `docker run` ([Docker deployment](DEPLOYMENT_DOCKER.md)); move staging hosts
   to the split environment files
   ([Staging](DEPLOYMENT_STAGING.md#moving-an-existing-staging-host-to-the-split-environment-files)).
