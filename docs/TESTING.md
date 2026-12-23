# Testing and quality gates

[Documentation index](README.md)

## Test suites

### Unit tests

```bash
npm run test:unit
```

Fast Vitest tests cover validation and isolated domain/security behavior. Watch mode is available with `npm run test:unit:watch`.

Machine API coverage includes bearer parsing and hashing, credential state, strict DTOs, cursor validation, scope behavior, and forbidden-field regression checks.

Mobile API coverage includes token hashing, rotation and refresh-reuse revocation, version-stale session rejection, envelope/error mapping, DTO forbidden-field regressions, Google ID-token verification failures (local JWKS), the app-link association files, and `mobile-api-contract`, which validates `docs/mobile-api-fixtures/` against `docs/mobile-api.openapi.yaml` and the routes' Zod schemas and checks that the spec lists exactly the implemented routes. The `mobile-api` integration suite covers sign-in/refresh/reuse, sign-out everywhere, cross-tenant `NOT_FOUND`, a `CHECK_IN`-only collaborator (check-in published through `commitCheckInProjection`, no approval or email), the organiser programme with speakers and effective times for every organiser, own-RSVP cancellation, and ticket-token ownership.

Other security-relevant unit suites include `event-capabilities` (the dashboard permission matrix in `docs/PERMISSIONS.md` for every role and grant, including the check-in list flags), `check-in-lists` (list schemas, the list eligibility gate reusing the entry gate, the duplicate message and eligible counts), `attendee-export-route` (including the per-list CSV columns), `super-admin-page-guards` (fails if any `app/super-admin/**/page.tsx` omits `await requireSuperAdminMfa()`), the live-ticket suites (`ticket-check-in-events`, `ticket-check-in-publish`, `ticket-check-in-routes`, `ticket-check-in-watcher`, `use-ticket-check-in`), `account-data-export` and `account-organisations-actions`, `short-link-actions` and `short-link-resolve`, `broadcast-designs`, `event-publishing`, `safe-http-url`, and `image-validation`.

Organisation webhooks are covered by `webhooks` (signature against a fixed HMAC vector and verification, whsec_ secret shape, domain-separated secret encryption, every blocked IPv4/IPv6 range including IPv4-mapped, NAT64 and 6to4 forms, decimal/hex/octal IP literals, `localhost.` and internal names, ports and URL credentials, the dev/test flag never honoured in production, DNS answers with any private address, pinned lookup, host-only audit labels, payload DTO forbidden-field regression, and the retry schedule with jitter), `production-check-script` (refuses `WEBHOOKS_ALLOW_PRIVATE_TARGETS`), `retention` and `outbox-worker` (webhook purge and delivery in the scheduler pass), and `migration-safety`.

The outbox send rate is covered by `outbox-worker` (the default 20 a minute over one pooled connection, pacing, the per-minute cap, the 40-second budget, stopping at an SMTP login failure, a budget shared by replicas, the 20-a-minute fallback when Redis fails, and 3,000 emails in under 25 minutes at 240 a minute on a fake clock), `email-send-rate` (rate resolution and limits, spacing, the per-minute window, connection-error classification, one pooled transport per pass closed afterwards, and a login failure returning the message without using an attempt), `instance-admin-actions` (saving and validating the rate) and the PostgreSQL suite `outbox-send-rate` (the setting, its CHECK, and the paused batch against real rows).

Event crew is covered by the `crew` unit suite (crew profile and organiser schemas: trimming, lowercase email, limits, `http(s)`-only LinkedIn URLs, upload-only photos, unknown keys refused; join token shape and path; the food-preference summary), `email-construction` (crew ticket wording, escaped) and `outbox` (the crew flag read from the RSVP at delivery).

Per-day check-in ([Separate check-in for each day](DAILY_CHECK_IN.md)) is covered by the `check-in-days` unit suite (operating days, the day start, clock changes, events crossing midnight, the 31-day cap, clamping before Day 1 and after the last day, invalid time zones) the `check-in-day-picker`, `offline-daily-check-in` and `daily-check-in-surfaces` unit suites, and the `daily-check-in*.db.test.ts` PostgreSQL suites below.

