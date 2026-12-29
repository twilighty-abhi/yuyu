# Local development

[Documentation index](README.md)

## Prerequisites

- Node.js 22.12 or newer (22.18 or newer to run `npm run brand:generate`, `npm run docs:agents` and `npm run email-template:check`, which execute TypeScript directly)
- npm
- Docker and Docker Compose for local PostgreSQL

Redis, SMTP, and S3 are optional during ordinary local development. They are required or explicitly validated for production.

## First-time setup

```bash
npm install
docker compose up -d
cp .env.example .env
# Set AUTH_SECRET in .env to the output of: openssl rand -base64 32
npm run db:migrate
npm run dev
```

Open `http://localhost:3000`. The development server listens on `127.0.0.1`
only, so other machines on the network cannot reach it; to test from a phone
on the LAN, start it with `npm run dev -- -H 0.0.0.0` and add the computer's
LAN address to `NEXT_DEV_ALLOWED_ORIGINS` (see `.env.example`). The Compose database defaults are already reflected in `.env.example`. `AUTH_SECRET` is blank in the template and sign-in does not work until you set it.

Generate development secrets when needed:

```bash
openssl rand -base64 32
```

Use independent values for `AUTH_SECRET`, `CRON_SECRET`, `HEALTHCHECK_SECRET`, `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, and `MFA_ENCRYPTION_KEY`. Do not commit `.env`.

## Database workflow

```bash
npm run db:migrate  # create/apply a development migration
npm run db:status   # show migration state
npm run db:verify   # verify the production schema contract
npm run db:studio   # open Prisma Studio
```

Prefer migrations over `db:push` for changes that will be deployed. Review generated SQL, indexes, nullability, data backfills, and cascade behavior before committing it.

A database kept in step with `db:push` instead of migrations lacks what only migration SQL creates (functions, triggers, CHECKs). `RSVP.scanCode` defaults to the function `ticket_scan_code()`, so `db:push` fails on such a database until that migration's SQL has been run on it once: `npx prisma db execute --file prisma/migrations/20270212070000_ticket_scan_code/migration.sql --schema prisma/schema.prisma`.

**Name new migrations after the newest existing one.** `prisma migrate deploy` applies migrations in directory-name order, and some existing migrations carry timestamps in the future. `npm run db:migrate` names a new migration with the current time, which can sort before them; a fresh database and an upgraded one would then apply migrations in different orders. Before committing, rename the new directory so its 14-digit timestamp is later than the newest one in `prisma/migrations/` (and, when several branches add migrations at once, later than theirs too), keeping the `<timestamp>_<snake_case_name>` form. Never rename a migration that is already on `main`. CI checks this on every pull request with `node scripts/check-migration-order.mjs origin/main`, which you can also run locally. A pull request into another long-lived branch is checked against that branch (`node scripts/check-migration-order.mjs origin/<base>`); migrations it brings in that are already on `main` are released history and are not counted as new.

## Everyday development

```bash
npm run dev
npm run lint
npx tsc --noEmit
npm run test:unit
```

After changing the email template catalogue (`lib/emailTemplates/catalog.ts`), the sanitiser's allowlist or a template limit, run `npm run docs:agents` to regenerate the tables in [the agent email template reference](agents/email-templates.md). `npm run email-template:check -- <kind> <file.html>` checks a template draft with the same code the app runs on save.

Next.js 16 behavior may differ from older versions. Before changing framework APIs or conventions, read the applicable guide under `node_modules/next/dist/docs/` as required by `AGENTS.md`.

## Local service behavior

- PostgreSQL stores all application data.
- Without Redis, local rate limiting uses a process-local in-memory fallback, and live ticket check-in notifications use an in-process emitter (shared through `globalThis`), so the ticket tear works on a single dev server.
- Without `NEXT_PUBLIC_BASE_URL`, broadcast previews still show the event cover, but sent emails leave out site-relative images and links.
- Each `app/super-admin/**/page.tsx` must call `await requireSuperAdminMfa()` itself; a unit test enforces it. Do not add a root `app/loading.tsx`: it makes public pages stream a 200 before `notFound()`/`redirect()` run (see [Architecture](ARCHITECTURE.md)).
- Without S3 configuration, local assets can remain as database blobs.
- Email requires an SMTP service or host, from `/super-admin/settings` or the `SMTP_*` environment fallback (saved panel SMTP replaces the environment as a whole; blank environment values count as unset). Use a local mail catcher if you need to inspect messages.
- Google login appears when Google SSO has both a client ID and secret, either from the super-admin instance settings or the legacy environment fallback. To use instance settings locally, first create the configured super-admin account and enroll TOTP from `/account/security`.
- SMTP, Google SSO, and displayed backup posture can be configured at `/super-admin/settings`; legacy environment values remain useful for bootstrapping and unattended deployments.

## Before opening a pull request

```bash
npm run lint
npx tsc --noEmit
npm run test:coverage
TEST_DATABASE_URL="postgresql://yuyu:yuyu_dev@localhost:5432/yuyu_test" npm run test:integration
npm run build
git diff --check
```

`TEST_DATABASE_URL` must name a separate, disposable database with migrations
applied, never `yuyu_dev`: the integration suites create and delete rows and
the config refuses to start without it. See [Testing](TESTING.md) for creating
`yuyu_test` and the list of suites.

Run `npm run test:e2e` (development server) or `npm run test:e2e:production`
(after building; on your own machine it needs the three test-mode variables
in [Testing → Browser tests](TESTING.md#browser-tests)) when changes affect routing, security headers,
authentication, tickets, or public workflows. Every browser spec seeds its own
fixtures through Prisma, so they need the migrated database in `DATABASE_URL`;
`tests/e2e/redesign-journeys.spec.ts` walks the full organiser and attendee
journey through the redesigned dashboard.
