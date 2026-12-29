<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Yuyu agent guide

## Project at a glance

Yuyu is a self-hosted, multi-tenant platform for organizing and running free events. Yuyu does not support paid events, ticket sales, payments, refunds, or event revenue. Event registration and attendance are always free for attendees. It uses Next.js 16 App
Router, React 19, TypeScript, PostgreSQL with Prisma 6, Auth.js v5, Tailwind
CSS 4 with Radix primitives, Redis, S3-compatible private storage, Nodemailer,
Vitest, and Playwright. Deployment supports Docker standalone output and the Helm chart in
`charts/yuyu/`.

The product currently includes organisations and member roles, event
collaborators with per-event grants, public/private events and RRULE-based
series, event groups (one-off events grouped as main entry or activities
under shared settings and questions, with one pass per person, walk-ins and fast scan), event websites (programme, speakers, sponsors), custom RSVP forms and
waitlists, team registration (team units for capacity, whole-team approval),
hackathon submissions with judges, rubric scoring, awards and published
results, event crew, organiser-sent attendance confirmation, event short
links, QR tickets with live check-in updates, offline check-in and custom
check-in lists, badge printing, feedback and layered certificates,
organisation webhooks, saved views and filtered exports, designed broadcast and
transactional email, a personal account area (registrations, organisations,
data export), the in-app help centre (`/help`), and a separate super-admin
operations, insights, and instance-settings area with an operational alerts webhook, a tenant-bound
machine API, and a user-authenticated mobile API (`/api/mobile/v1`) for the
Yuyu apps. Treat this as a production-oriented application:
tenant isolation, privacy, and secure operations are core behaviour rather
than optional polish.

Read the relevant page in `docs/` before changing an unfamiliar product area:

- `docs/ARCHITECTURE.md` for ownership, data flow, and deployment shape.
- `docs/ROUTES.md` for public, dashboard, admin, and operational routes.
- `docs/SECURITY.md` for non-negotiable security boundaries.
- `docs/CONFIGURATION.md` and `docs/production-operations.md` for environment
  and deployment changes.
- `docs/TESTING.md` for the appropriate verification level.
- `docs/TEAMS.md` and `docs/HACKATHON.md` for team registration, judging and
  results; `docs/EVENT_GROUPS.md` for event groups; `docs/PRODUCTION_RELEASE.md` for the release and upgrade runbook.
- `docs/agents/` for references written for agents, such as
  `docs/agents/email-templates.md` when drafting organisation email templates.

`prisma/schema.prisma` is authoritative for data model details. Do not infer a
field, constraint, or cascade from a component alone.

## Repository map

| Path | Purpose |
| --- | --- |
| `app/` | App Router pages/layouts, Server Actions, and HTTP route handlers |
| `app/actions/` | Authenticated dashboard and account mutations |
| `components/` | UI grouped by product area; client components are explicit |
| `lib/` | Auth, permissions, validation, RSVP, storage, email, rate limits, and domain services |
| `lib/core/` | Mutation cores shared by Server Actions and `/api/mobile/v1`; change behaviour here, not in one surface |
| `lib/mobile/` | Mobile API tokens, sessions, permissions, schemas, and DTOs |
| `prisma/` | Prisma schema and ordered migrations |
| `tests/` | Unit, PostgreSQL integration, and Playwright suites |
| `scripts/` | Production checks, schema checks, storage migration, and standalone helpers |
| `charts/yuyu/` | Helm deployment chart and migration job |
| `docs/` | Product, security, development, and operational handbook; `docs/mobile-api.openapi.yaml` and `docs/mobile-api-fixtures/` are the mobile contract, checked by `tests/unit/mobile-api-contract.test.ts` |

## Working conventions

- Inspect nearby code and existing tests before introducing a pattern. Keep
  changes small, typed, and consistent with the established UI: Tailwind CSS, Radix
  primitives and lucide icons via `components/ui/*` (see `docs/DESIGN.md`).
