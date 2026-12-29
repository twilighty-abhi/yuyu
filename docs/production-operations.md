# Production operations

[Documentation index](README.md)

## Required managed services

- PostgreSQL with TLS, encryption at rest, point-in-time recovery, daily backups, and a tested restore process.
- Redis reachable through `REDIS_URL`; production writes fail closed when it is unavailable. Redis pub/sub also carries live ticket check-in notifications between replicas.
- A reverse proxy that does not buffer `text/event-stream` responses for `/api/ticket/:token/events` (nginx: `proxy_buffering off`; the route also sends `X-Accel-Buffering: no`) and allows idle reads of at least 30 seconds. A buffering proxy delays the live ticket tear until the client's 15-second status check.
- Private S3-compatible object storage for generated safe image derivatives.
- Transactional email with a verified sending domain, SPF, DKIM, DMARC, bounce handling, and delivery monitoring.
- Outbound HTTPS (ports 443 and 8443) from every app process to the receivers organisations configure for webhooks ([Organisation webhooks](WEBHOOKS.md)). If egress is restricted, deliveries fail and retry, then the endpoint is switched off after 20 consecutive failures; the user actions that raised them are unaffected.
- Edge TLS termination and WAF/rate limiting. Configure only proxy headers that the edge overwrites.
- If Cloudflare proxies the application, disable Email Address Obfuscation for the application hostname. Yuyu sends `Cache-Control: no-transform` on HTML responses so Cloudflare does not inject its unsigned email-decoder script into pages protected by the nonce-based CSP.

## Deploy procedure

Certificate designer releases require the `20260916000000_certificate_templates` migration before application rollout. Certificate artwork and image layers (logos, signatures, seals under `certificate-assets/`) are re-encoded as WebP in private storage and delivered through the application image route; upload blank artwork without personal data. Keep the Docker image's DejaVu fonts installed (Serif, Sans, and Sans Mono). Custom certificates use the saved layout snapshot on each response.

For a non-Kubernetes container host, follow the current
[production Docker deployment guide](DEPLOYMENT_DOCKER.md). The repository's
root Compose file is development-only, and `compose.staging.yml` is not a
production topology. Kubernetes operators should use the
[Helm chart](../charts/yuyu/README.md).