Event groups ([Event groups](EVENT_GROUPS.md)) are covered by the `event-group-rules` unit suite (eligibility reasons, settings defaults and limits, main entry before activities), the `pass-tokens` unit suite (scan code, view token and manage token formats, independence, SHA-256 storage and shape checks), `group-pass-guards` (409 `PASS_REQUIRED` from `/api/rsvp` and the mobile error mapping, reserved event slugs, `/pass/` no-store and robots), `group-pass-pages` (ticket links redirect to the pass; no attendance confirmation card on grouped events), `walk-in-rules` (entry modes and walk-in places), `fast-scan` (fast scan results and the ignore window), `main-entry-note` (when the note shows), `booking-guest-list` (booking and guardian details in Guests · People), `group-booking-places` (a booking is refused rather than split), `offline-pass-match` (pass codes in the offline roster), `grouped-event-registration` (a grouped event's page links to its published group page, or says no registration is needed at a walk-in-only event), `guest-row-walk-in` (the **Walk-in** chip), `group-link-share` (the group page link and QR download), `pass-manage-link-rate-limit` (manage-link emails have their own per-email and per-address limits, apart from password resets), and the PostgreSQL suites below.

Team registration unit suites are `team-validators` (event team settings, series refusal, team names, registration intents, seeker limits), `team-units` (unit counting, oldest-unit promotion, leadership handover), `team-token` (token shape and SHA-256 storage), `team-dto` (join page and seeker list never expose member names, emails, answers, or tickets), `team-outbox` (the `team-created` and `team-member-added` kinds, dropped when the link was retired), and `guest-list-teams` (the Guests list "In a team" and "Solo" filters and team-name search).

Hackathon judging unit suites are `judging-validators` (submission content with `https:`-only links checked by `URL`, settings, rubric, awards, scores, and reviews), `judging-score` (the result-score formula, one-decimal rounding, and shared tie ranks), `judging-dto` (public results, gallery, judge, and entrant views never expose emails, answers, tickets, scores, comments, or disqualification reasons), `judging-outbox` (the `submission-received`, `submission-link`, and `results-published` kinds; the link token is a capability), `judging-permissions` (JUDGE opens only the judging workspace; judge-only detection), `event-collaborator-actions` (JUDGE grants, never on a series), `submission-actions` (how the team page, account, and submission link reference a project; audit; the ticket page's link request), `submission-account` (projects in the personal data export and the Account → Registrations link), `judge-workspace` (judge progress and score inputs), and `project-links` (public project links).

Attendance confirmation unit suites are `attendance-check` (the pure rules: only CONFIRMED one-off registrations are recipients, badge states, open strictly until the start, the 12-hour reminder interval, closed reasons with cancellation first, the `?answer=` preselect; the 256-bit base64url token, its SHA-256 storage and shape check; the strict send, setting and reply validators with the 500-character note and control characters removed; the `attendance-check` outbox payload and kind, delivery that deletes the capability row and drops a rotated, answered, unconfirmed or cancelled-event question, expiry at the start; and the email's absolute Yes/No links, escaping and reminder subject), `attendance-guest-list` (the People filter, badge, counts and CSV cells), and `attend-page` (the `/attend/:token` page and form: `noindex`, `no-referrer`, real 404s, own details only, the release warning and the closed states), plus the `/attend/` rows of `proxy-headers`, `next-config-headers` and `robots`.

The help centre is covered by `help-content` (manifest slugs and section ids are unique and safe path segments, the manifest matches the MDX files one to one, and every article link, anchor and screenshot resolves), `help-access` (signed-out visitors and plain members read public sections only, owners and admins add the developer sections, the verified super-admin reads everything, restricted articles are hidden from navigation and search, and the search index is private), and `help-screens-guard` (the screenshot seed runs only with `HELP_SCREENS_SEED=1`, outside production, against a local database). Run `npx vitest run tests/unit/help-content.test.ts` after adding or editing an article. Help-centre screenshots are recaptured with `npm run help:screenshots` against a disposable local database only ([`content/help/README.md`](../content/help/README.md)); nothing in CI runs it.

Instance settings and operations are covered by `ops-alerts` (redaction, de-duplication, and rate caps), `instance-settings` (saved SMTP replaces the environment as a whole), `instance-config-secrets` (a named error for an unreadable secret after a key change), `auth-google-runtime` (Google SSO follows saved settings and fails safe), `instance-admin-actions` (fresh MFA gate, no plaintext secrets to Prisma, webhook settings, hosting credit save/reset validation and audit), `hosting-credit`, `hosting-credit-settings` and `hosting-credit-render` (the default credit, https-only links, the per-process cache and database fallback, and the About page and footers when the credit is default, custom or hidden), `super-admin-maintenance-actions` (failed-email requeue limited to the last 7 days, UI-safe errors, rate limits), and `production-check-script` (no SMTP or Google environment required, blank placeholders treated as unset). Instance branding is covered by `instance-branding` (home path validation against open-redirect and loop tricks, name and logo key rules, the defaults with nothing saved, the cached loader and fresh home-path read, and escaped email header, footer and sign-off).

### PostgreSQL integration tests

Use a separate, disposable database, never the development database
(`yuyu_dev`) and never production. The suites create and delete their own rows
and assume nothing else is writing to the database. With the development
Compose PostgreSQL:

```bash
docker compose up -d
docker compose exec postgres createdb -U yuyu yuyu_test
DATABASE_URL="postgresql://yuyu:yuyu_dev@localhost:5432/yuyu_test" npm run db:deploy
TEST_DATABASE_URL="postgresql://yuyu:yuyu_dev@localhost:5432/yuyu_test" npm run test:integration
```

The suite does not apply migrations itself, so re-run the `db:deploy` line after
pulling new migrations. `TEST_DATABASE_URL` is mandatory
(`vitest.integration.config.mts` refuses to start without it) and replaces
`DATABASE_URL` for every Prisma client in the run, so the suite cannot silently
inherit the application's database. Files run one at a time.

Keep each file independent of the others and of the wall clock, so the suites
pass in any file order (`--sequence.shuffle.files`) and at any hour:

- Name rows with a per-run random suffix, and build distinct ids from one random
  stem with fixed, different endings (a random ending can equal a fixed one).
- The email outbox and the webhook queue are each one queue for the whole
  database. A test that runs `deliverOutboxBatch`, `drainOutbox`, the
  scheduler or `deliverWebhookBatch` and checks what a batch claimed first
  calls `clearOutboxQueue()` or `clearWebhookQueue()`
  (`tests/helpers/queues.ts`), so rows another file left behind cannot fill or
  reorder its batch.
- Tests of rules built on the rate limiter use its in-process store (clear
  `REDIS_URL`, as `proxy-page-limit` does): Redis keys outlive the run, and
  thousands of round trips are slow on a busy machine.
- Build events around now on calendar days (see `daily-check-in-mobile`), or
  read the expected day from `currentCheckInDay`, never "now ± hours" with a
  fixed day number: the operating day starts at 04:00 in the event's time zone.
- A test that guards against runaway work (regex backtracking, unbounded
  expansion, a slow encoder) measures CPU time with `cpuMs`
  (`tests/helpers/cpuTime.ts`), not the wall clock, which also counts the time a
  busy machine kept the process waiting. A test doing a fixed amount of heavy
  work (full certificate renders) sets its own timeout instead of relying on
  the default 5 s.

| Suite (`tests/integration/`) | Covers |
| --- | --- |
| `api-v1.db.test.ts` | Machine API: persisted credential hashes, cross-tenant event access, participant privacy, bounded collections |
| `auth-hardening.db.test.ts` | Single use of a TOTP across replicas, concurrent MFA enrollment, stale pending setup after revocation, and password recovery racing a password change |
| `mfa-attempt-lockout.db.test.ts` | Second-factor attempt lockout with the request limiter off: five wrong codes then a refused correct code and recovery code, the doubling wait and its 15-minute ceiling, reset on success, no change without the password, five of twelve parallel guesses looked at, one count across sign-in, super-admin step-up and disabling MFA, the mobile `RATE_LIMITED` answer with `Retry-After`, the 24-hour memory, a server fault not counted, and audit metadata without the code |
| `broadcast-drafts.db.test.ts` | Emails-tab drafts: save/load/update, one private draft per organiser, cross-tenant `NOT_FOUND`, member denial, body sanitising and length limits, cascade on event and user deletion, and clearing by a real send (not a test send or a failed send) |
| `saved-views.db.test.ts` | Saved views: each list's own permission (People/Teams `MANAGE_REGISTRATIONS`, Judging owner/admin; a `JUDGE`, a plain member and another organisation refused), params sanitised on write and read, private versus shared listing, only creators rename or share, owners/admins delete shared views (a non-admin can't), event/surface scoping, audits without names, name and object-params CHECKs, cascades from user and event; and the preset filters: People `notCheckedIn`, Teams `looking`, Submissions *Not submitted* entrants (teams and solos, search, no emails, organisation-scoped) and Results `scored` with unchanged ranks |
| `attendance-check.db.test.ts` | Attendance confirmation ([Features](FEATURES.md)): nothing is ever sent automatically (two scheduler ticks create no check and queue no email; a preview is read-only); only CONFIRMED registrations of the event are asked (waitlisted, pending, rejected, other events and series occurrences never), each team member individually; two organisers sending at once ask everyone exactly once; a repeat send asks only newly confirmed guests and says so when there is no one; refused after the start, for a cancelled event and signed out; owner (through the Server Action) and admin allowed, a member, another organisation's owner, every single collaborator grant, `JUDGE` and all grants refused; the release switch audited only on change; reminders only for no-reply, still-confirmed guests at most once per 12 hours, rotating the link so the old one 404s; the reply view holds only the guest's own details, answers can change until the start, notes are trimmed and capped; token isolation across events; closed states after the start, when unconfirmed and when cancelled; a No with release cancels through the self-cancel core, promotes the waitlist, hands team leadership over and makes the link a 404, a checked-in guest keeps their place, a Yes never releases; outbox delivery sends once and drops rotated, answered and cancelled-event questions and expires them at the start; cascades and the CHECK constraints; sharing one guest's link by hand asks a guest not yet asked without queuing an email (a later send skips them), replaces an emailed link (which 404s and is not delivered), audits without the token while the Server Action returns an absolute link, refuses anyone who may not email guests and every collaborator grant, and refuses other events' guests, unconfirmed guests, crew and closed events |
| `attendance-check-card.db.test.ts` | The Emails-tab card data: not sent yet, the last send with its sender, replies and newly confirmed guests, remindable after 12 hours, closed after the start and for cancelled events |
| `check-in.db.test.ts` | One history entry for concurrent scans and undo; eligibility enforced in the conditional write |
| `check-in-lists.db.test.ts` | Custom check-in lists: create/rename/reorder/archive for OWNER, ADMIN and an `EDIT_DETAILS` co-organiser, refused for a `CHECK_IN`-only co-organiser and a `MEMBER`, cross-organisation "Event not found."; case-insensitive unique names among open lists; eligibility (confirmed, waitlisted with and without Override, pending, declined), ticket URL input and wrong-event tickets, `requiresEntryCheckIn`, one record and one history row for two parallel check-ins, "already" with list and time, undo with history, archived lists read-only, entry check-in untouched, the attendee CSV columns, list records kept through RSVP remove-and-undo, cascades, and the database constraints |
| `collaborator-permissions.db.test.ts` | Co-organisers with each single grant and with every grant are refused delete, clone, address changes, publishing, short links, series deletion, and every collaborator-management action; `MANAGE_INVITATIONS` and `MANAGE_REGISTRATIONS` reach exactly the invite and RSVP actions, on the event or (for a series grant) the series only |
| `filtered-exports.db.test.ts` | Filtered CSV exports on more rows than one server batch (531 registrations, 211 teams, 205 projects): People, Teams, Submissions and Results files hold exactly the rows their filters match with the unfiltered People file unchanged, formula-like cells neutralised, the search kept inside the event, audits with filter names only, each export's own access (a `MANAGE_REGISTRATIONS` co-organiser for People and Teams, owners/admins only for judging) and an empty 404 for members, other organisations and malformed or other-view parameters; Feedback responses paged 25 at a time once each with stable numbers, owner/admin only |
| `feedback.db.test.ts` | Anonymous and certificate-linked feedback, waitlisted exclusion, and immutable answers after a field is removed |
| `invite-acceptance.db.test.ts` | Concurrent organisation invite and collaborator invite acceptance |
| `mfa-recovery.db.test.ts` | Concurrent recovery-code consumption |
| `mfa-key-derivation.db.test.ts` | Stored MFA values across the key-derivation change, using a seed ciphertext and a recovery-code hash produced by the previous code: sign-in, super-admin step-up and disabling MFA still work and the stored seed is not rewritten; a new enrolment writes `v2.` seeds and `v2:` recovery hashes that work and survive an `AUTH_SECRET` change; a new seed ciphertext or recovery hash copied to another account, and a pending setup placed in the seed column, are refused |
| `recovery-code-audit.db.test.ts` | Recovery codes: a sign-in with one writes exactly one `MFA_RECOVERY_CODE_USED` audit row (also for two parallel uses of the same code), a wrong code and an authenticator code write none; replacing the set needs a recent sign-in and a current authenticator code (a recovery code, a wrong code and a replayed code are refused), voids the old codes, keeps the session version, and audits without codes or hashes; disabling MFA with a recovery code is audited as a use |
| `mobile-api.db.test.ts` | Mobile sign-in, refresh and reuse, sign-out everywhere, cross-tenant `NOT_FOUND`, a `CHECK_IN`-only collaborator, own-RSVP cancellation, ticket-token ownership |
| `ops-alerts.db.test.ts` | Alert webhook settings (encrypted URL, audit without values, test message), `POST /api/client-errors` (same-origin, size cap, redaction, 10/min per IP), panel SMTP replacing the environment and **Send test email**, and outbox failure alerts with requeue |
| `instance-branding.db.test.ts` | Instance branding with the real super-admin gate: signed-out, non-super-admin and missing or stale step-up are refused without changes; saving a name and home path (cache refresh, audit with boolean metadata only), refusing unsafe home paths and names, uploading a logo (WebP derivative in storage, PNG copy) and removing it, refusing a non-image, and clearing back to the defaults |
| `hosting-credit.db.test.ts` | Hosting credit instance setting: the default with no row, saving a custom provider (cache refresh, audit with boolean metadata only), rejecting an unsafe link, hiding the credit, and reset to the default without touching other settings |
| `webhooks.db.test.ts` | Organisation webhooks with a local HTTP receiver and `WEBHOOKS_ALLOW_PRIVATE_TARGETS`: secret shown once and encrypted at rest, events queued after RSVP create, approval, check-in and undo, cancellation, publish and feedback (no tokens or emails), signed delivery with the documented headers, one claim per row across two concurrent workers, retry with backoff on 500, 3xx not followed, Send test and rotation, redelivery with the same event id, the user action unaffected while the receiver is down, auto-disable after 20 failures, endpoint cap, cross-organisation `NOT_FOUND`, member and co-organiser denial, SSRF blocks at save time and at delivery time (a host re-resolving to 127.0.0.1 with the flag off), host-only audit metadata, and the 30-day purge |
| `publish-event.db.test.ts` | `publishEvent` releases an existing unreleased page, creates a released page when none exists, and leaves a member's attempt untouched |
| `rsvp-lifecycle.db.test.ts` | No registration for an unreleased website, final-slot races, mandatory approval when full, and per-occurrence capacity |
| `rsvp-registration-integrity.db.test.ts` | One person, one registration (account vs guest email, teams, crew, manual add); the guest form answers new, repeated and account addresses identically and emails them; declined registrations stay; newcomers queue behind the waitlist; no total in the answer |
| `rsvp-hidden-event.db.test.ts` | Registration answers an invite-only event or series date like an unknown one, except to members and co-organisers |
| `discover-popularity.db.test.ts` | Discover's popular sort ranks an event that hides its count as if it had none |
| `rsvp-reaccept.db.test.ts` | Re-accepting a declined registration: confirmed with room, waitlisted when full, the last-place race, the audit row and outbox email, a `MEMBER` denied, cross-organisation not-found, and an ended event |
| `rsvpCapacity.db.test.ts` | No overselling, waitlist promotion, and promotion that respects a concurrent status change |
| `schema-invariants.db.test.ts` | Database CHECK constraints for event times and capacity, collaborator targets, feedback identity, and outbox states |
| `teams.db.test.ts` | Team registration: unchanged `INDIVIDUAL` events, `TEAM_REQUIRED`, case-insensitive team names, concurrent team creation for the last unit, concurrent joins against `teamMaxSize`, atomic whole-team approval (refused below `teamMinSize`), no joins into rejected teams, seeker acceptance freeing a unit and promoting the oldest waitlisted unit, cross-event and cross-organisation team ids, a management token used against another team, leadership handover on leader cancel, disband promotion, organiser move/remove/delete with undo, the team CHECK constraints and one-pending-request index, and the member-status-equals-team-status invariant after every mutation |
| `crew.db.test.ts` | Event crew ([CREW.md](CREW.md)): a confirmed `isCrew` ticket and outbox email per member; crew outside capacity (capacity 1 with two crew still confirms one attendee, then waitlists) on individual and TEAM events; converting a solo or waitlisted registration keeps its token and frees its place, a team member is refused; duplicate emails refused for organisers and answered silently through the link; the link never converts a registration or reveals a team member; join link create/keep/rotate/disable, hidden link sign-ups, cancelled and ended events refused; another organisation's context lists, edits, hides, removes, reorders and links nothing; self-cancel, Guests · People edit and delete refused for crew; removal and RSVP deletion cascade; the `RSVP_crew_shape` CHECK; the public list without private fields |
| `daily-check-in.db.test.ts` | Per-day check-in ([DAILY_CHECK_IN.md](DAILY_CHECK_IN.md)): two devices scanning the same person on the same day give exactly one check-in; Day 1 and Day 2 both count; undoing Day 1 while Day 2 exists moves `RSVP.checkedInAt`; an undo racing a scan; events without the setting write exactly the rows they did before; turning the setting on copies existing check-ins to their day, turning it off is refused after a later-day check-in; and `updateEvent` refuses date or time-zone changes that would orphan a day check-in |
| `daily-check-in-desk.db.test.ts` | Per-day check-in at the desk and station: once per day, today by default and a picked day accepted, unknown days refused, lookup, Recent and undo per day without touching other days, and the PIN station working on today and never taking a day from the client; events without the setting keep whole-event check-in and add no day fields |
| `daily-check-in-mobile.db.test.ts` | Per-day offline roster and sync (two days for one person in one batch, per-day de-duplication, a missing day derived from the scan time) and the mobile API's per-day fields, with other events' roster and sync unchanged |
| `daily-check-in-surfaces.db.test.ts` | Per-day check-in everywhere else: the day on check-in webhooks only for per-day events, today and every day on the ticket, the report counting people once plus per-day counts, one CSV column per day and the guest day filter, the machine API and personal export, and day check-ins restored with an undone registration or team |
| `event-groups.db.test.ts` | Event groups ([EVENT_GROUPS.md](EVENT_GROUPS.md)): owner/admin only and organisation-scoped (another organisation's group, event or question is "not found"); which events can join, re-checked under the lock; a grouped event refuses public, manual and restored registrations, its own questions, and team/invite-only/approval settings; remove and delete refused once registered, and delete detaches events; the CHECK constraints; group questions with "show only if" and who answers |
| `group-passes.db.test.ts` | Event-group passes ([EVENT_GROUPS.md](EVENT_GROUPS.md#bookings-and-passes)): the public group page hides unpublished groups unless previewed and lists open events in order with places left; booking in one transaction (answers split by scope, required and "show only if" questions, minor details and consent, the main-entry rule in the group's time zone, one person per booking, other groups' and closed events refused with nothing written); concurrent bookings never oversell, waitlist only the full event and don't deadlock on opposite choices; a repeat email or a lost-pass request reveals nothing and rotates only a known booking's manage link; the pass page never shows the contact's email or manage link; the manage page adds events and cancels through the ordinary path so the waitlist moves up |
| `group-pass-guards.db.test.ts` | Pass registrations across existing features: `PASS_REQUIRED` naming the group page only once it's published; event slugs `g` and `i` never generated; editing a pass guest keeps `pass:<passId>`; Undo restores onto the same pass only (refused when the pass is gone, the event moved or left its group, or the pass registered again); feedback certificates by email with one, several or an own registration; attendance confirmation refused on grouped events |
| `group-pass-review-fixes.db.test.ts` | Event-group review fixes: bookings never deadlock against adding, removing events or deleting the group; "show only if" rules across scopes; the only main entry for a day can't be cancelled while an activity needs it; a repeat registration re-sends the manage link only when the limit allows, and says whether it did (`linkSent`); `PASS_REQUIRED` links the group page absolutely |
| `group-booking-children.db.test.ts` | Registering children ([EVENT_GROUPS.md](EVENT_GROUPS.md#registering-children)): a parent and two children get three passes and their own places in one email, children as minors with the parent as guardian; too many children, a child with the parent's name, the same child twice or no consent saves nothing; children off (even on a legacy "Me and others" group) registers one person at a time; a booking is never split; racing bookings never oversell; ages under the limit and the parent's phone once; legacy multi-adult bookings stay manageable and printable; cancelling one person or the whole booking moves each waitlist; manage and print links stay inside their booking |
| `parent-child-registration.db.test.ts` | Registering children on a single event ([FEATURES.md](FEATURES.md)): off by default; a guest parent and two children get their own registrations, the parent's email and answers, one email and no tickets on screen; a repeat address gets the same answer; never split across the last places, a full event waitlists everyone, races never oversell; limit, names, consent, NUL bytes and links refused; team events and series dates refused; the mobile path ignores children; approval events; a signed-in parent gets the children's tickets; organiser edits keep the child key; the database CHECKs |
| `pass-scan.db.test.ts` | Pass scanning ([EVENT_GROUPS.md](EVENT_GROUPS.md#scanning)): one pass checks in at three events with three records; `NOT_REGISTERED` for a pass without a registration here; passes of other groups and organisations answer like unknown tickets; ordinary tickets unchanged; the status gate still applies; the PIN station, check-in lists and the offline roster |
| `main-entry-note.db.test.ts` | The main-entry note ([EVENT_GROUPS.md](EVENT_GROUPS.md#main-entry-note)) at the desk, the PIN station (boolean only) and the mobile API: shown at an activity until today's main-entry check-in, per-day aware, absent without a main entry today, scoped to the group, organisation and pass |
| `booking-checkin-anywhere.db.test.ts` | **Check in all** at the PIN door station: **Also in this booking** only for a scanned pass, the booking only from a scanned code (an RSVP id is refused), waitlisted people skipped, today's day for per-day events, tenant isolation, and no emails, ticket tokens or scan codes of the others; the offline roster's opaque booking key |
| `booking-checkin.db.test.ts` | The organiser side of bookings: **Also in this booking** and **Check in all** with one record per person, never overriding the waitlist, per-day aware, refused for ordinary registrations, other events, people without `CHECK_IN` and other organisations; pass, contact, guardian and group-answer details in Guests · People, the **Any answer** filter, and the CSV pass, group-question and **Walk-in** columns |
| `walk-in-entry.db.test.ts` | Walk-in entry ([EVENT_GROUPS.md](EVENT_GROUPS.md#walk-in-entry)): adding and checking in a pass in one step; exactly 5 of 10 simultaneous scans for 5 places; two devices scanning one pass give one registration; **Full** writes nothing unless check-in staff override (audited); a waitlisted pass is confirmed while there is room; never at registration-only events or for other groups; undo frees a walk-in's place but keeps an online registration; per-day walk-ins; held places in **Registration and walk-in** |
| `fast-scan.db.test.ts` | Fast scan ([EVENT_GROUPS.md](EVENT_GROUPS.md#fast-scan-mode)) at the desk and the PIN station: tickets check in without a confirm step; walk-ins until full, never overriding; `NOT_REGISTERED` at registration-only events without the waitlist override; other organisations refused; the main-entry note; undoing the last walk-in frees the place |
| `offline-sync-cost.db.test.ts` | Offline check-in sync charges the per-operator `checkinSync` limit per written item (never `checkinUser`, which live scans use) (items over the allowance stay queued with a retry message) and settles per-day items already on record with one read, without a transaction each |
| `account-export-bookings.db.test.ts` | Personal data export of event-group bookings: a booking is in its contact's export (verified email) with its events; the account that booked it for someone else's email sees what was submitted, not later statuses or check-ins |
| `group-personal-data.db.test.ts` | Removing personal details ([EVENT_GROUPS.md](EVENT_GROUPS.md#removing-personal-details)): refused for members, signed-out callers, other organisations and before the group and its events end; removes guardian details, consent and answers while keeping attendance, audits counts only, is idempotent, and shows in the contact's personal data export |
| `privacy-settings.db.test.ts` | Privacy page settings: the built-in policy with nothing saved; super-admin step-up required; saving refreshes this process's copy and audits without the values; unsafe values refused; the children's text stored as plain paragraphs; reset leaves other settings alone |
| `judging.db.test.ts` | Hackathon judging ([HACKATHON.md](HACKATHON.md)): submissions refused outside the window, while disabled, for unpublished events, and for non-confirmed entrants; entrant, organiser, and judge ids re-scoped to another event or organisation; a solo submission link never edits another entrant, is mailed only to the registration, and is retired when regenerated; a `JUDGE`-only collaborator reaches no guests, teams, mobile organiser API, or other event; conflict of interest (team member, solo owner, org admin) hides and refuses the entry; scores refused unless judging is open and the project is submitted; concurrent submission, score, and review writes stay unique (one receipt email); the result-score formula, tie ranks, and CSV rows; awards only for submitted projects; the results page and gallery hidden until published and for unreleased, unpublished, and invite-only events |
| `judging-results-equivalence.db.test.ts` | The large-event scoring rewrite ([PERFORMANCE.md](PERFORMANCE.md)) against the previous in-memory implementation kept as a reference: ranks, ties, raw and adjusted scores, criterion averages and counted reviews under both methods, Progress outliers and stale reviews, and the judging CSV, with a revoked judge, a conflict of interest, drafts, partial and out-of-range scores |
| `judging-core.db.test.ts` | End-to-end smoke run of the judging cores: CHECK constraints, cascades, and results publication with its emails |
| `hackathon-entrant-lock.db.test.ts` | Submissions lock when judging opens ([HACKATHON.md](HACKATHON.md)): opening judging closes a still-open window (audited) and settings can't reopen it; a judged project can't be rewritten or withdrawn even with the window forced open; a team in the competition takes no new members (leader add, join link, existing registration) and can't be renamed by its leader, while an organiser rename works; a published winner can't be renamed, withdrawn, disbanded or left by its last member, and the public results stay; a member who isn't the last can still leave; a solo entrant's cancellation is refused after judging starts and allowed before |
| `judging-conflict-guest-email.db.test.ts` | Judge conflict of interest by email: an account-owned registration (control), a teammate added by the leader under the judge's email in another letter case (hidden, not assignable, not scorable, other judges unaffected), a guest email corrected to the judge's after the attendee key was set, the leader can't add the judge's email after the judge reviewed the team, a review whose email-only conflict appeared after it was submitted keeps counting and is flagged (`lateConflictReviewKeys`), and one whose registration already existed is dropped |
| `judging-audit.db.test.ts` | Audit rows for rubric create, update, reorder and delete (no criterion names), judge assignment and unassignment (none for a repeated assignment), and award winners set and removed with the `resultsPublished` flag |
| `team-changes-after-event.db.test.ts` | Team invitations and requests: a pending invitation can't be accepted after the event has ended (it can still be declined), none can be sent once the event is cancelled, and accepting works while the event is open |
| `series-schedule.db.test.ts` | Recurring-series running order: times typed by the organiser are read in the series' time zone, invalid and backwards times are refused, the next occurrence shows the same local times, a live delay applies only to the occurrence in progress, and negative delays are refused |
| `short-links.db.test.ts` | Owner/admin-only creation, cross-tenant rejection, idempotent and concurrent creation, regeneration, the unique index, and resolution for every non-published status |

### Coverage

```bash
npm run test:coverage
```

`vitest.coverage.config.mts` runs only service-independent unit tests while
measuring all `lib/**/*.ts` and `app/actions/**/*.ts` rather than a hand-selected
source subset. PostgreSQL tests must be run separately through
`npm run test:integration` with a disposable `TEST_DATABASE_URL`. The configured
minimum is a regression floor, not a statement that coverage is sufficient.

### Browser tests

Install Chromium once:

```bash
npx playwright install chromium
```

Then run either development or production mode:

```bash
npm run test:e2e
npm run build
npm run test:e2e:production
```

`npm run test:e2e` starts (or reuses) `npm run dev` on `127.0.0.1:3000`
(`PLAYWRIGHT_PORT` changes the port). Production mode prepares and starts
`.next/standalone/server.js`, including public and static assets.

Every spec seeds and removes its own fixtures directly through Prisma, so all
of them need a migrated, reachable PostgreSQL in `DATABASE_URL`: the same
database the server under test uses. Locally that is your development
database, so expect test rows there while a run is in progress. Point both at a
disposable database in CI.

| Spec (`tests/e2e/`) | Covers |
| --- | --- |
| `instance-branding.spec.ts` | Home page path: `/` is the marketing page with none saved, redirects (307) to a saved same-site path, and ignores unsafe saved values (`//host`, `/\host`, absolute URLs, encoded slashes, `/`). It changes an instance-wide setting, so `playwright.config.ts` runs it alone in the `instance-settings` project after every other spec, and it restores the saved value |
| `public-smoke.spec.ts` | Liveness, Auth.js polling limits, mobile navigation, login and crawler controls, confirmed tickets, waitlisted ticket rejection, feedback, and JPEG certificates |
| `auth.spec.ts` | Bad credentials and return paths, unverified accounts, CSRF on the credential callback, MFA sign-in, single-use reset links, and email verification |
| `daily-check-in.spec.ts` | Separate check-in for each day: a pass holder of an event group is checked in at the desk on Day 1 with the day picker, gets "Already checked in" for a second Day 1 scan, is checked in again on Day 2, and undoing Day 2 leaves Day 1 and the first entry time intact |
| `event-visibility.spec.ts` | An unreleased website is absent from every anonymous surface (real 404s); release makes the page and programme reachable |
| `collaborator-permissions.spec.ts` | A `CHECK_IN`-only co-organiser and one with every grant open the event dashboard: neither sees Delete event, clone, embed, the event address, publishing or short-link creation; the full-grant co-organiser sees the guest list, invites, page content editor, schedule and check-in desk |
| `check-in-lists.spec.ts` | An admin creates a "Swag" list from Manage lists, checks a confirmed guest in by search (count goes to 1), gets "Already checked in to Swag at …" for the typed ticket, undoes it, filters the list's guest view, and then checks the same guest in at Entry independently; a `CHECK_IN`-only co-organiser scans a ticket into the list but sees no Manage lists |
| `dashboard-not-found.spec.ts` | Dashboard refusals are real statuses, never a streamed 200: signed-out requests 307 to sign-in; an owner gets 200 on their own pages and 404 for another organisation's or an unknown event, series or webhook endpoint (without the protected title in the body) and 307 for another organisation; a member gets 307 from owner/admin settings and 404 from check-in and schedule; a JUDGE-only collaborator gets 200 on their event and 404 on its check-in desk, schedule and every other event |
| `short-links.spec.ts` | Short-link 307 redirect, not-found for unknown and unpublished codes, and owner/member permissions in the dashboard |
| `api-v1.spec.ts` | Machine API credentials, tenant scoping, participant privacy, attendance scope, rotation, and revocation |
| `guest-reaccept.spec.ts` | Declining a pending guest by mistake and re-accepting from the Guests list: confirmed while there is room, waitlisted once the event is full, with toasts, row states and the Declined count |
| `broadcast-drafts.spec.ts` | A custom email autosaves, guards leaving while unsaved, survives a reload, asks before a template replaces it, and is cleared by a real send after the undo window; **Discard draft…** removes it |
| `webhooks.spec.ts` | An admin adds a webhook endpoint (local receiver; needs `WEBHOOKS_ALLOW_PRIVATE_TARGETS=1`), sees the secret once, sends a test and sees the 200 in the delivery log with a valid signature; a member is redirected away from the settings and Webhooks pages |
| `redesign-journeys.spec.ts` | A serial organiser and attendee story: create an organisation, the three-step Create Event dialog, all eight dashboard tabs, publishing from the Overview checklist and the released public page, registration and waitlist, the guest list, check-in, the account area, dark mode, the sidebar and phone drawer, and responsive widths. Each test allows 120 seconds for first-visit compilation on a cold dev server |
| `teams.spec.ts` | A serial team registration story ([Teams](TEAMS.md)): the organiser turns on team registration in Publishing, a leader creates a team through the public form (the management token is read from the queued `team-created` email), the team page shows the join link, a teammate joins through it, the join link 404s for hidden, draft, invite-only and unreleased events, a solo registrant pastes the join link on their ticket page (a management link is refused) and keeps their ticket in the team, and an organiser approves a team on an approval-required event so both members' tickets show it. `/team/:token` and the join page must send `Referrer-Policy: no-referrer`, a `noindex` robots tag, and a non-shareable `Cache-Control` (`no-store` under `test:e2e:production`; `next dev` always sends its own `no-cache`) |
| `crew.spec.ts` | A serial event-crew story ([Event crew](CREW.md)) on a capacity-1 event: `/crew/:token` sends `Referrer-Policy: no-referrer`, a `noindex` robots tag and a non-shareable `Cache-Control` (as for `teams.spec.ts`), and unknown or malformed tokens 404; a sign-up through the link creates a hidden (`showOnPage` off, `joinedViaLink`) member with a `CONFIRMED` `isCrew` ticket; the crew ticket counts as going but leaves the one place free (the first attendee takes it, the next is waitlisted); the public Crew section stays absent until the section is saved on and the member shown, then shows name and role but never the email or food preference; and the organiser's Guests → Crew lists the member with their food preference and shows the sign-up link |
| `crew-smoke.spec.ts` | A serial organiser smoke for [Event crew](CREW.md) on a published capacity-2 event, driving the real dashboard as the owner: Guests → Crew adds a member (row with food and "Not checked in", a `CONFIRMED` `isCrew` ticket and a queued `rsvp-confirmation`), groups food case-insensitively ("Vegetarian 2", "Not given 1"), refuses a duplicate email ("This email is already on the crew.") and a bare LinkedIn address, edits a member (ticket name and email follow), reorders, hides and shows; adding a registered attendee converts their ticket (same `checkInToken`) and Overview's Going shows "1 / 2" with "+ 4 crew · 5 going"; Guests · People shows a Crew chip and no edit or remove for crew; the sign-up link is created, replaced (old URL 404s) and turned off; the Crew section (last, off by default) is switched on and saved and the public page lists only shown members in order; the crew ticket shows a Crew chip and no cancel; the check-in desk shows the Crew chip and "Crew food preference"; removing a member deletes the crew row and ticket. Crew actions are paced to stay under the `rsvp` limit |
| `saved-views.spec.ts` | Saved views on seeded data: People opens filtered from `?status=waitlist` (unknown keys ignored), the Views menu applies *Not checked in* and writes it to the address, Copy link holds tab, sub-tab and filters, and a sub-tab switch clears them; a Teams view is saved and shared, re-applied from a fresh visit, renamed and deleted from Manage views; Submissions *Not submitted* lists the team without a submitted project, Results opens on *Unscored*, and Progress shows only *Below target* |
| `filtered-exports.spec.ts` | The dashboard renders a streamed panel once (a MutationObserver from the first byte never sees two `#guest-search`, and no hidden `div#S:*` copy remains); People, Teams, Judging → Submissions and Results **Export CSV** links follow the chip and search showing and download exactly those rows; Feedback responses page 25 at a time |
| `attendance-confirmation.spec.ts` | A serial attendance confirmation story: the organiser previews **Ask guests to confirm attendance** on the Emails tab (cancelling sends nothing), confirms, and sees the status; only the two confirmed guests are asked; a guest opens their link (token read from the queued `attendance-check` email) with `?answer=no` preselected, sees their own name and email and nobody else, and answers No with a note (the place is kept with release off); the other answers Yes; `/attend/:token` sends `no-referrer`, `noindex` and a non-shareable `Cache-Control`; unknown, malformed and altered tokens are real 404s and `robots.txt` disallows `/attend/`; the organiser sees the counts on the card, filters Guests · People by *Not coming* (with counts), sees the badge and note, and downloads a CSV with only that guest and the two attendance columns; a separate test shares one guest's link by hand from Guests · People (no email is queued, the guest shows *No reply*), shares again so the first link 404s, and the guest answers Yes through the second |
| `pagination.spec.ts` | Large-event paging on seeded data (60 teams, 61 registrations, 60 ranked projects, 55 invites): Guests · People shows 50 with whole-event chip counts, Load more reaches the oldest guest, and the server search finds that guest by name and email from a fresh page; Guests · Teams loads 50 then the rest; Judging → Results shows numbered pages of 50 with ranks computed over the whole ranking (a tie keeps rank 49 across the page break); Guests · Invites shows numbered pages of 50 and searches by email |
| `judging.spec.ts` | A hackathon story ([Hackathon judging](HACKATHON.md)): the organiser turns submissions on in Settings and is pointed to the new Judging tab; teams submit from their team page and a solo registrant through the emailed submission link; a `JUDGE`-only collaborator scores with the keyboard; the organiser closes judging, ranks, awards and publishes once; on a phone the active tab and sub-tab scroll into view |
| `judging-ops.spec.ts` | Judging → Progress: the organiser previews and applies an automatic judge assignment, sees outlier scores and stale reviews flagged, and a `JUDGE`-only collaborator never sees Progress |
| `gallery.spec.ts` | The public project gallery: search, the award-winners filter and sort with shareable URLs, invalid parameters falling back to the defaults, the GET form without JavaScript, the results-page search, and a real 404 for a hidden event's gallery whatever the parameters |
| `series-occurrence.spec.ts` | Registering on a series occurrence updates its going count without a reload |
| `event-groups.spec.ts` | An owner creates an event group, sees why a team event can't join, adds events as main entry and activity, changes a role, sees the grouped event's notice, gets a refusal for a direct sign-up to a grouped event, removes an event and deletes the group |
| `group-passes.spec.ts` | A serial event-group story: a visitor registers on the group page and gets one pass with a QR code; a second visitor is waitlisted for the full activity only; cancelling from the manage link promotes the waitlist |
| `group-booking-children.spec.ts` | The group page is form first at 390 and 1280 px (no separate events list, events with type, time, place and places inside the form, folded description, no "Me and others"); a parent registers themself and two children (ages, phone, consent once) with different activities, three passes and the print page |
| `parent-child-registration.spec.ts` | A guest parent registers two children on a single event at phone and desktop widths ("Check your email", no tickets on screen); an event with the setting off offers no children option |
| `walk-in-entry.spec.ts` | A host with only the PIN link fills an open (walk-in) event at the door |
| `fast-scan.spec.ts` | Fast scan fills an open event without confirm taps; the switch is remembered on the device and off by default elsewhere |
| `privacy-settings.spec.ts` | The privacy page shows the built-in policy; an owner removes personal details from an ended group, keeping attendance |
| `event-group-journey.spec.ts` | The whole event-group journey: a grouped event's page links to its group (and a walk-in-only event says no registration is needed); a contact registers themselves and two others for both days; all three check in at the Day 1 door station; one walks in to an open activity; Day 2 stays untouched |
| `help.spec.ts` | The help centre: the home lists sections and opens an article, search jumps to the matching section, the developer and instance sections are hidden from signed-out readers (a 404, and absent from the private search index), and unknown or traversal guide paths are a real 404 |

### Large-event measurement

`tests/perf/` holds the load seed, the query measurement, the full-scale equivalence check and the CSV route timing ([PERFORMANCE.md](PERFORMANCE.md)). They run only against a disposable database named in `PERF_DATABASE_URL` and are not part of the unit or integration suites.

## Static and dependency checks

```bash
npm run lint
npx tsc --noEmit
npm audit --audit-level=low
git diff --check
```

`npm audit` checks known advisories in the installed dependency graph. It does not detect application authorization bugs, unknown vulnerabilities, or infrastructure mistakes.

## Database and environment checks

```bash
npm run db:status
npm run db:verify
npm run production:check
```

- `db:status` confirms migration state.
- `db:verify` checks the core contract of required columns, constraints, and audit triggers against the running database. It does not check every recent migration's columns, so also run `db:status`.
- `production:check` validates required production settings and transport requirements.

## Build and container verification

```bash
npm run build
docker build \
  --secret id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY --build-arg NEXT_PUBLIC_BASE_URL="$NEXT_PUBLIC_BASE_URL" \
  -t yuyu:local .
```

Two GitHub workflows run on pull requests and pushes to `main`. The quality gate (`.github/workflows/quality.yml`) runs dependency, migration, schema, lint, type, unit, coverage, integration, production-check, build, standalone-container smoke, and production-mode browser checks using PostgreSQL and Redis services; its browser step sets `WEBHOOKS_ALLOW_PRIVATE_TARGETS=1` so `webhooks.spec.ts` can post to its local receiver. `.github/workflows/ci.yml` runs `prisma validate`, lint, type, unit, build, and `npm audit --omit=dev --audit-level=high`, plus a `migration-integrity` job (`db:deploy` and `db:verify`). CI uses Node 22, the same major as the Docker image (`node:22-alpine`, pinned by digest).

Both audit steps use `--omit=dev`, so they cover production dependencies. The Prisma CLI is a production dependency for that reason: the `migrator` image runs it against the production database, and that image installs production dependencies only (`npm ci --omit=dev --omit=optional`; npm checks peer dependencies, so without `--omit=optional` it would also install packages that are only optional peers of production packages, such as TypeScript for Prisma). The quality gate also builds the `migrator` target, fails if it finds lint or test tooling in it, and runs `prisma migrate status` from it. A package that a production image needs must therefore be listed under `dependencies`, never `devDependencies`; `tests/unit/migrator-audit-coverage.test.ts` checks this for the migration image.

## Release test priorities

For every release, prioritize tests around:

1. Authentication, MFA, password reset, and session revocation.
2. Cross-organisation authorization and role transitions.
3. Event privacy, invitations, registration counts, discovery visibility (`listedPublicly`), publishing (status and page release together), and short-link resolution.
4. Capacity races, duplicate RSVP prevention, approval, waitlist, and cancellation.
5. Ticket eligibility, online/offline check-in, undo, and the live ticket tear (with and without Redis, and behind the production reverse proxy).
6. Anonymous feedback and certificate-enabled feedback.
7. Upload rejection, object storage, outbox delivery, and retention.
8. Instance settings (panel SMTP, Google SSO, alert webhook) on every replica, and `node scripts/check-instance-secrets.mjs` against the production key.