- Use Server Components by default. Add `"use client"` only for browser state,
  effects, event handlers, or browser APIs.
- Read the relevant current Next.js 16 guide in `node_modules/next/dist/docs/`
  before changing Next.js APIs, routing, caching/rendering, proxy behaviour,
  Server Actions, metadata, or configuration. This version has breaking
  differences from older Next.js releases.
- Prefer server-side domain helpers in `lib/` over duplicating business rules
  in actions, route handlers, or components.
- Validate all boundary inputs with the existing Zod validators. Return UI-safe
  errors; do not leak internal details. Import `z` from `@/lib/zod`, never
  from `zod` (ESLint enforces it): its `string()` and `unknown()` refuse
  U+0000, which PostgreSQL cannot store (`lib/nulCharacter.ts`).
- Client animations must be restart-safe under React's development
  double-invoked effects (mount, cleanup, mount). With `useAnimate`, do not use
  a one-shot "started" ref guard; give each effect run its own local
  `current` flag, clear it in cleanup, and check it after every awaited step.
- In-process singletons that must be shared across Next.js bundles (Server
  Action vs route-handler copies of a module, such as an `EventEmitter`) live
  on `globalThis` under a `Symbol.for(...)` key, not in module scope.
- Verify CSS or Tailwind changes with a clean build; a stale
  `.next/cache`/Turbopack cache can keep serving old CSS.
- Use the project time-zone and recurrence helpers for dates and series. Avoid
  ad-hoc `Date` parsing or client-only permission decisions.
- Preserve accessibility: use labelled `components/ui` controls, keyboard-operable controls,
  and accessible feedback for async mutation state.

## Security and tenancy rules

- `Organisation` is the tenant boundary. Every dashboard read or mutation must
  resolve the organisation server-side and verify membership plus the required
  `OWNER`/`ADMIN`/`MEMBER` permission. UI visibility is never authorization.
- Super-admin access is distinct from organisation access. Keep its
  `SUPER_ADMIN_EMAIL` check, fresh TOTP step-up, generic not-found behaviour,
  and audit coverage intact. Every `app/super-admin/**/page.tsx` must call
  `await requireSuperAdminMfa()` itself, because layout checks do not re-run on
  client navigation; `tests/unit/super-admin-page-guards.test.ts` enforces it.
  Super-admin insights stay read-only, capped, and parameterised, and never
  load secrets, tokens, answers, or message bodies. Instance-managed SMTP/Google secrets are
  write-only browser inputs, encrypted at rest through the domain-separated
  `MFA_ENCRYPTION_KEY` material, and must never be placed in UI props, logs, or
  audit metadata.
- Server Actions need authentication, authorization, Zod validation, rate
  limiting where applicable, and audit behaviour before mutation. Public RSVP,
  feedback, and search endpoints use route handlers and need equivalent
  protections.
- Preserve event privacy, invite/allowlist checks, capacity transactions,
  duplicate-RSVP protection, ticket eligibility, and feedback anonymity. These
  rules are server-owned and must not be weakened for a UI shortcut.
- Realtime ticket check-in publishes only through `commitCheckInProjection`
  (`lib/checkInMutations.ts` → `lib/ticketCheckInEvents.ts`). Channels are
  keyed by RSVP id, never the ticket token; publishing is best effort and must
  never fail a check-in. `/api/ticket/:token/status` and `/events` return only
  check-in state, validate the token shape, and are rate limited per IP.
- Account self-service stays scoped to the signed-in user: the personal export
  (`/api/exports/account`) returns allow-listed own data only (no secrets or
  tokens), is rate limited, audited, and `no-store`; leaving an organisation
  removes only the caller's membership and blocks the sole owner under a row
  lock.