**Upgrade note (Helm chart 0.3.0, network policy):** the chart now creates its
NetworkPolicy by default and `helm upgrade` stops with an error until the
values file names who may call Yuyu (`networkPolicy.ingress.from`, normally the
ingress controller) and where PostgreSQL and Redis are
(`networkPolicy.egress.backingServices.to`), or sets the matching opt-out
(`networkPolicy.ingress.allowAllSources=true`,
`networkPolicy.egress.backingServices.allowAnyDestination=true`), or
`networkPolicy.enabled=false`. Nothing in the cluster changes before the error.
An S3 endpoint or SMTP relay on a private address needs its own entry in
`networkPolicy.egress.rules`. Examples for ingress-nginx and Traefik are in
[Network policy](../charts/yuyu/README.md#network-policy).

**Upgrade note (deployment hardening, Helm chart 0.3.1):** see
[Production release → Deployment and CI hardening](PRODUCTION_RELEASE.md#deployment-and-ci-hardening-no-migration).
In short: unencrypted backups are still written locally with a warning, but not uploaded to S3,
and S3 uploads ask for `AES256` by default; images are built with the
build-only `NEXT_BUILD_ACTION_SALT` instead of the runtime Server Actions key;
the migration Job runs read-only under its own hook ServiceAccount.

Do not route `/api/internal/` or `/api/health/db` through the public ingress or
reverse proxy. Both answer 404 without their bearer secret, so this is defence
in depth: the scheduler and the readiness probe can call the application from
inside the deployment network.

1. Build and test the immutable image in CI. The [Docker Hub Actions guide](DOCKERHUB_ACTIONS.md) covers automated publication of the application and migration images.
2. Run `npm run db:status`, then `npm run db:deploy` once as a release job using the migration database role. Run `npm run storage:migrate` when legacy database assets remain.
3. Deploy application instances using a least-privileged runtime database role and production secrets from a secrets manager.
4. Verify the in-process outbox worker has recorded a fresh heartbeat after deployment. Configure an independent scheduler to call `POST /api/internal/outbox` every minute with `Authorization: Bearer $CRON_SECRET` as a recovery path; also configure an authenticated readiness probe to call `GET /api/health/db` with `Authorization: Bearer $HEALTHCHECK_SECRET`. Email goes out at the **Sending rate** from Super admin → Settings (else `EMAIL_SEND_RATE_PER_MINUTE`, else 20 a minute). The rate is the total for the whole instance: every replica, the in-process worker and the external scheduler draw from one per-minute allowance counted in Redis, and each pass uses one pooled SMTP login, sends spaced evenly, and stops after 40 seconds. At the default a 200-guest broadcast takes about 10 minutes; at 240 a minute, 3,000 emails take under 25 minutes. Keep Gmail and Google Workspace at 20 (more made them refuse logins mid-broadcast, `454 4.7.0 Too many login attempts`); raise it only as far as your provider allows. A login, or a connection that never reached the message (refused, DNS, TLS, greeting or hello refused, setup timeout), pauses the pass and returns the message to the queue without using a retry (docs/DECISIONS.md, 2026-12-22). A connection reset, timeout or 421 while a message was being sent also pauses the pass, but uses one of that message's retries with the normal backoff, so a message that itself breaks the connection cannot hold the head of the queue and is not resent without limit. A message whose worker stopped while sending it (a crash or a killed process) returns to the queue after 15 minutes with that attempt used; once its last (eighth) attempt has ended that way, it is marked failed (`Worker stopped while sending; no attempts left` on the Operations page, and an error alert naming the earlier failure, if any) the next time it is claimed, without being sent again. Give the scheduler's HTTP call a timeout of at least 60 seconds. Account access email (password reset, email verification, collaborator invitations) is claimed first, then other transactional email (tickets, bookings, team and submission emails), and both before bulk sends (custom emails, attendance confirmations, results announcements, event invitations), so a 10,000-recipient send never delays a password reset.
5. Verify readiness, error rate, email queue depth, database connections, and Redis health before shifting traffic.

### Recent schema migrations

Apply these with `npm run db:deploy` before rolling out the matching application version. All are safe for existing rows; the notes call out the ones that are not purely additive.

| Migration | Change |
| --- | --- |
| `20261013000000_event_broadcasts` | `EventBroadcast` history for organiser emails |
| `20261015000000_registration_question_settings` | `EventRegistrationField.helpText`, `placeholder`, and nullable `settings` JSON |
| `20261016000000_event_listed_publicly` | `Event.listedPublicly` (default `false`) for listed approval-required events |
| `20261017000000_broadcast_design` | `EventBroadcast.design` (default `classic`) |
| `20261018000000_rsvp_user_index` | `RSVP(userId, createdAt)` index for account pages and the personal data export. A plain `CREATE INDEX` blocks RSVP writes while it builds, so run it in a quiet window on large installations |
| `20261019000000_event_short_code` | Nullable `Event.shortCode` with a unique index |
| `20261020000000_mobile_sessions` | New `MobileSession` table for the mobile API (SHA-256 token digests, each unique; cascades on `User`). Replaces the `CheckInEvent_known_source` CHECK to allow `mobile-scan` and `mobile-manual` (added `NOT VALID`, then `VALIDATE`, which scans `CheckInEvent`). Adds nullable `Event.registrationManuallyClosedAt`, `registrationCutoffBeforeManualClose`, and `registrationLeadBeforeManualClose` with the `Event_manual_close_snapshot_mode` CHECK. Not purely additive because it replaces a constraint; existing rows satisfy the wider list |
| `20261021000000_ops_alert_webhook` | `InstanceSetting` alert webhook columns (encrypted URL, enabled flag off by default, include-warnings flag); additive only |
| `20261021010000_realign_event_publication` | Data migration, no schema change. Re-aligns `EventPage.isPublished` with `Event.status = PUBLISHED` (the rule from `20260915000000_unify_event_publication`) and creates a released page row for published events that lack one. It repairs events that were published with the Overview **Publish event** button before the fix and stayed 404 (public page, RSVP, and short link) |
| `20261023000000_check_in_lists` | New `CheckInList`, `CheckInListRecord` and `CheckInListEvent` tables for custom check-in lists: a partial unique index on (`eventId`, `lower(name)`) for non-archived lists, a unique (`listId`, `rsvpId`) record per guest, CHECKs on the name shape, sort order, sources and history actions, cascades from `Event` and `RSVP` (history keeps a null `rsvpId`), and `SET NULL` on the acting `User`. Purely additive; entry check-in tables and rows are unchanged, and no backfill runs. `db:verify` now checks the three tables and their key constraints |
| `20261023010000_org_webhooks` | New `WebhookEndpoint` and `WebhookDelivery` tables and the `WebhookDeliveryStatus` enum for organisation webhooks, cascading on `Organisation` (endpoints) and `WebhookEndpoint` (deliveries), with CHECKs on URL/description length, event-type count, failure counter, attempts, error length and the lease shape. Purely additive; no existing table or row changes |
| `20261022000000_event_broadcast_drafts` | New `EventBroadcastDraft` table for saved Emails-tab drafts: one row per event and organiser (unique on `eventId`, `userId`), cascading on `Event` and `User`, with CHECKs bounding the subject to 150 characters and the audience to four statuses. Purely additive; no existing table or row changes |
| `20261024000000_team_registration` | Team registration: `Event.registrationMode` (default `INDIVIDUAL`), solo policy and team-size columns with CHECKs, new `Team`, `TeamSeekerProfile` and `TeamJoinRequest` tables, nullable `RSVP.teamId`. Existing events stay individual; no backfill. `ALTER TABLE "Event"` takes a brief ACCESS EXCLUSIVE lock (see the lock checklist below) |
| `20261024010000_hackathon_judging` | Submissions and judging tables (`Submission`, `SubmissionLink`, `JudgingCriterion`, `JudgeAssignment`, `JudgeScore`, `JudgeReview`, `EventAward`, `EventAwardWinner`) and judging columns on `Event` with defaults. Additive; `ALTER TABLE "Event"` as above |
| `20261024020000_judging_results_announced` | Nullable `Event.resultsAnnouncedAt`. Additive; `ALTER TABLE "Event"` as above |
| `20261025000000_judging_ops` | `Event.reviewsPerProject` and `Event.scoreNormalization` (default `RAW`) with a range CHECK. Additive; `ALTER TABLE "Event"` as above |
| `20261025010000_saved_views` | New `SavedView` table and `SavedViewSurface` enum, cascading on `Event`, `User` and `Organisation`. Purely additive |
| `20261026000000_large_event_indexes` | Six composite indexes on `RSVP`, `Team`, `Submission` and `EventInvite` (docs/PERFORMANCE.md). Plain `CREATE INDEX IF NOT EXISTS` inside the migration transaction: each build blocks writes to its table (RSVPs, check-ins, submissions, invites) until it finishes. Pre-build them concurrently on a large instance (below) |
| `20261027000000_drop_orphan_event_session_type` | Drops the unused `EventSessionType` enum (no column has used it since `20260915010000_simplify_event_session_fields`). No table changes; brings the database in line with `schema.prisma` so `prisma migrate diff` is empty |
| `20261028000000_attendance_confirmation` | New `AttendanceResponse` enum and `AttendanceCheck` table (token-digest, note-length and response/time CHECKs; foreign keys to `RSVP` and `Event`, which briefly block writes to those tables while they are added), and `Event.attendanceCheckReleaseOnDecline` (`NOT NULL DEFAULT false`, a constant default, no rewrite). Additive; `ALTER TABLE "Event"` as above |
| `20261028010000_hackathon_email_toggles` | `Event.emailEntrantsOnResults` and `Event.emailSubmissionReceipts`, both `NOT NULL DEFAULT false` (a constant default, so no table rewrite). Additive; `ALTER TABLE "Event"` as above. **Behaviour change for existing events:** both switches start off, so publishing results and submitting a project send no email until an organiser turns the switch on in Judging → Setup (docs/HACKATHON.md → Hackathon emails). Tell organisers who rely on those emails before upgrading |
| `20261029000000_event_crew` | Adds `CREW` to the `EventPageSectionType` enum, `RSVP.isCrew` (`NOT NULL DEFAULT false`, no rewrite), the `EventCrewMember` and `EventCrewJoinLink` tables, and the `RSVP_crew_shape` CHECK. `ALTER TABLE "RSVP"` takes an ACCESS EXCLUSIVE lock on `RSVP`; the CHECK is added `NOT VALID` and validated in the same transaction, so the lock is held during the validation scan (about 70 ms per million registrations). After this migration has run and crew data exists, the previous release can no longer read those rows (see [Upgrading past 1.0](#upgrading-past-10-teams-judging-attendance-confirmation-crew)) |
| `20261222000000_event_groups` | [Event groups](EVENT_GROUPS.md): new `EventGroupRole` and `GroupQuestionScope` enum types, new `EventGroup` and `EventGroupField` tables (cascading on `Organisation` and `EventGroup`) with range and time CHECKs, and nullable `Event.eventGroupId` and `Event.groupRole` (no default, so no rewrite). `ALTER TABLE "Event"` takes a brief ACCESS EXCLUSIVE lock; the `Event_eventGroupId_fkey` foreign key (`ON DELETE NO ACTION`) and the `Event_group_role_pair` CHECK are added `NOT VALID` and validated in the same transaction, so the validation scan of `Event` (all rows NULL) runs under that lock; `Event_eventGroupId_idx` builds on an all-NULL column. Purely additive; existing events are untouched |
| `20261222010000_hosting_credit` | `InstanceSetting` hosting credit columns: `hostingCreditEnabled` and `hostingCreditShowLogo` (`NOT NULL DEFAULT true`, constant defaults, no rewrite) and nullable `hostingCreditName`, `hostingCreditUrl` and `hostingCreditDescription`. Additive only; the brief `ALTER TABLE` lock is on the one-row settings table. Existing instances keep the default IdliStack credit until a super-admin changes it |
| `20261223000000_group_passes` | [Event-group passes](EVENT_GROUPS.md#bookings-and-passes): new `PassBooking`, `Pass` and `PassAnswer` tables, nullable `RSVP.passId` (unique with `eventId`, foreign key `ON DELETE NO ACTION`) and `EventGroup.accentColor`, and the CHECKs `RSVP_pass_attendee_key`, `RSVP_crew_without_pass` and `EventGroup_accent_color_hex`. Additive. `ALTER TABLE "RSVP"` takes ACCESS EXCLUSIVE on `RSVP` for the whole transaction, through two index builds on the all-NULL column and two CHECK validation scans: registrations and check-ins wait until it commits. Run it outside a live event |
| `20261224000000_outbox_rate` | `InstanceSetting.emailSendRatePerMinute` (nullable, no default) and the `InstanceSetting_email_send_rate_range` CHECK (1 to 600). Locks only the one-row `InstanceSetting` table, briefly. Additive; the previous release ignores the column and sends at its fixed 20 a minute |
| `20261225000000_daily_check_in` | [Separate check-in for each day](DAILY_CHECK_IN.md): `Event.dailyCheckIn` (`NOT NULL DEFAULT false`) and `Event.checkInDayStartMinute` (`NOT NULL DEFAULT 240`), both constant defaults stored without a rewrite, with the `Event_check_in_day_start_range` CHECK (0–720) added `NOT VALID` and validated in the same transaction; nullable `CheckInEvent.day` and `CheckInList.eventDay`; and the new `RsvpDayCheckIn` table (unique `rsvpId, day`, cascading on `Event` and `RSVP`, `SET NULL` on the acting `User`, and a known-source CHECK). `ALTER TABLE` on `Event`, `CheckInEvent` and `CheckInList` takes ACCESS EXCLUSIVE on each until commit; nothing is rewritten and no existing check-in is copied, so it is quick, but reads and writes of those tables wait for it (see the lock checklist below). Additive |
| `20261228000000_instance_branding` | `InstanceSetting` instance branding columns: nullable `instanceName`, `instanceLogoKey` and `instanceHomePath` (no defaults, no rewrite). Additive only; the brief `ALTER TABLE` lock is on the one-row settings table. Existing instances keep Yuyu's own branding and marketing home page until a super-admin changes them |
| `20261229000000_privacy_settings` | [Privacy page settings](CONFIGURATION.md#privacy-page) and [removing personal details](EVENT_GROUPS.md#removing-personal-details): nullable `InstanceSetting.privacyOperatorName`, `privacyContactEmail`, `privacyChildrenText` and `privacyUpdatedAt`, `InstanceSetting.privacyChildrenEnabled` (`NOT NULL DEFAULT false`, a constant default, no rewrite), nullable `EventGroup.personalDataRemovedAt` and `PassBooking.dataRemovedAt`. No CHECKs, indexes or backfill. Each `ALTER TABLE` takes a brief ACCESS EXCLUSIVE lock on `InstanceSetting`, `EventGroup` or `PassBooking` (none is a registration or check-in table). Additive; the previous release ignores the columns, and with nothing saved `/privacy` reads as before |
| `20261230000000_walk_in_entry` | [Walk-in entry](EVENT_GROUPS.md#walk-in-entry): the `EventEntryMode` enum type, `Event.entryMode` (`NOT NULL DEFAULT 'REGISTRATION_ONLY'`), nullable `Event.walkInPlaces`, `Event.stationCanAdmitWalkIns` and `Event.stationCanOverrideCapacity` (`NOT NULL DEFAULT false`), and `RSVP.isWalkIn` (`NOT NULL DEFAULT false`), all stored without a rewrite, with the `Event_walk_in_places_range`, `Event_walk_in_places_mode` and `RSVP_walk_in_needs_pass` CHECKs added `NOT VALID` and validated in the same transaction. `ALTER TABLE` on `Event` and `RSVP` takes ACCESS EXCLUSIVE on each until commit, through one scan of each table; reads and writes of both, including registration and check-in, wait for it (see the lock checklist below). Additive |
| `20270102000000_legal_pages` | [Editable legal pages](CONFIGURATION.md#legal-pages): nullable `InstanceSetting.privacyPolicyBody`, `privacyPolicyBodyUpdatedAt`, `termsBody` and `termsUpdatedAt` (no defaults, no rewrite, no CHECKs, indexes or backfill). Additive only; the brief `ALTER TABLE` lock is on the one-row settings table. With nothing saved, `/privacy` and `/terms` read exactly as before; the previous release ignores the columns |
| `20270103000100_mfa_attempt_lockout` | `User.mfaFailedAttempts` (`NOT NULL DEFAULT 0`, a constant default, no rewrite) and nullable `User.mfaLastFailedAt` for the second-factor attempt lockout (docs/SECURITY.md). Additive; `ALTER TABLE "User"` takes a brief ACCESS EXCLUSIVE lock. The previous release ignores both columns, so an image-only rollback stays possible |
| `20270103000200_mobile_refresh_token_history` | New `MobileRefreshTokenHistory` table (SHA-256 digest of each refresh token a mobile session rotated away; primary key on the digest, index on `sessionId`, cascades on `MobileSession`). Purely additive, no backfill; adding the foreign key briefly blocks writes to `MobileSession`. The previous release ignores the table, so an image-only rollback is safe. `db:verify` now requires the table. Growth: one row per refresh of an active session (about every 15 minutes of app use); the retention sweep (`lib/retention.ts`) drops rows of revoked or expired sessions and rows rotated away more than 60 days ago, so a session holds at most about 60 days of rows |
| `20270103000500_outbox_organisation` | Outbox fairness ([DECISIONS](DECISIONS.md)): nullable `OutboxMessage.organisationId` (no default, no rewrite, no foreign key), `OutboxMessage_organisationId_idx` and `OutboxMessage_status_kind_createdAt_idx`. `ALTER TABLE` takes a brief ACCESS EXCLUSIVE lock on `OutboxMessage`, and each plain `CREATE INDEX` blocks queueing new email until built; the table holds only pending and recent mail, so this is normally instant. With a large backlog, pre-build both with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (the migration uses `IF NOT EXISTS`). Also the `DeliveryTurn` table (when each queue last served an organisation) and `RSVP.guestSelfSignUp` (`NOT NULL DEFAULT false`, no rewrite); `ALTER TABLE "RSVP"` takes a brief ACCESS EXCLUSIVE lock, so registration and check-in wait for it until commit (run it outside doors-open hours). Additive; rows queued earlier keep NULL |
| `20270103000600_broadcast_idempotency` | Broadcast double-send protection: nullable `EventBroadcast.idempotencyKey` and the unique index `EventBroadcast_eventId_createdByUserId_idempotencyKey_key` (NULLs never conflict, so existing broadcasts are unaffected). Brief ACCESS EXCLUSIVE lock on `EventBroadcast`; the index build blocks queueing a new broadcast for one scan of a table with one row per sent broadcast. Additive |
| `20270103000700_org_invite_token_hash` | Organisation invite links and co-organiser grants (2026-12 audit): `OrganisationInvite.tokenHash` (nullable, unique, `OrganisationInvite_token_hash_shape` CHECK for 64 lowercase hex characters, added `NOT VALID` and validated in the same transaction); every stored `OrganisationInvite.token` is hashed into it and replaced with the placeholder `hashed:<id>` (the column stays `NOT NULL` for the previous release's Prisma client and is dropped in a later release). `EventCollaborator.updatedAt` (`NOT NULL DEFAULT CURRENT_TIMESTAMP`, then set to `createdAt` for existing rows). `ALTER TABLE` on `OrganisationInvite` and `EventCollaborator` takes ACCESS EXCLUSIVE on each until commit, through one `UPDATE` of every row; neither is a registration or check-in table, and both are small. Invite links sent before the upgrade keep working. Not purely additive: it rewrites the stored invite tokens; re-run its idempotent `UPDATE` after a rolling deploy (see [Production release](PRODUCTION_RELEASE.md)) |
| `20270103000800_feedback_certificate_rules` | `EventFeedbackForm.certificateRequiresCheckIn` (`NOT NULL DEFAULT false`, a constant default, no rewrite): certificates only for guests who checked in, off for every existing form. The brief ACCESS EXCLUSIVE lock is on `EventFeedbackForm` only. Also drops the client-side Prisma default of `EventFeedbackResponse.certificateToken`, which needs no SQL. Additive |
| `20270103000900_series_schedule_delay_occurrence` | Recurring-series running order: nullable `EventScheduleItem.delayInstanceId` (no default, no foreign key), backfilled for items with a non-zero delay to their series' current or next occurrence. A brief ACCESS EXCLUSIVE lock on `EventScheduleItem` only (not a registration or check-in table). Additive; the previous release ignores the column and shows a delay on every occurrence again |
| `20270104000000_parent_child_registration` | Parents registering their own children: `Event`/`EventGroup.allowChildren` (default false) and `maxChildrenPerRegistration` (default 3), `Pass.age` and `Pass.isChild`, and on `RSVP` the nullable `guardianRsvpId` (self foreign key, index) plus the child's guardian snapshot and consent fields, with CHECKs. ACCESS EXCLUSIVE on `Event`, `EventGroup`, `Pass` and `RSVP` while the CHECKs validate (no rewrite): run outside doors-open hours. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270104000000_parent_child_registration). |
| `20270105000000_event_group_short_code` | Nullable `EventGroup.shortCode` with a unique index; brief ACCESS EXCLUSIVE on the small `EventGroup` table, no rewrite. |
| `20270110000000_page_analytics` | Cookieless page visit counts: new `EventPageDailyStat` and `EventTrafficSource` tables (foreign keys to `Event` with `ON DELETE CASCADE`, CHECKs on counts and value shape) and `InstanceSetting.pageAnalyticsEnabled` (`NOT NULL DEFAULT true`, no rewrite). Adding the foreign keys briefly locks `Event` against writes. |
| `20270111000000_event_group_page_analytics` | Page visit counts for [event group pages](EVENT_GROUPS.md#page-visits): new `EventGroupPageDailyStat` and `EventGroupTrafficSource` tables (foreign keys to `EventGroup` with `ON DELETE CASCADE`, the same CHECKs on counts and value shape as the event tables). No new columns and no backfill. Adding the foreign keys briefly locks `EventGroup` against writes; no registration or check-in table is touched. Additive; the previous release ignores the tables. |
| `20270113000000_rsvp_status_changes` | Registration status history: new `RsvpStatusChange` table (CHECKs `RsvpStatusChange_one_target`, `_changed`, `_known_reason`; indexes on event and occurrence with time; no foreign keys), the `rsvp_status_history` trigger on `RSVP` (`AFTER INSERT OR DELETE OR UPDATE OF status`) and two cleanup triggers on `Event` and `EventInstance` (history goes with its event). Each `CREATE TRIGGER` takes SHARE ROW EXCLUSIVE on its table until commit, so registrations, check-ins and event edits wait for the migration; there is no scan or backfill, so it is sub-second, but run it outside doors-open hours. With a separate least-privileged runtime role, grant it `SELECT, INSERT, DELETE` on `RsvpStatusChange` (without it the trigger logs a warning and registrations go on unrecorded). Image-only rollback is safe (the old release ignores the table; the trigger keeps recording, as `unknown`). `db:verify` now requires the table, its CHECKs and the three triggers. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270113000000_rsvp_status_changes). |
| `20270113000100_broadcast_delivery_counts` | Per-broadcast delivery counts: nullable `EventBroadcast.deliveredCount`, `failedCount` and `skippedCount` (no default, no rewrite; brief ACCESS EXCLUSIVE lock on the small `EventBroadcast` table) and the CHECK `EventBroadcast_delivery_counts_shape`, added `NOT VALID` and validated without blocking writes. Older broadcasts stay NULL ("not tracked"); messages finished by the previous release during a rolling update are not counted. |
| `20270113000200_form_analytics` | Registration form counts: new `EventFormDailyStat` and `EventFormFieldDailyStat` tables (foreign keys to `Event` with `ON DELETE CASCADE`, CHECKs on non-negative counts and on the question-key shape). New tables only: a brief SHARE ROW EXCLUSIVE lock on `Event` for the foreign keys, no rewrite, no enum values; the previous release ignores both tables. |
| `20270113000300_org_analytics_indexes` | Organisation analytics indexes `Event(organisationId, startDateTime)`, `RSVP(eventInstanceId, createdAt)` and `EventFeedbackResponse(formId, submittedAt)`; additive only. The `RSVP` build blocks registrations and check-ins while it runs: on large instances pre-build all three with `CREATE INDEX CONCURRENTLY` (same names) outside doors-open hours, which makes the migration a no-op. |
| `20270204130100_retention_policies` | [Retention policies](RETENTION.md): nullable `Organisation.retentionGuestMonths`, `retentionAnswerMonths`, `retentionFeedbackTextMonths`, `Event.retentionMonths`, `InstanceSetting.retentionMaxGuestMonths` and `auditLogRetentionMonths` (no defaults, no rewrite) with CHECKs on the offered periods (the `Event` and `Organisation` ones added `NOT VALID` and validated in the same transaction, over all-NULL columns), and the new `RetentionState` table. `ALTER TABLE "Event"` takes a brief ACCESS EXCLUSIVE lock, so registration waits for it until commit; the new table's foreign keys take a brief SHARE ROW EXCLUSIVE lock on `Organisation`, `Event`, `EventGroup` and `EventInstance`. Additive; off by default |
| `20270113000400_org_analytics_people_index` | `RSVP(attendeeKey, eventId)` for new vs returning people; additive only, in its own migration so it can ship or wait alone. Blocks `RSVP` writes while it builds: pre-build it `CONCURRENTLY` (same name) outside doors-open hours on large instances. |
| `20270116000000_group_form_analytics` | Registration form counts for [event group forms](EVENT_GROUPS.md#registration-form): new `EventGroupFormDailyStat` and `EventGroupFormFieldDailyStat` tables (foreign keys to `EventGroup` with `ON DELETE CASCADE`, the same CHECKs on non-negative counts and question-key shape as the event tables). New tables only: a brief SHARE ROW EXCLUSIVE lock on `EventGroup` for the foreign keys, no rewrite, no enum values; the previous release ignores both tables. |
| `20270201140000_wallet_passes` | [Wallet passes](WALLET_PASSES.md): nullable wallet credential columns on the one-row `InstanceSetting` (encrypted keys, identifiers, certificate expiry) and nullable `Event.latitude`/`Event.longitude` with the `Event_venue_coordinates` CHECK, added `NOT VALID` and validated in the same transaction. `ALTER TABLE "Event"` takes ACCESS EXCLUSIVE until commit through one scan (all new values NULL), so registration and event edits wait briefly: run it outside doors-open hours. No defaults, enum values or backfill; image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270201140000_wallet_passes) |
| `20270208070000_google_sheets_sync` | [Google Sheets sync](INTEGRATIONS.md#google-sheets): `InstanceSetting.googleSheetsSyncEnabled BOOLEAN NOT NULL DEFAULT false`. Catalogue-only column add with a brief ACCESS EXCLUSIVE lock on the single-row settings table; no rewrite. Image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270208070000_google_sheets_sync) |
| `20270206180000_integrations_framework` | [Integrations](INTEGRATIONS.md): new tables `IntegrationConnection`, `IntegrationSync`, `IntegrationSyncRow` and `IntegrationQuotaWindow` with CHECKs, and new enum types `IntegrationProvider`, `IntegrationConnectionStatus` and `IntegrationSyncStatus` (no values added to an existing enum). The foreign keys to `Organisation`, `User`, `Event` and `RSVP` take a brief SHARE ROW EXCLUSIVE lock for the catalogue change only; `IntegrationSyncRow.rsvpId` is `ON DELETE SET NULL` and indexed, so a registration delete does one index lookup there. No existing table is rewritten. Image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270206180000_integrations_framework) |
| `20270207200400_notion_integration` | [Notion sync](INTEGRATIONS.md#notion): nullable `InstanceSetting.notionClientId` and `notionClientSecretEncrypted`, and nullable `IntegrationSync.targetState` with a length CHECK (no default, no rewrite; brief ACCESS EXCLUSIVE locks on the two tables). No enum values; image-only rollback is safe. Notion sync needs outbound HTTPS to `api.notion.com`. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270207200400_notion_integration) |
| `20270201141800_email_preferences` | [Email preferences](EMAIL_PREFERENCES.md): new `EmailPreference` table (HMAC email key, organisation, optional event, category; CHECKs on the key shape and known categories; two partial unique indexes for one row per scope and an `emailKey` index; foreign keys to `Organisation` and `Event` with `ON DELETE CASCADE`) and `EventBroadcast.essentialNotice BOOLEAN NOT NULL DEFAULT false`. A brief SHARE ROW EXCLUSIVE lock on `Organisation` and `Event` for the foreign keys and a catalogue-only ACCESS EXCLUSIVE lock on `EventBroadcast` for the column, no rewrite, no enum values; the previous release ignores both (and does not enforce opt-outs while it runs). |
| `20270205020000_speaker_call` | [Call for speakers](SPEAKER_CALL.md): the new `EventPermission` value `REVIEW_PROPOSALS` (reserved, unused by the migration, so safe inside its transaction), four new enums and seven new empty tables (`SpeakerCall`, `SpeakerCallFormat`, `SpeakerCallField`, `SpeakerProposal`, `ProposalSpeaker`, `ProposalAnswer`, `ProposalReview`) with CHECKs. Brief SHARE ROW EXCLUSIVE locks on `Event`, `User`, `EventSpeaker` and `EventSession` for the foreign keys only; no existing column, row or registration/check-in table changes. An image-only rollback is safe while no row holds the new grant, which nothing can assign yet (see [the release notes](PRODUCTION_RELEASE.md#20270205020000_speaker_call)) |
| `20270204100000_custom_roles` | [Custom roles](PERMISSIONS.md#custom-roles): new `OrganisationRole` and `CollaboratorPreset` tables (cascading on `Organisation`), nullable `Membership.customRoleId` and `OrganisationInvite.customRoleId` (`ON DELETE SET NULL`) with member-only CHECKs added `NOT VALID` and validated in the same transaction. Brief ACCESS EXCLUSIVE locks on `Membership` and `OrganisationInvite` only (no rewrite); no registration or check-in table is touched. Additive; an image-only rollback treats custom-role holders as plain members until the roll-forward (see [the release notes](PRODUCTION_RELEASE.md#20270204100000_custom_roles)) |
| `20270204130000_volunteer_shifts` | [Volunteer shifts](VOLUNTEER_SHIFTS.md): new enum `CrewShiftAssignmentStatus`, enum value `EventPermission.MANAGE_VOLUNTEERS` (unused by the migration), `Event.crewShiftSignupEnabled` (`NOT NULL DEFAULT false`, catalogue-only), new `CrewShift` and `CrewShiftAssignment` tables with CHECKs and composite foreign keys, and a unique `EventCrewMember(id, eventId)` index. ACCESS EXCLUSIVE on `Event` only for the catalogue change; the crew index takes SHARE on `EventCrewMember` while it builds (at most 500 rows per event). Image-only rollback is safe until a `MANAGE_VOLUNTEERS` grant is saved. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270204130000_volunteer_shifts) |
| `20270204130200_sponsor_portal` | [Sponsor portal](SPONSOR_PORTAL.md), part 1: the `MANAGE_SPONSORS` value of `EventPermission`, the `SponsorRevisionStatus` and `SponsorDeliverableStatus` enum types and four new tables (`EventSponsorContact`, `EventSponsorRevision`, `EventSponsorDeliverable`, `EventSponsorDeliverableSubmission`) with CHECKs and a partial unique index. New, empty tables: the foreign keys take a brief SHARE ROW EXCLUSIVE lock on `EventSponsor`, `Event` and `User`, which does not block their reads or writes. No existing row changes. The previous release cannot read a saved `MANAGE_SPONSORS` grant: see [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270204130200_sponsor_portal) before an image-only rollback |
| `20270204150000_standalone_walk_ins` | [On-the-spot registration](FEATURES.md#on-the-spot-registration): the `EventDoorRegistration` table, `RSVP.registeredAtDoor` (`NOT NULL DEFAULT false`, no rewrite), `RSVP_walk_in_needs_pass` replaced by `RSVP_walk_in_shape` and the new `RSVP_door_registration_shape`, both `NOT VALID` and not validated (no scan), and an `UPDATE` resetting walk-in settings on the few events outside a group that kept them. ACCESS EXCLUSIVE on `RSVP` until commit, without a scan; row locks on the reset events; SHARE ROW EXCLUSIVE on `Event` for the new foreign key. Additive |
| `20270208040000_api_client_actor` | Groundwork for [machine API writes](API.md#writes): nullable `CheckInEvent.actorApiClientId` with an index and an `ON DELETE SET NULL` foreign key to `ApiClient`, `'api'` added to the `CheckInEvent_known_source` and `RsvpDayCheckIn_known_source` CHECKs, and the `CheckInEvent_api_actor_source` CHECK, each added `NOT VALID` and validated in the same transaction. `ALTER TABLE` on `CheckInEvent` and `RsvpDayCheckIn` takes ACCESS EXCLUSIVE on each until commit, through the index build and one validation scan per CHECK: check-ins wait for it, so run it outside doors-open hours; on a large instance pre-build the index `CONCURRENTLY` (same name, the migration uses `IF NOT EXISTS`). Additive; image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270208040000_api_client_actor) |
| `20270209070000_api_idempotency_keys` | [Machine API writes](API.md#idempotency): the new `ApiIdempotencyKey` table (digests of a client's key and request, the stored response, expiry) with CHECKs, a unique `(apiClientId, keyHash)` index, an `expiresAt` index and a foreign key cascading on `ApiClient`. Only the new table is built; the foreign key briefly locks `ApiClient`. Additive; image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270209070000_api_idempotency_keys) |
| `20270204150100_email_bounces` | [Bounce handling](EMAIL_BOUNCES.md): new tables `EmailSuppression` (HMAC email key, reason, source, organisation for complaints, expiry for soft bounces; CHECKs and two partial unique indexes), `EmailSoftBounce` and `EmailDeliveryDay` (two partial unique indexes), foreign keys to `Organisation` with `ON DELETE CASCADE`; enum types `EmailSuppressionReason` and `EmailSuppressionSource` used only by the new table; `EventBroadcast.bouncedCount INTEGER NOT NULL DEFAULT 0` and nullable `InstanceSetting.bounceAlertBasisPoints`/`complaintAlertBasisPoints`, CHECKs added `NOT VALID` then validated under SHARE UPDATE EXCLUSIVE. A brief SHARE ROW EXCLUSIVE lock on `Organisation` for the foreign keys and catalogue-only ACCESS EXCLUSIVE locks on `EventBroadcast` and `InstanceSetting`, no rewrite; the previous release ignores all of it (and neither classifies bounces nor enforces suppressions while it runs). |
| `20270205153140_wallet_pass_updates` | [Wallet pass live updates](WALLET_PASSES.md#live-updates): `InstanceSetting.walletLiveUpdatesEnabled` (default false), new `WalletPass`, `WalletPassToken` and `WalletDeviceRegistration` tables, and change triggers on `RSVP`, `Event`, `EventPage`, `EventInstance`, `EventSeries`, `EventGroup`, `Organisation` and `Pass` that write only `WalletPass`. `CREATE TRIGGER` and the new foreign keys take SHARE ROW EXCLUSIVE on those tables until commit; nothing is scanned or backfilled, so writes wait only sub-second: run it outside doors-open hours. No enum values; image-only rollback is safe. Live updates need outbound HTTPS to `api.push.apple.com`, `oauth2.googleapis.com` and `walletobjects.googleapis.com`. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270205153140_wallet_pass_updates) |
| `20270207200000_email_provider_events` | [Provider webhooks](EMAIL_BOUNCES.md#provider-webhooks): new tables `EmailFeedbackReceipt` (outbox message id and reason, CHECKs) and `EmailProviderWebhook` (one row per provider turned on, CHECK on its value), enum type `EmailEventProvider` used only by the new table; no foreign key and no existing table altered, so no lock on existing tables. The previous release ignores both tables and sends mail without the reference header. |
| `20270207200100_check_in_recorded_at` | Machine API check-in feed ([API](API.md)): nullable `CheckInEvent.recordedAt`, then its default (`timezone('UTC'::text, now())`), both catalogue-only; existing rows stay NULL, nothing is rewritten or updated. `ALTER TABLE "CheckInEvent"` takes ACCESS EXCLUSIVE until commit, so check-in writes wait for that moment: run it outside doors-open hours. No enum values; image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270207200100_check_in_recorded_at) |
| `20270207200110_check_in_recorded_at_index` | Machine API check-in feed: `CheckInEvent_recordedAt_occurredAt_idx` on `CheckInEvent(recordedAt, occurredAt)`, so a poll reads only the rows recorded since its cursor; additive only, in its own migration. The build blocks check-in writes while it runs: run it outside doors-open hours, or on large instances pre-build it with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (same name), which makes the migration a no-op. Rollback: `DROP INDEX "CheckInEvent_recordedAt_occurredAt_idx"` (the previous release does not use it) |
| `20270208180000_session_check_in` | [Session check-in](SESSION_CHECK_IN.md): `Event.sessionCheckIn` and `Event.stationSessionCheckIn` (default `false`), `CheckInList.sessionId` (nullable, unique, cascading from `EventSession`) and `CheckInList.stationEnabled` (default `false`), the `CheckInList_station_custom_only` CHECK and the list source CHECKs widened to `venue-station` (both `NOT VALID`, no scan), and the active-name index re-created for organisers' own lists. Catalogue-only column adds under a brief ACCESS EXCLUSIVE on `Event` and `CheckInList`; the index builds read `CheckInList` only. Additive, no enum value |
| `20270208050000_email_bounce_mailbox` | [Bounce handling](EMAIL_BOUNCES.md#the-bounce-mailbox): nullable or constant-default `InstanceSetting` bounce mailbox columns (catalogue-only ACCESS EXCLUSIVE on a one-row table, no rewrite) with CHECKs `InstanceSetting_bounce_imap_port` and `InstanceSetting_bounce_mailbox_complete` added `NOT VALID` and validated under SHARE UPDATE EXCLUSIVE; new tables `EmailSendRecord` and `EmailBounceMailboxState` without foreign keys, so nothing else is locked. No enum value; the previous release ignores all of it (and sends with the plain envelope sender, never polling). |
| `20270208190000_mcp_server` | [MCP server](MCP.md): new tables `OrganisationMcpSettings` (per-organisation switch, off by default, and allowed tool groups) and `McpUsageDay` (daily call counts), each with an `ON DELETE CASCADE` foreign key to `Organisation`. No change to existing tables or enums; the foreign keys take a brief SHARE ROW EXCLUSIVE lock on `Organisation` for the catalogue change only |
| `20270209080000_push_notifications` | [Push notifications](PUSH_NOTIFICATIONS.md): new tables `PushSubscription` (one owner by CHECK, encrypted endpoint, digest unique per owner, cascading keys to `User`, `RSVP`, `MobileSession`) and `PushMessage` (the queue, site-path and text CHECKs, unique per device and dedupe key), four `InstanceSetting` columns (`webPushEnabled` default false). Brief SHARE ROW EXCLUSIVE on the referenced tables for the foreign keys, nothing validated; no enum values. The previous release ignores all of it. |
| `20270209110000_mcp_oauth` | [MCP OAuth](MCP.md#oauth-for-hosted-assistants-part-c): new tables `McpOAuthClient`, `McpOAuthAuthorizationCode`, `McpOAuthGrant` and `McpOAuthRefreshTokenHistory` (token digests only), cascading from `User`, `Organisation` and each other, with CHECKs on empty tables. No change to existing tables or enums; the foreign keys take a brief SHARE ROW EXCLUSIVE lock on `User` and `Organisation` for the catalogue change only. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270209110000_mcp_oauth) |
| `20270210050000_speaker_portal` | [Speaker portal](SPEAKER_PORTAL.md): enum value `EventPermission.MANAGE_SPEAKERS` (unused by the migration), enum type `SpeakerRevisionStatus`, new tables `EventSpeakerRevision`, `EventSpeakerQuestion`, `EventSpeakerAnswer`, and nullable or constant-default columns on `EventSpeaker`, `EventSessionSpeaker`, `EventResource`, `EventPage` and `RSVP` (`speakerId`) with CHECKs validated in the same transaction. ACCESS EXCLUSIVE on those five tables until commit (one scan of `EventSpeaker`, `EventResource` and `RSVP` for the CHECKs and indexes): registration and check-in wait; run in a quiet window on large instances. Rollback: remove the grant before an image-only rollback ([Production release](PRODUCTION_RELEASE.md#20270210050000_speaker_portal)) |
| `20270210180000_push_app_channels` | [Push notifications](PUSH_NOTIFICATIONS.md#the-app-channels), part 2: nine `InstanceSetting` columns for the Android (FCM) and iOS (APNs) channels, both off by default (`fcmEnabled`, `apnsEnabled`, `apnsSandbox` default false; the rest nullable, secrets encrypted). Catalogue-only ACCESS EXCLUSIVE on the one-row table; no enum values, no new constraint. The app channels need outbound HTTPS to `oauth2.googleapis.com`, `fcm.googleapis.com` and `api.push.apple.com` (HTTP/2). See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270210180000_push_app_channels) |
| `20270212060000_collaborator_granted_by` | [When a member loses access](PERMISSIONS.md#when-a-member-loses-access): nullable `EventCollaborator.grantedByUserId` (`TEXT`, no default, no foreign key, no index, no backfill). A catalogue-only column add under a brief ACCESS EXCLUSIVE lock on `EventCollaborator` (not a registration or check-in table); no rewrite or scan. Existing grants keep NULL ("giver not recorded") and are never listed for review. No enum values; the previous release ignores the column, so an image-only rollback is safe. See [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270212060000_collaborator_granted_by) |
| `20270212070000_ticket_scan_code` | [Ticket check-in codes](SECURITY.md#ticket-check-in-codes): the function `ticket_scan_code()`, `RSVP.scanCode` (`NOT NULL DEFAULT ticket_scan_code()`), the `RSVP_scan_code_shape` CHECK and the unique index `RSVP_scanCode_key`. The default is volatile, so PostgreSQL **rewrites `RSVP` and rebuilds its indexes** to give every existing registration its own code, under ACCESS EXCLUSIVE until commit: registration, check-in and every read of `RSVP` wait. Measured at about 5 seconds per 100,000 registrations on a laptop; nothing else is locked and no row trigger fires. Run it outside doors-open hours, with the lock timeout from the checklist below. It also marks the live wallet passes of confirmed registrations due (row locks on `WalletPass` only), so the wallet update worker delivers each once with the new barcode at its usual pace. Additive; image-only rollback is safe, with the caveat in [PRODUCTION_RELEASE](PRODUCTION_RELEASE.md#20270212070000_ticket_scan_code) |

#### Lock checklist for the team, judging and large-event migrations

Prisma applies each migration in one transaction, without a lock timeout. The
six migrations that alter `Event` (`team_registration`, `hackathon_judging`,
`judging_results_announced`, `judging_ops`, `attendance_confirmation`,
`hackathon_email_toggles`) and the two that alter `RSVP` (`team_registration`
and `event_crew`) wait for an ACCESS EXCLUSIVE lock on that table, and while
they wait every new read and write of the table from the running pods queues
behind them. `event_crew` also validates its new `RSVP` CHECK inside the same
transaction, under that lock. `20261026000000_large_event_indexes` blocks
writes to `RSVP`, `Team`, `Submission` and `EventInvite` while its indexes
build (about 2 seconds per million registrations). On a quiet database the
whole upgrade takes well under a second. Before running the migration job:

1. Deploy at low traffic, and make sure nothing holds a long transaction:

   ```sql
   SELECT pid, state, now() - xact_start AS age, left(query, 80)
   FROM pg_stat_activity
   WHERE datname = current_database() AND xact_start IS NOT NULL
   ORDER BY xact_start;
   ```

   End long reports and `idle in transaction` sessions before you continue.
2. On a large instance, pre-build the large-event indexes on the existing
   tables without blocking writes. The migration's `IF NOT EXISTS` then skips
   them:

   ```sql
   CREATE INDEX CONCURRENTLY IF NOT EXISTS "RSVP_eventId_createdAt_id_idx" ON "RSVP"("eventId", "createdAt", "id");
   CREATE INDEX CONCURRENTLY IF NOT EXISTS "RSVP_eventId_checkedInAt_id_idx" ON "RSVP"("eventId", "checkedInAt", "id");
   CREATE INDEX CONCURRENTLY IF NOT EXISTS "EventInvite_eventId_createdAt_id_idx" ON "EventInvite"("eventId", "createdAt", "id");
   ```

   `Team` and `Submission` are created by earlier migrations in this release,
   so they do not exist yet and are empty when their indexes are built. A
   failed `CONCURRENTLY` build leaves an `INVALID` index: drop it and run the
   statement again before migrating.
3. Give the migration job a lock timeout, so it fails fast instead of
   queueing the whole site behind a long transaction. Add it to the
   migrator's `DATABASE_URL` only (not the application's):
   `…?sslmode=require&sslaccept=strict&options=-c%20lock_timeout%3D5s`. A migration that
   times out rolls back atomically (nothing from it is left behind); mark it
   with `npx prisma migrate resolve --rolled-back <migration_name>`, end the
   blocker, and run `npm run db:deploy` again.
4. If the job does wait on a lock, find the blocker with
   `SELECT pid, pg_blocking_pids(pid), left(query, 80) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;`
   and end it (`SELECT pg_terminate_backend(<pid>);`) rather than killing the
   migration job, which would leave a failed migration to resolve.

### Upgrading past 1.0 (teams, judging, attendance confirmation, crew)

The step-by-step runbook for the 2026-10-27 production release (from
`bf7a04d`), with rehearsal timings and post-deploy checks, is in
[Production release → Upgrading from production `bf7a04d`](PRODUCTION_RELEASE.md#upgrading-from-production-bf7a04d).

These notes apply when the running release predates the migrations above
(for example 1.0.0) and the new one includes them.

**Before you deploy**

1. Take a backup (`npm run db:backup`) and keep it until the new release has
   run for a while: it is the rollback path (below).
2. Check the production schema for hand-made drift, read-only, from a
   checkout of the *running* release:
   `npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code`.
   A database built by 1.0.0's own migrations already shows three known
   differences, which `20261026000000_large_event_indexes` and
   `20261027000000_drop_orphan_event_session_type` resolve: the definition of
   `RSVP_eventId_status_checkedInAt_createdAt_id_idx`, the missing
   `EventFeedbackForm_eventId_idx`, and the orphaned `EventSessionType` enum.
   Anything else was changed by hand; resolve it before upgrading. After the
   upgrade the same command, run from the new release, must report no
   difference (CI checks this for a freshly migrated database).
3. `SHOW timezone;` on the database. Yuyu stores UTC wall-clock times and,
   from this release, its raw SQL converts explicitly, so any server
   TimeZone works; a non-UTC value is still worth knowing when reading rows
   by hand.
4. If you deploy images from Docker Hub rather than building from source,
   check that the **Publish Docker Hub images** workflow has run green for
   the commit you deploy; it needs the repository settings listed in
   [Docker Hub Actions](DOCKERHUB_ACTIONS.md) (`DOCKERHUB_USERNAME` and the
   related settings). Publishing is paused for now, so build from source
   until it is turned back on.

**Do not run the old and new release side by side.** The old release's
outbox worker does not know the new email kinds (`team-created`,
`team-member-added`, `submission-received`, `submission-link`,
`results-published`, `attendance-check`, the event-group
`group-booking`, and the guest form's `registration-sign-in`; the full list is `OUTBOX_KINDS_ADDED_AFTER_1_0` in
`lib/outbox.ts`): if it claims one, it marks it
`FAILED` with `PermanentOutboxError`. Cut over in one step: the
[Docker guide](DEPLOYMENT_DOCKER.md) already stops the old container before
the new one serves traffic; with Helm, deploy this release with
`--set updateStrategy.type=Recreate --set updateStrategy.rollingUpdate=null`
(a short outage), or scale the old ReplicaSet to 0 before the new pods take
traffic. As a safety net, the new release returns such rows to the queue
once (`lastError` "Requeued: an older release could not send this kind"),
for rows created in the last 7 days. After the rollout, Super admin → Email
health should show no `FAILED` rows of those kinds with `PermanentOutboxError`;
use **Retry failed email** for any that remain.

**Rollback.** Rolling the image back without the database is safe only
until new-feature data exists. Once a `CREW` page section or a `JUDGE`
co-organiser permission has been saved, the old release's Prisma client
fails to read those rows (public event pages and dashboards answer 500).
The old code also counts crew against capacity and treats team events as
individual events. Roll back by restoring the pre-upgrade backup. If you
must keep the new data instead, first delete the `CREW` rows from
`EventPageSection` and remove `JUDGE` from every
`EventCollaborator.permissions` array, accept that the old release ignores
crew and team mode, and expect any queued email of the new kinds to fail.

## Instance-managed services

Use `/super-admin/settings` with a fresh super-admin TOTP proof to configure SMTP, Google SSO, and displayed backup posture. Stored SMTP and Google client secrets are write-only and encrypted at rest; retain a source-of-truth copy in the deployment secrets manager for disaster recovery. Environment values are legacy fallbacks, so migrate deliberately and verify sign-in and outbox delivery after changing their source. Panel settings are read from PostgreSQL at send and sign-in time, so they apply on every replica, in Docker, Helm, and plain Node deployments, without a restart or rebuild.

**Upgrade note (SMTP settings):** saved panel SMTP now replaces the environment as a whole. Earlier releases filled a missing saved username or password from `SMTP_USER`/`SMTP_PASSWORD`; that no longer happens, and production refuses unauthenticated SMTP unless the private-relay option is set. Before deploying, run `node scripts/check-instance-secrets.mjs`; after deploying, use **Send test email** in Super admin → Settings, and if it fails, re-enter the SMTP username and password there. **Retry failed email** requeues only failures from the last 7 days, so stale broadcasts are not resent after an outage.

`MFA_ENCRYPTION_KEY` must be identical on every replica and job, and stable. A replica with a different key stays healthy but cannot send email, sign in with Google, post alerts, or verify TOTP. Before rotating or re-deploying, run `node scripts/check-instance-secrets.mjs` (or set `migration.checkInstanceSecrets=true` in Helm); it never prints decrypted values.

### Operational alerts webhook

The same page holds an optional **Alerts webhook**: a Mattermost (or Slack-compatible) incoming-webhook URL. When enabled, each app process posts to it:

- uncaught server errors from page renders, route handlers, Server Actions, and the proxy (Next.js `onRequestError`), with the route pattern rather than the request path;
- every server `console.error` line, and `console.warn` lines when **Include warnings** is on, which covers Next.js' own uncaught-exception and unhandled-rejection logging;
- Auth.js sign-in failures with their error type (for example `OAuthCallbackError`); expected outcomes of using the sign-in form are not alerts (a wrong password, an unverified email, the password step of an MFA sign-in, a request without its CSRF token, a declined sign-in); outbox email delivery failures with the SMTP error code (a retried failure is a warning, a permanent one an error), and failed scheduler runs;
- browser crashes caught by the app error boundaries, through `POST /api/client-errors`;
- an *Instance started* note each time a process boots, which marks deploys and restarts.

A browser that leaves or closes a page while it is still streaming is not an error: React aborts the render with "The destination stream closed early.", which Next.js still logs (`⨯ Error: … digest: …`) and passes to `onRequestError`. Neither path turns it into an alert.

The URL embeds its own credential, so it is encrypted like the SMTP password and only its host is shown. It must be on a public host and port 443 or 8443, under the same target rules as organisation webhooks (checked on save, on the test and before every post, with the connection pinned to the checked address and no redirects); for a chat server on your own network set `OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS=1` ([Configuration](CONFIGURATION.md#organisation-webhooks)), which still refuses link-local addresses and, in production, loopback. After upgrading, an instance whose saved URL points at a private address stops posting until that variable is set, and logs one line saying so. Use **Send test message** after saving: it reports success, the HTTP status the webhook gave, that the address is not allowed, or that the webhook could not be reached. Alert text is redacted before it leaves the instance (URLs and connection strings, email addresses, bearer values, `token=`-style parameters, and long opaque strings), identical alerts are collapsed for five minutes with a repeat count afterwards, and each process sends at most 30 alerts a minute. Delivery is best effort with a 5-second timeout and never fails the request that raised it. With several replicas, expect one *Instance started* note per replica; each process re-reads the webhook setting at most every 60 seconds, so a change saved on one replica reaches the others within a minute. Every app process needs outbound HTTPS to the webhook host.

The backup fields do not run, retain, or restore backups. Keep those controls with the database provider and record successful backups and restore drills in the instance operations area.

## Backup and incident minimums

- The repository provides database archives for operator-initiated backups and restores. Install PostgreSQL `psql`, `pg_dump`, and `pg_restore` clients compatible with the managed PostgreSQL server in the production release environment. The commands use a temporary owner-only PostgreSQL password file rather than placing the database URL/password in child-process arguments. They run with a `077` umask, so archives, metadata and unfinished dumps are readable by the owner only, and they remove the password file, unfinished dumps and downloaded restore archives when they are interrupted (Ctrl-C, `kill`, a closed terminal). After a hard kill (`kill -9`, power loss) the next backup removes such leftovers once they are more than two hours old. The `backups/` directory is gitignored, must reside on encrypted host storage, and retains the newest seven complete archive pairs.
- **Encrypt archives with age.** Set `BACKUP_AGE_RECIPIENT` to an [age](https://age-encryption.org) public key (`age1...`; several keys separated by commas, or an SSH public key) and `npm run db:backup` encrypts every archive to it before storing or uploading it: the plaintext dump is removed at once and the archive is `yuyu-backup-<time>.dump.age`, with its checksum and `"encryption": "age"` in the metadata sidecar. The backup host needs only the `age` command and the public key. Keep the private key off that host (for example in the secrets manager or offline with the disaster-recovery documents): whoever holds a copy of the backups cannot read them without it, and **a lost private key means the encrypted backups cannot be restored**. Generate a key pair with `age-keygen -o yuyu-backup.key` and use the `Public key:` line it prints. To restore an encrypted archive (from `--file` or `--s3-key`), set `BACKUP_AGE_IDENTITY_FILE` to the private key file for that command only; the decrypted copy is owner-only and removed when the command ends, also when it is interrupted. Without `BACKUP_AGE_RECIPIENT`, archives are plaintext `.dump` files: `npm run db:backup` still writes the local archive (a missed backup is worse) and prints a boxed warning to stderr; with `--s3-bucket` it then refuses the upload and exits 1, naming the local archive it kept. A plaintext `.dump` is a complete, readable copy of the database protected only by file permissions, the disk and the bucket. That copy includes working ticket, pass, team join, crew sign-up, certificate and sponsor booth links, which are stored as is so Yuyu can show them again ([Security](SECURITY.md#tokens-and-sensitive-links)). To keep or upload one on purpose, pass `--allow-unencrypted` (or set `BACKUP_ALLOW_UNENCRYPTED=1`), which also silences the warning. The warning goes to the command's output only: the backup script cannot reach the operational alerts webhook, so have the scheduler keep or mail stderr. The pre-restore safety backup that `npm run db:restore` takes is encrypted the same way when the variable is set, and is written in plaintext otherwise, so a restore never stops for want of a key.
- Create a local backup from the repository directory with `npm run db:backup`. The command loads `.env` when that file is present for local operation, while explicitly injected environment values retain precedence in CI and production. It reads only `DATABASE_URL` for the database connection, requires its TLS setting, queries the live database size to require 20% plus 256 MiB of free-space headroom, and writes a compressed custom PostgreSQL archive plus a SHA-256 metadata sidecar.
- To additionally copy an archive to a **dedicated private backup bucket**, give the command the bucket settings as arguments and the credential through the environment (never save either in application settings or repository files):

  ```bash
  read -r -s BACKUP_S3_SECRET_ACCESS_KEY   # type or paste; not echoed, not in shell history
  export BACKUP_S3_SECRET_ACCESS_KEY BACKUP_S3_ACCESS_KEY_ID=short-lived-access-key
  npm run db:backup -- \
    --s3-bucket yuyu-production-backups \
    --s3-region region-name \
    --s3-endpoint https://s3.example.com \
    --s3-prefix yuyu-production \
    --s3-server-side-encryption AES256
  unset BACKUP_S3_SECRET_ACCESS_KEY BACKUP_S3_ACCESS_KEY_ID
  ```

  The credential is read from `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY`. With neither set, the AWS SDK default chain applies (an instance or workload role, `AWS_*` variables, a shared profile). The application's own `S3_ACCESS_KEY_ID` is never used for backups. The older `--s3-access-key-id`/`--s3-secret-access-key` arguments still work but print a warning: a secret on the command line is visible to other users of the host through the process list and stays in the shell history.

  Uploads ask the provider to encrypt the archive and its metadata at rest with `AES256` (SSE-S3) by default; `--s3-server-side-encryption aws:kms` (optionally with `--s3-kms-key-id`) uses a KMS key instead. Some S3-compatible stores reject the request header (MinIO without a KMS, for example); the upload then fails with the store's error code and a message naming `--s3-server-side-encryption none`, and the local archive is kept. Other upload failures show the provider's error code (`AccessDenied`, `NoSuchBucket` and so on) but never its message, which can carry request details. Pass that option for those stores and enable default encryption on the bucket instead. Add `--s3-force-path-style` only for providers that require it. The bucket must be private and grant this credential only the object operations needed for the selected prefix (plus use of the KMS key with `aws:kms`). Prefer short-lived bucket-scoped credentials.
- Restore is deliberately destructive. It refuses development/test/localhost targets and requires both the parsed database name and an explicit production acknowledgement. To restore through a local proxy or tunnel to the production server (cloud-sql-proxy, an SSH port-forward), add `--via-local-tunnel`; development and test database names are still refused. It creates a local safety backup before replacing data, then runs the migration status and production schema verification checks:

  ```bash
  npm run db:restore -- \
    --file backups/yuyu-backup-2026-08-30T00-00-00-000Z.dump \
    --production \
    --confirm-database yuyu
  ```

  To restore a remote archive, replace `--file` with `--s3-key yuyu-production/yuyu-backup-2026-08-30T00-00-00-000Z.dump`, supply the same bucket options used for upload, and export `BACKUP_S3_ACCESS_KEY_ID`/`BACKUP_S3_SECRET_ACCESS_KEY` as for the backup. An archive stored with provider-side encryption needs no extra option: the provider decrypts it for a credential that may read the object (and use the KMS key). Archives are streamed for upload, download and checksum rather than loaded into process memory; remote restores are downloaded temporarily, checksum-verified, restored, and removed from local temporary storage, also when the command is interrupted. Keep the provider bucket as the disaster-recovery source and perform a documented restore drill at least quarterly.

  ```bash
  npm run db:restore -- \
    --s3-key yuyu-production/yuyu-backup-2026-08-30T00-00-00-000Z.dump \
    --s3-bucket yuyu-production-backups \
    --s3-region region-name \
    --s3-endpoint https://s3.example.com \
    --s3-prefix yuyu-production \
    --production \
    --confirm-database yuyu
  ```
- Test a point-in-time database restore every quarter and record the recovery time and data-loss window.
- Alert on failed backups, failed migrations, a stale outbox heartbeat, pending/processing email queue growth, outbox messages in `FAILED`, unavailable Redis, elevated 5xx rates, and database saturation. Treat a provider acceptance response as SMTP handoff, not inbox placement; monitor bounces and delivery events with the selected transactional-email provider.
- Rotate `AUTH_SECRET`, `CRON_SECRET`, OAuth credentials, SMTP credentials, and database credentials through the secrets manager; rehearse revocation.
- Keep an incident log, publish a security-contact address, and document breach notification responsibilities for each deployment region.

## Privacy operations

- Page visit counts ([Features](FEATURES.md), "Page visits") need nothing to run: the request path adds to Redis keys under `yuyu:pa:` (counters and HyperLogLogs expire after 3 days, the daily salt after 2), and every scheduler pass moves them into `EventPageDailyStat` and `EventTrafficSource` (event group pages: keys under `yuyu:pa:g:`, queued in `yuyu:pa:g:dirty`, moved into `EventGroupPageDailyStat` and `EventGroupTrafficSource`). If the scheduler stops for more than 3 days, the uncounted visits of that time are lost; nothing else is affected. Turn counting off in Super admin → Settings → **Count page visits and registration form use**; already-counted totals stay until their events (or event groups) are deleted.
- Registration form counts ([Features](FEATURES.md), "Registration form") work the same way under Redis keys `yuyu:fa:` (signed counters per event-day and per question, expiring after 3 days, no salt or hash), moved by the same scheduler pass into `EventFormDailyStat` and `EventFormFieldDailyStat` (event group forms: keys under `yuyu:fga:`, moved into `EventGroupFormDailyStat` and `EventGroupFormFieldDailyStat`); if the scheduler stops for more than 3 days, the uncounted steps of that time are lost. They follow the same switch, Super admin → Settings → **Count page visits and registration form use**. Nothing stored identifies a person or holds an answer, so there is nothing to export or erase per guest.

- Collect only fields necessary for each event and document the purpose/retention period.
- Users can download their own data from `/account/registrations` (`GET /api/exports/account`, audited as `ACCOUNT_DATA_EXPORTED`). Fulfil other access, correction, and deletion requests through audited administrator workflows.
- Purge expired verification tokens, old offline rosters, unused assets, and guest registration data according to the published retention policy.
- Do not place passwords, reset tokens, ticket tokens, full registration answers, or email addresses in application logs or audit metadata.
- One person holds one registration per event (account or guest email; docs/SECURITY.md). Registrations made before that check may still pair an account registration with a guest registration of the same email. To list them (read-only; resolve each with the organiser, for example by removing the guest row from Guests):

  ```sql
  SELECT r."eventId", r."eventInstanceId", p."email", count(*) AS registrations
  FROM "RSVP" r
  LEFT JOIN "User" u ON u."id" = r."userId"
  CROSS JOIN LATERAL (SELECT lower(coalesce(u."email", r."guestEmail")) AS "email") p
  WHERE r."passId" IS NULL AND p."email" IS NOT NULL
  GROUP BY r."eventId", r."eventInstanceId", p."email"
  HAVING count(*) > 1;
  ```