- Event publication is one switch: `Event.status = PUBLISHED` and
  `EventPage.isPublished` change together in one transaction (`createEvent`,
  `updateEvent`, and `publishEvent`, whose cores are in `lib/core/events.ts`;
  `publishEvent` creates a missing page row released). Never set one without the other;
  public pages, RSVP (`lib/rsvpCore.ts`), and short links require both.
- Event short codes resolve only for published events with a released
  website, and unknown, unreleased, and rate-limited codes share the
  unknown-organisation 404 so a code never reveals a hidden event's slug.
- Treat ticket, certificate, invite, password-reset, MFA, scheduler, and
  readiness values as secrets/bearer capabilities. Never log, expose, test
  with, or place them in audit metadata, URLs in diagnostics, or analytics.
- Do not read, print, commit, or copy `.env` values. Use `.env.example` for
  variable names and redacted examples. If a credential is exposed in a chat,
  editor, commit, or log, advise rotation rather than repeating it.
- Keep production storage private. Uploaded cover images must continue through
  validation, decode/resize, metadata stripping, WebP re-encoding, and the
  application-controlled delivery route.
- Do not loosen CSP nonces, security headers, trusted proxy-IP handling,
  Server Action origins, Redis fail-closed behaviour, or production TLS checks
  without a documented security and deployment change.

## Data, schema, and background work

- Use Prisma transactions for multi-record state changes, especially RSVP
  capacity/waitlist flows. Rely on database constraints as the final integrity
  layer, not a prior UI check.
- For schema changes, create and review a Prisma migration. Inspect generated
  SQL for indexes, nullability, backfills, constraints, and cascades. Do not
  use `db:push` for deployable changes.
- Every Prisma model has an entry in the personal data registry
  (`lib/personalData/registry.ts`, `docs/PERSONAL_DATA.md`): not personal
  with the reason, or personal with what the export, account deletion,
  anonymising and retention do. Add it in the same change as the model;
  `tests/unit/personal-data-registry.test.ts` fails otherwise. The personal
  export and the event-group personal-data removal load and remove through
  its handlers.
- Keep migration application separate from application startup: production uses
  `npm run db:deploy` as a release/migration job, including the Helm migration
  job where applicable.
- Email is queued in `OutboxMessage`; request paths must not wait for SMTP.
  Preserve safe concurrent claims, retry behaviour, retention cleanup, and the
  one-minute worker/`POST /api/internal/outbox` recovery path. Each pass drains
  batches within a time budget (`lib/outboxWorker.ts`), sending transactional
  kinds before the ones in `BULK_OUTBOX_KINDS` (`lib/outbox.ts`). Add a new
  email kind to `BULK_OUTBOX_KINDS` when an organiser sends it to a whole
  audience. The previous release's worker fails unknown kinds permanently
  while both releases run, so also list a new kind in
  `OUTBOX_KINDS_ADDED_AFTER_1_0` (or its successor,
  `OUTBOX_KINDS_ADDED_AFTER_1_1`); the new release then requeues those rows
  once. Every kind also needs a category in `lib/email/categories.ts`
  (`docs/EMAIL_PREFERENCES.md`): non-essential kinds are checked against the
  recipient's opt-outs at delivery and carry unsubscribe headers and a footer
  link; `email-categories` fails on an uncategorised kind. Suppressions
  (`docs/EMAIL_BOUNCES.md`: hard and soft bounces, complaints, manual) are
  checked in the same delivery call and keyed by the same email HMAC; record
  bounces only through `lib/core/emailSuppressions.ts`, never store a bounce
  message or server reply, and keep essential mail unsuppressed. The optional
  bounce mailbox matches a report only through a VERP address whose mac
  verifies (`lib/email/verp.ts`) and a 30-day `EmailSendRecord`; never trust
  an outbox id, address or header from an incoming report on its own.
- Hackathon emails (results published, submission receipts) are off by
  default per event, and attendance confirmation is sent (or one guest's
  link shared by hand) only by an owner/admin; never add an automatic send
  for either. Crew registrations
  (`RSVP.isCrew`) never count against capacity or receive attendance checks.
- Per-day check-in (`lib/checkInDays.ts`, `docs/DAILY_CHECK_IN.md`) is opt-in per
  event: pass a `day` to `commitCheckInProjection`/`commitUndoCheckInProjection`
  only for `Event.dailyCheckIn` events (resolve it with `resolveCheckInDay`),
  keep `RSVP.checkedInAt` as the earliest remaining day, and never accept a
  day from the public venue station.
- Session check-in (`lib/core/sessionCheckIn.ts`, `docs/SESSION_CHECK_IN.md`)
  is opt-in per event. Session lists are `CheckInList` rows with `sessionId`,
  written only by `syncSessionCheckInLists` under the `Event` row lock; a new
  path that creates, renames, publishes or hides a session calls
  `syncSessionCheckInListsAfterProgrammeChange`. Room mode picks the session
  on the server for every scan. The PIN station reaches lists only through
  `/api/check-in/station/lists`, scanned codes only, and only lists an
  `events.manage` admin allowed.
- Event groups (`lib/core/eventGroups.ts`, `docs/EVENT_GROUPS.md`) are
  owner/admin only and organisation-scoped. A grouped event registers only
  through its group: keep the `eventGroupId` checks in `reserveRsvp`,
  `updateEvent`, the question builder and Undo restore, each under the
  `Event` row lock. Lock the `EventGroup` row before member `Event` rows,
  and those in id order.
- Event-group passes (`lib/core/groupPasses.ts`): a pass registration is an
  ordinary `RSVP` with `passId` and `attendeeKey = "pass:<passId>"` (a CHECK
  enforces it); never rebuild it from the email. The scan code (QR), view
  token and manage token (stored only as a SHA-256 digest) are secrets: never
  log, audit, webhook or show them in errors. A booking locks every chosen
  `Event` row in one id-ordered statement before counting places.
- The sponsor portal (`lib/core/sponsorPortal.ts`, `lib/core/sponsorPortalPublic.ts`,
  `docs/SPONSOR_PORTAL.md`) needs `MANAGE_SPONSORS` on the organiser side; on
  the sponsor side the `/sponsor/:token` link (stored only as a SHA-256
  digest, expiring 90 days after the event) is the only credential and
  reaches only its contact's own sponsor. Profile changes never reach the
  public page without approval. Deliverable files are private, byte-checked
  and served only as sandboxed attachments to organisers; never route them
  through `/api/uploads`. Staff passes (`lib/core/sponsorStaff.ts`) are
  CONFIRMED registrations with `RSVP.sponsorId` and the key
  `sponsor:<sponsorId>:<email>`: keep them out of capacity and the guest
  flows with `takesCapacity`/`guestRegistration` (`lib/registrationKinds.ts`)
  wherever crew are left out, count the organiser's limit under the
  `EventSponsor` row lock, and never let the portal touch or reveal another
  registration. The sponsor report (`lib/core/sponsorReport.ts`) is counts
  only: `/out/sponsor/:id` redirects only where the live page shows the link
  (one plain 404 otherwise), clicks and booth scans follow the page visit
  rules through `lib/sponsorStats.ts`, and the sponsor sees the report only
  once an organiser sets `EventSponsor.reportShared`.
- The speaker portal (`lib/core/speakerPortal.ts`, `lib/core/speakerPortalPublic.ts`,
  `lib/core/speakerTickets.ts`, `docs/SPEAKER_PORTAL.md`) needs `MANAGE_SPEAKERS`
  on the organiser side. On the speaker side the `/speaker/:token` link
  (stored only as a SHA-256 digest, open until 30 days after the event) or,
  for a verified address equal to `EventSpeaker.email` while that link is on,
  Account → Speaking is the credential, re-checked on every action and
  reaching only that speaker's own row. Never select `EventSpeaker.email` or
  `portalTokenHash` into a public page, webhook, machine API or MCP DTO.
  Slides are private PDFs served only as sandboxed attachments; never route
  them through `/api/uploads`. Speaker tickets (`RSVP.speakerId`, key
  `speaker:<speakerId>`) are left out of capacity and the guest flows by
  `takesCapacity`/`isIssuedTicket`, like crew and staff passes, and are issued
  only through `issueSpeakerTicket` under the `EventSpeaker` row lock. A
  path that rewrites `EventSessionSpeaker` rows keeps `confirmedAt` for
  speakers who stay on the session.
- Raw SQL that writes or compares timestamps uses `lib/sqlTimestamp.ts` so
  the database TimeZone cannot shift it. Build `Intl.DateTimeFormat`/number
  formatters through `lib/format/intlCache.ts`, never per row: large-event
  dashboards render tens of thousands of dates.
- Sent emails need an absolute `NEXT_PUBLIC_BASE_URL` for links and images;
  dashboard previews render stored paths site-relative. When no public address
  is configured, leave images out rather than sending `localhost` links.
  Organiser values in email designs are escaped and image/link URLs limited to
  absolute http(s).
- Organisation email templates (`lib/emailTemplates/*`, `docs/EMAIL_TEMPLATES.md`)
  are owner/admin only. Sanitise and check with `checkEmailTemplate` on every
  save and again before sending (`organisationEmail` in
  `lib/emailTemplates/store.ts`), which must never throw and must fall back
  to the sender's built-in email. Private links are `secretUrl` values: only
  a whole `href` or visible text. A new organisation email needs a catalogue
  kind, a Standard preset that keeps the built-in wording, and its sender
  passing `organisationId` from the outbox.
- Instance settings override legacy environment fallbacks for SMTP, Google SSO,
  and backup posture; saved SMTP replaces the `SMTP_*` environment as a whole,
  and blank environment values count as unset. Backup settings are display-only; do not imply that the
  app creates, retains, or restores provider backups.
- Mobile API sessions are user identities, never machine clients: tokens are
  stored only as SHA-256 digests, refresh tokens rotate and reuse revokes the
  session, sessions are bound to `sessionVersion`, mutations go through
  `lib/core/*`, responses are strict DTOs, and ticket tokens go only to their
  owner. Check-in staff and rosters get check-in codes or hashes, never a
  ticket token.
- A ticket's QR holds the registration's check-in code (`RSVP.scanCode`,
  docs/SECURITY.md "Ticket check-in codes"), never `RSVP.checkInToken`, the
  guest's own ticket link. Anything shown or printed for scanning uses
  `badgeQrValue`; check-in lookups use `scannedTicketWhere`
  (`lib/core/passScan.ts`), which also accepts the ticket token of QR codes
  issued earlier. The ticket page and ticket actions look up `checkInToken`
  only; never add a lookup by `scanCode` outside check-in
  (`tests/unit/ticket-qr-value.test.ts`).
- Operational alerts leave the instance: keep them redacted through
  `lib/opsAlerts.ts`, keep the webhook URL write-only and encrypted, and keep
  the public `POST /api/client-errors` same-origin, size-capped, rate limited,
  and answering an empty `204`.
- Organisation webhooks (`lib/webhooks/*`, `docs/WEBHOOKS.md`) are owner/admin
  only. Emit only after a transaction commits, through `emitWebhookEvent`
  (background enqueue, never throws); keep payloads to the strict DTOs (no
  emails, answers, or tokens), signing secrets write-only and encrypted, and
  every target SSRF-checked at save and delivery time with the pinned lookup.
  `WEBHOOKS_ALLOW_PRIVATE_TARGETS` is for development and tests only.
- Integrations (`lib/integrations/*`, `lib/core/integrations.ts`,
  `docs/INTEGRATIONS.md`) are `integrations.manage` (owner/admin) only. Every
  column is ticked explicitly and never includes ticket or other bearer links;
  starting a sync or adding columns needs a recent sign-in and the
  outside-retention acknowledgement. Provider credentials are write-only,
  encrypted with the organisation as associated data, and reach an adapter
  only per call. Adapters plug in through `IntegrationAdapter`, save
  connections only through `saveIntegrationConnection`, throw
  `IntegrationProviderError` with safe text, and write values literally.
  Registration changes reach syncs through `emitWebhookEvent` and
  `markIntegrationRowsDirtyLater`; mark new edit paths too.
- What a member sets up stops with their power to set it up
  (`lib/core/memberAccessCleanup.ts`, `docs/PERMISSIONS.md` "When a member
  loses access"). Every path that removes a membership or lowers a role
  calls `endMembershipAccess` or `cleanUpLostPermissions` in the same
  transaction: integration connections the member made are disconnected,
  webhook endpoints they created are paused, their unused invites are
  deleted, and co-organiser grants they gave are listed for review, never
  deleted. A new object that keeps sending data out, or keeps giving access,
  on one member's say-so records that member and gets a rule there, keyed to
  the permission it needs; its create path re-reads the permission with
  `memberStillHolds` inside its transaction. Never revoke at a provider from
  that module: a per-account revoke reaches other organisations.
- Machine API clients are tenant-bound bearer identities, not Auth.js users.
  Require explicit scopes, resolve the tenant solely from the credential, use
  explicit DTOs/selects, and never log or persist a raw credential. Core
  mutations take a `CoreActor` (`lib/core/actor.ts`): keep `...ForUser`
  wrappers unchanged, authorise an API client by its organisation plus one
  write scope (never a membership), audit it as `actorApiClientId`, and never
  hand it a ticket or pass code. Write routes stay thin over those cores
  through `handleMachineApiWrite` (`lib/api/v1/writes.ts`): a required
  `Idempotency-Key` (digests only, 24 hours), strict bodies, and answers with
  ids and statuses, never names, emails or bearer links.
- The MCP server (`POST /api/mcp`, `lib/mcp/*`, `docs/MCP.md`) is a machine
  API surface: `mcp:use` plus each tool's own API scope, the organisation's
  owner switch (`OrganisationMcpSettings`, off by default, read on every
  request) and allowed tool groups. Tools wrap `lib/api/v1` reads with the
  same DTOs, never take an organisation argument, never return bearer links,
  and answer failures with a fixed message and an API code (never an
  exception's text). A new tool goes in `lib/mcp/tools.ts` with its group and
  scope, and in `docs/MCP.md` and the help article. Tools that change data
  (`lib/mcp/writeTools.ts`) call the `lib/api/v1/writes.ts` functions for the
  credential's API client only, sit in "changes data" groups apart from the
  read groups, take a required `idempotencyKey` (the API's store) and count
  against `apiWrite`. Email template drafts (`lib/core/emailTemplateDrafts.ts`)
  are never read by delivery: only a member's save in the editor puts one in
  use. MCP OAuth (`lib/core/mcpOAuth.ts`, `lib/mcp/oauth/*`) lets a member connect a hosted
  assistant: PKCE S256 only, exact redirect URIs, every code, token and
  client secret stored as a SHA-256 digest, consent for one organisation with
  a fresh second factor or sign-in, and on every request the grant's scopes
  intersected with the member's current permissions
  (`effectiveMcpScopes`). A scope is grantable through OAuth only once
  `lib/mcp/oauth/scopes.ts` names the permission it needs; new user-bound
  credentials are revoked in `revokeUserBoundCredentials`.
- Operational changes must preserve `/api/health` as dependency-free liveness
  and protect `/api/health/db` and `/api/internal/outbox` with their respective
  bearer secrets and generic unauthorized responses.

## Verification

Run the narrowest relevant checks while developing, then proportionate project
checks before handoff:

```bash
npm run lint
npx tsc --noEmit
npm run test:unit
npm run test:integration       # requires TEST_DATABASE_URL for a disposable PostgreSQL
npm run build
npm run test:e2e               # routing/auth/public-flow changes
npm run test:e2e:production    # security, headers, auth, tickets, public flows
```

For schema changes, also check the lock each statement takes (see the lock
checklist in `docs/production-operations.md`), keep migrations additive, and
record new enum values in the rollback notes of `docs/PRODUCTION_RELEASE.md`:
the previous release cannot read rows that use them.

For schema or production configuration work, also run `npm run db:status`,
`npm run db:verify`, and/or `npm run production:check` as applicable. Do not
run integration tests against any non-disposable database. Report checks that
were not run and why. Write test, release and upgrade reports to
`test-reports/` at the repository root. That folder is git-ignored and is
never committed.

Other sessions may edit this tree in parallel. Commit with explicit paths, and
do not sweep in or revert other sessions' uncommitted files. The user guide is
the in-app help centre at `/help`, written as MDX in `content/help/` (see
`content/help/README.md`); the old PDF user manual has been removed. Keep help
articles accurate when a feature they describe changes.

### Branching: one branch per feature, merged by pull request

Every new feature or fix gets its own branch from `main` and reaches `main`
only through a reviewed, tested pull request. Never commit a feature straight
onto `main`. `main` is the only integration branch and the one deployed to
production; `staging` exists but is not touched unless asked.
(`v1-design-overhaul` was retired after the V1 release.)

- Branch from the latest `main`: `git fetch origin && git switch -c
  feat/<short-name> origin/main` (use `fix/<short-name>` for a bug fix). One
  feature per branch.
- Commit the work there with the full checks passing: lint,
  `npx next typegen && npx tsc --noEmit`, unit, integration (disposable
  `TEST_DATABASE_URL`), build, the relevant e2e specs in production mode, and
  the stronger checks above where they apply.
- Push the branch and open a pull request into `main`
  (`gh pr create --base main`). Describe what changed and how it was tested,
  and link the developer wiki pull request, or say why no wiki change is
  needed (see "Developer wiki" below).
- Merge only when the PR's CI and Quality gate are green, with a merge commit
  so the feature stays visible in history (`gh pr merge --merge`, never
  squash or rebase). When several PRs are open, merge one at a time and update
  or re-test the others against the new `main`.
- Delete a merged feature branch only when asked.
- When other sessions are working in parallel, use a separate worktree per
  branch (`git worktree add ../yuyu-<short-name> -b feat/<short-name>
  origin/main`) so branches don't switch under someone else's uncommitted work.

## Developer wiki: update it with every change

The developer wiki is a separate, **public** repository,
`Kunj-Company/yuyu-dev-wiki` (VitePress; Cloudflare builds and deploys it from
its `main` to https://yuyu-wiki.hi-480.workers.dev/, a fixed address that every instance links to as
**Developer docs** through `DEVELOPER_DOCS_URL` in `lib/openSource.ts`),
normally checked out beside this one at `../yuyu-dev-wiki`. It
explains Yuyu to developers: architecture, one page per feature module with
key files and invariants, the machine and mobile APIs and webhooks, the design
system and a live component library, deployment and operations, and the
testing and security references. It is not the user guide (`content/help/`),
and it does not replace `docs/` here, which stays authoritative.

Every agent that changes this repository also updates the wiki, so that it
never falls behind the code. Treat the wiki update as part of the change, not
a follow-up.

- **What needs a wiki update:** anything a developer reading the wiki would
  now get wrong: behaviour, routes, permissions, the data model and
  migrations, configuration and environment variables, background jobs, Redis
  keys, rate-limit buckets, audit actions, the machine or mobile API, webhooks,
  UI components or design tokens, deployment, CI, testing, or security rules.
  Refactors, test-only changes and dependency bumps with no visible effect
  usually need none: check, then say "No wiki change needed" and why in the PR.
- **Find the pages:** search the wiki for the files, symbols, routes and
  settings you touched (`grep -rn "<name>" ../yuyu-dev-wiki/docs`). Also
  update, where they apply: the Yuyu release digest in `docs/changelog.md`
  (the "Unreleased" section, when the change adds a `CHANGELOG.md` entry
  here), `docs/features/feature-list.md`, the roadmap board
  (`docs/.vitepress/theme/roadmap.json`; remove a card once its feature
  ships), and the component library snapshot (`npm run library:sync`) when
  shared components, tokens or styles change.
- **How:**
  1. Work in a wiki worktree, never in the shared `../yuyu-dev-wiki` checkout:
     `git -C ../yuyu-dev-wiki fetch origin && git -C ../yuyu-dev-wiki worktree
     add ../yuyu-dev-wiki-<short-name> -b docs/<short-name> origin/main`, then
     `npm ci` there.
  2. Follow the wiki's own `AGENTS.md` and README ("Writing and updating
     pages"). Check every statement against the code on your Yuyu branch.
  3. Add a row to "Changes to this wiki" at the end of `docs/changelog.md`
     naming the Yuyu pull request, and record any non-obvious choice in
     `DECISIONS.md`. Do not move `SOURCE_COMMIT` for a single change; that is
     only for a full re-verification of the wiki.
  4. Run `npm run build` in the wiki worktree. It must pass (it fails on dead
     internal links).
  5. Commit with explicit paths, push, and open a pull request with
     `gh pr create --repo Kunj-Company/yuyu-dev-wiki --base main` that links
     the Yuyu pull request. Put the wiki pull request's link in the Yuyu pull
     request's description.
  6. Merge the wiki pull request (merge commit, never squash or rebase) only
     after the Yuyu pull request is merged into `main`. If the Yuyu change
     moved during review, bring the wiki pages in line with what was merged
     first.
- **The wiki is public, and production can lag behind `main`:** describe only
  merged behaviour. Describe security fixes by behaviour and the files that
  implement them, never as steps to exploit the old behaviour. Say nothing
  about open security work, unpublished advisories or unfixed audit findings,
  and never copy values from `.env`, real hostnames, or credentials.
- If you cannot update the wiki (no access, or its build is broken by
  something unrelated), say so in the Yuyu pull request and in your handoff.
  Never skip it silently.

## Deployment-sensitive changes

- Production requires TLS-backed PostgreSQL, `rediss://`, private S3 storage,
  authenticated SMTP, a stable runtime Server Action encryption key, and
  matching HTTPS `AUTH_URL`/`NEXT_PUBLIC_BASE_URL` values. Multiple replicas
  need a shared `REDIS_URL` for live ticket check-in; without Redis the
  in-process fallback only reaches tickets on the same instance.
- Changes to public build-visible variables (including
  `NEXT_PUBLIC_BASE_URL`) require a rebuild. Google SSO is runtime
  instance-managed; do not reintroduce a build-visible feature flag for it.
- A hostname change also needs OAuth callback/origin, DNS/TLS/CDN, scheduler,
  monitoring, and trusted-host review; retain an HTTPS redirect for shared
  event, invitation, ticket, and certificate links.
- Keep `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` stable across all replicas. It is
  a runtime secret only: never pass it to the image build, which gets the
  separate, stable build-only `NEXT_BUILD_ACTION_SALT` (BuildKit secret
  `next_build_action_salt`) to keep Server Action ids the same across releases
  and platforms; CI checks the image never holds the runtime key, and the
  server refuses to start when the two are equal. The runtime key wins only on
  the Node.js runtime for values encrypted at request time, so add no Edge
  routes, inline `"use server"` closures or `.bind()` on actions
  (`tests/unit/server-action-key-coverage.test.ts`). Rotate it only
  deliberately because outstanding Server Action forms will no longer be
  valid. Never rotate MFA encryption without a seed
  re-encryption plan.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
