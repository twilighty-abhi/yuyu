# Configuration

[Documentation index](README.md)

Copy `.env.example` to `.env` for local development. Production secrets must come from a secrets manager or the deployment platform, never from a committed file.

Blank values (for example `SMTP_HOST=""` left over from `.env.example`) are treated as unset by the production startup check and by `npm run production:check`, so placeholders for panel-managed settings do not stop the server from starting.

## Core and authentication

| Variable | Production | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Required | PostgreSQL URL. Production requires `sslmode=require&sslaccept=strict`; see [Database TLS](#database-tls) |
| `DATABASE_TLS_ALLOW_UNVERIFIED` | Avoid | `1` accepts `sslmode=require` without `sslaccept=strict`: encrypted, but the server certificate is not verified. Only for a provider whose certificate cannot be verified. The server and `npm run production:check` print a warning while it is set |
| `AUTH_SECRET` | Required | Auth.js signing/encryption secret, at least 32 characters |
| `AUTH_URL` | Required | Canonical Auth.js HTTPS origin. Auth.js is configured to trust the request's `Host` header (`trustHost` in `lib/auth.ts`), which is what makes LAN and tunnel development work without this variable. In production the startup check refuses to start without it, and Auth.js then builds its callback URLs from this origin instead of from a header the client sends. Never run a reachable server without it |
| `NEXT_PUBLIC_BASE_URL` | Required | Public link origin; must exactly match `AUTH_URL`. Sent emails also use it to make site-relative images and links (event cover, organisation logo, event page) absolute; without it those are left out of delivered broadcasts, while the dashboard preview still renders them |
| `AUTH_GOOGLE_ID` | Legacy fallback | Google OAuth client ID; configure new instances in Super admin → Settings |
| `AUTH_GOOGLE_SECRET` | Legacy fallback | Google OAuth client secret; configure new instances in Super admin → Settings |
| `SUPER_ADMIN_EMAIL` | Recommended | Sole email allowed into the instance administration area |
| `GOOGLE_MOBILE_CLIENT_IDS` | Required for mobile Google sign-in | Comma-separated Google OAuth client ids of the Yuyu mobile apps (Android and iOS). Mobile Google sign-in accepts ID tokens whose `aud` is the web Google client id or one of these, and a token issued for the web client id must name one of these as `azp`. While it is unset, mobile Google sign-in is off: `GET /api/mobile/v1/auth/config` reports it disabled and `POST /api/mobile/v1/auth/google` answers `403`; web Google sign-in is not affected. Also needs web Google sign-in to be configured. `npm run production:check` notes a missing list when a Google client is set in the environment and rejects entries that are not `….apps.googleusercontent.com` |
| `ANDROID_APP_SHA256_CERT_FINGERPRINTS` | Optional | Comma-separated SHA-256 signing-certificate fingerprints (`AA:BB:…`) published in `/.well-known/assetlinks.json` for Android App Links (package `com.twilighty.yuyu`); unset serves `[]` |
| `APPLE_APP_IDS` | Optional | Comma-separated `TEAMID.bundle.id` values (for example `ABCDE12345.com.twilighty.yuyu`) published in `/.well-known/apple-app-site-association` for iOS Universal Links (tickets, event pages and feedback forms; see [Mobile API](MOBILE_API.md#app-links)); unset serves empty details |

`.env.example` also lists `NEXTAUTH_SECRET`/`NEXTAUTH_URL`, commented out. Yuyu's code and `npm run production:check` read only `AUTH_SECRET` and `AUTH_URL`; the `NEXTAUTH_*` names are Auth.js compatibility aliases and are not a substitute in production.

### Database TLS

The application connects through Prisma, and Prisma does not read the TLS parameters the way `psql` and other libpq tools do:

| In `DATABASE_URL` | What Prisma does |
| --- | --- |
| no `sslmode`, or `sslmode=prefer` | TLS if the server offers it, otherwise plaintext |
| `sslmode=require` | TLS always; the server certificate is **not** checked |
| `sslmode=require&sslaccept=strict` | TLS always; certificate chain and host name are checked against the system trust store |
| `…&sslaccept=strict&sslcert=/path/ca.pem` | the same, trusting the given certificate authority file (use an absolute path; Prisma resolves a relative one from `prisma/`) |
| `sslmode=verify-ca` or `verify-full` | **not supported**: silently treated as `prefer` |

So the production startup check and `npm run production:check` accept only:

```env
DATABASE_URL="postgresql://USER:PASSWORD@db.example.com:5432/yuyu?sslmode=require&sslaccept=strict"
```

with `&sslcert=/path/ca.pem` added when the database uses a private certificate authority (most managed providers publish a CA bundle to download). With the Helm chart, `database.caSecret` mounts that bundle at `/etc/yuyu/db-ca/ca.pem` (see the chart README). `sslmode=verify-ca` and `verify-full` are refused with a message that names the Prisma spelling. A URL that gives `sslmode`, `sslaccept`, `sslcert`, `sslrootcert` or `host` more than once is refused too: Prisma uses the last copy, so a repeated parameter could quietly undo the one the check read.

Two cases need no verified certificate: a Unix socket (`?host=/var/run/postgresql`, no TLS at all) and a loopback host (`localhost`, `127.0.0.1`, `[::1]`; still `sslmode=require`), because nothing on the network sits between the application and a server on the same host. If a provider's certificate cannot be verified, `DATABASE_TLS_ALLOW_UNVERIFIED=1` accepts `sslmode=require` alone and warns on every start; an attacker on the network path can then impersonate the database.

### Database connection pool

Each application process keeps its own Prisma connection pool. Without `connection_limit` in `DATABASE_URL` it opens up to `2 × CPUs + 1` connections, and a request waits at most `pool_timeout` seconds (default 10) for a free one. Set both explicitly in production, for example:

```env
DATABASE_URL="postgresql://USER:PASSWORD@db.example.com:5432/yuyu?sslmode=require&sslaccept=strict&connection_limit=10&pool_timeout=20"
```

Size it for the whole deployment: `replicas × connection_limit`, plus one connection for a migration job and whatever backups or other clients use, must stay below the database's `max_connections`. A burst of registrations for one popular event serialises on that event's rows; a pool that is too small for the burst makes requests wait for a connection rather than for the database. The Helm chart's values describe the same setting.

`npm run db:backup` and `npm run db:restore` use the PostgreSQL client tools and translate the same URL for them: `sslaccept=strict` becomes `PGSSLMODE=verify-full` and `sslcert` becomes the root certificate. Without `sslcert` they ask for the system trust store, which needs PostgreSQL client 16 or newer.

### Deployment example: `events.example.com`

Configure both canonical URL settings to the exact same HTTPS origin:

```env
AUTH_URL=https://events.example.com
NEXT_PUBLIC_BASE_URL=https://events.example.com
```

If Google OAuth is enabled, register this callback with Google Cloud:

```text
https://events.example.com/api/auth/callback/google
```

Leave `ALLOWED_ACTION_ORIGINS` empty when browsers reach the application on this same hostname. Configure it only if a trusted CDN or reverse proxy uses a different host for Server Action requests.

`ALLOWED_ACTION_ORIGINS` is a **build-time** setting. `next.config.ts` reads it and `next build` freezes the result into the standalone server, so it must be in the environment of the build. Adding it to the runtime environment of an image that is already built (a Kubernetes Secret, `--env-file`, the Compose `env_file`) changes nothing: Server Actions from the other host keep failing, because the server still accepts same-origin requests only. The shipped `Dockerfile` passes only `NEXT_PUBLIC_BASE_URL` into the build; to use this setting with a container image, add `ARG ALLOWED_ACTION_ORIGINS` and `ENV ALLOWED_ACTION_ORIGINS=$ALLOWED_ACTION_ORIGINS` to the `builder` stage and pass `--build-arg`, or build outside Docker with the variable exported. Each entry lets that host submit Server Actions on behalf of signed-in users, so list only hosts you control.

### Changing the public domain

When the application moves to a new hostname, update `AUTH_URL` and `NEXT_PUBLIC_BASE_URL`, update the Google OAuth callback/origin if used, then rebuild and deploy because `NEXT_PUBLIC_BASE_URL` is build-visible. Update DNS, TLS, the CDN/WAF, scheduler and uptime-monitor targets, and any reverse-proxy host allowlists at the same time.

Keep an HTTPS redirect from the old hostname to the new one for as long as invitation, ticket, certificate, and shared event links may be used. Auth cookies are host-specific, so existing users may need to sign in again after the change.

## Application secrets

| Variable | Production | Purpose |
| --- | --- | --- |
| `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` | Required | Stable base64 AES key shared by the build and every replica; 16, 24, or 32 decoded bytes |
| `MFA_ENCRYPTION_KEY` | Required | Independent base64 key used to encrypt TOTP seeds; exactly 32 decoded bytes. A domain-separated subkey also encrypts the SMTP password, Google client secret, and alert webhook URL saved in Super admin → Settings, and another one the organisation webhook signing secrets. Must be identical on every replica and job (app pods, migration job, any one-off container) and stable |
| `CRON_SECRET` | Required | Bearer secret for the outbox scheduler, at least 32 characters |
| `HEALTHCHECK_SECRET` | Required | Bearer secret for database readiness, at least 32 characters |

Generate independent keys with `openssl rand -base64 32`. Both `npm run production:check` and the production server at startup refuse a secret that is a placeholder shipped in this repository (`.env.example`, `.env.staging.example`, the CI workflows), that reads like a placeholder, that is predictable (few different characters, a repeated block, a run such as `0123…`), or that has the same value as another of the five secrets, `S3_SECRET_ACCESS_KEY`, `SMTP_PASSWORD`, `AUTH_GOOGLE_SECRET`, or the password in `DATABASE_URL` or `REDIS_URL`. The messages name the variable and never print a value. Rotating the Server Action key invalidates outstanding action forms. Rotating the MFA key without re-encrypting stored seeds prevents enrolled users from validating TOTP codes.

**`MFA_ENCRYPTION_KEY` mismatch or rotation.** The server validates only the key's format at startup, so a replica with a different key still starts and passes health checks — it does not crash-loop — but on that replica every use of a value encrypted with the original key fails: outbox delivery fails and is retried until the outbox gives up, Google sign-in fails, alerts are not sent, and TOTP verification fails (including the super-admin step-up needed to fix settings). Behind a load balancer this looks intermittent. Detect it with the same environment the application receives:

```bash
node --env-file=/secure/path/yuyu.env scripts/check-instance-secrets.mjs
```

It reports which stored values cannot be decrypted, never printing them, and exits non-zero (it is also included in the `migrator` image and can run in the Helm migration job with `migration.checkInstanceSecrets=true`). Fix it by restoring the original key on every replica and job. If the original key is lost, set one new key everywhere, re-enter the SMTP password, Google client secret, and alert webhook in Super admin → Settings, and have enrolled users re-enrol MFA (recovery codes are hashed, not encrypted, and still work).

## Redis and request trust

| Variable | Production | Purpose |
| --- | --- | --- |
| `REDIS_URL` | Required | Distributed rate limiter and pub/sub for live ticket check-in across replicas; production requires `rediss://` |
| `TRUSTED_PROXY_IP_HEADER` | Required | One of `cf-connecting-ip`, `x-forwarded-for`, or `x-real-ip`; the edge must overwrite it |
| `ALLOWED_ACTION_ORIGINS` | Optional, build time | Comma-separated trusted proxy/CDN hosts allowed to invoke Server Actions. Read only by `next build`; see [the deployment example](#deployment-example-eventsexamplecom) |
| `ALLOWED_EMBED_ORIGINS` | Optional | Exact HTTPS origins permitted to frame public event embeds; blank disables cross-site framing |
| `NEXT_DEV_ALLOWED_ORIGINS` | Development only | Comma-separated LAN hosts permitted to request development assets, in addition to the built-in `127.0.0.1` and `*.trycloudflare.com` (Cloudflare quick tunnels for phone testing; `next.config.ts`). The wildcard is always on and matches every quick-tunnel host, not only your own, so the development server (`npm run dev`) must not be exposed with data that matters. A production build ignores both |

Do not expose the application directly while trusting a client-controlled forwarding header.

Rate-limit windows are defined in code (`lib/rateLimit.ts`), not configured by environment. Recent buckets: `dataExport` (5 personal data exports per user per hour), `broadcastTest` (20 broadcast test sends per hour), `broadcastDraft` (60 email draft saves or discards per minute, per user and per IP), `ticketStatus` (120 ticket status reads per IP per minute), `ticketEvents` (60 ticket event-stream connections per IP per minute), `shortLink` (30 short-link lookups per IP per minute), `mobileAuth` (30 mobile token refreshes per IP per minute), `mobileApi` (300 mobile API requests per user per minute), and `clientError` (10 browser crash reports per IP per minute), `webhookManage` (30 webhook endpoint changes per minute) and `webhookTest` (20 webhook test sends or redeliveries per hour), `rsvpIp` (100 public sign-ups per IP per minute) and `rsvpEmail` (10 per email per minute), `passManageLinkEmail` (5 event-group manage-link emails per email per hour) and `passManageLinkIp` (100 per IP per hour), `checkinUser` (300 check-ins per signed-in operator per minute) and `checkinStation` (300 per unlocked PIN station device per minute), and the proxy's `actionVerified`, `globalVerified` and `verifiedIp` buckets for verified sessions and stations (see [Security](SECURITY.md)). The ticket buckets are generous because attendees at one venue often share a NAT address.

The live ticket stream at `/api/ticket/:token/events` is a long-lived `text/event-stream` response. Any reverse proxy in front of the application must not buffer it (for nginx, `proxy_buffering off`; the route also sends `X-Accel-Buffering: no`) and must allow idle reads of at least 30 seconds.

## Email and retention

| Variable | Production | Purpose |
| --- | --- | --- |
| `EMAIL_FROM` | Optional fallback | Verified sender identity; configure new instances in Super admin → Settings |
| `SMTP_*` | Optional fallback | SMTP settings; configure new instances in Super admin → Settings. The names are `SMTP_SERVICE` (a Nodemailer well-known service such as `gmail`, used instead of host/port), `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` (`true`/`false`), `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_ALLOW_UNAUTHENTICATED` (`1` only for a private unauthenticated relay). When `SMTP_SERVICE`/`SMTP_HOST` is set without `SMTP_ALLOW_UNAUTHENTICATED=1`, `production:check` requires `SMTP_USER` and `SMTP_PASSWORD` |
| `EMAIL_SEND_RATE_PER_MINUTE` | Optional fallback | Outbox emails per clock minute across all replicas, 1 to 600; defaults to 20. The **Sending rate** saved in Super admin → Settings overrides it; a blank or out-of-range value counts as unset. Raise it only as far as your email provider allows (docs/DECISIONS.md, 2026-12-22) |
| `OUTBOX_RETENTION_DAYS` | Optional | Retention for non-capability sent/failed outbox history; defaults to 30 (capability-bearing rows are deleted immediately after delivery or terminal failure) |

Configure SMTP, Google SSO, backup status, operational alerts, the public hosting credit and the privacy page under **Super admin → Settings**. SMTP and Google client secrets and the alert webhook URL are encrypted at rest with a domain-separated key derived from `MFA_ENCRYPTION_KEY`, are never displayed after saving, and require the super-admin fresh-TOTP step-up. Production SMTP connections require TLS with certificate verification.

### Panel settings and environment fallbacks

- **Database overrides environment.** Panel values are read from the database at send and sign-in time on every replica, so a change applies on the next email or sign-in without a restart, redeploy, or rebuild. None of them is build-visible.
- **SMTP is all-or-nothing.** Once SMTP (a service or a host) is saved in the panel, every `SMTP_*` variable is ignored: service, host, port, TLS, username, password, and the private-relay flag all come from the panel, and no single field falls back to the environment. Clear both Service and Host and save to return to the environment configuration. The sender address falls back on its own: the saved value, then `EMAIL_FROM`, then `Yuyu Events <noreply@localhost>`. **Send test email** sends to your own super-admin address with the saved settings (15-second limit). In production, SMTP must be authenticated unless *Private unauthenticated relay* (or `SMTP_ALLOW_UNAUTHENTICATED=1`) is set; TLS 1.2+ with certificate verification is required except in the CI test mode (`CI=true` with `ALLOW_INSECURE_PRODUCTION_TESTS=1`) and, with `ALLOW_PLAINTEXT_LOCAL_SERVICES=1`, for a relay on the same host or container network (e.g. Mailpit on port 1025 in the staging stack).
- **Google SSO** uses a saved client ID only with the saved secret. If that secret is missing or cannot be decrypted, Google sign-in is off rather than paired with an environment secret, and password sign-in keeps working. With no saved client ID, `AUTH_GOOGLE_ID`/`AUTH_GOOGLE_SECRET` (or the legacy `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`) apply, and the panel cannot switch those off; remove the variables instead. Register `${AUTH_URL}/api/auth/callback/google` with Google.
- **Backup posture:** any saved backup field replaces the `BACKUP_*` values together; the last successful backup is entered in UTC.
- **Sending rate.** The outbox sends at most the **Sending rate** (emails per minute, 1 to 600) across every replica, counted in Redis, over one pooled SMTP login per one-minute pass. Blank uses `EMAIL_SEND_RATE_PER_MINUTE`, then 20. Gmail and Google Workspace accounts should stay at 20; a dedicated transactional provider can usually take far more (for example 240, four a second). A login or connection failure pauses the queue until the next pass without using up retries.
- **Not required in the environment.** Neither the startup check nor `npm run production:check` requires `EMAIL_FROM`, `SMTP_*`, or `AUTH_GOOGLE_*`; the preflight only notes when no SMTP fallback exists. Until SMTP is saved in the panel (or provided as a fallback), production email stays queued. Keeping an environment SMTP fallback is still recommended for bootstrap and disaster recovery (for example, a lost `MFA_ENCRYPTION_KEY`).
- **Operational alerts** are configured only in the panel. Every application process posts them directly to the webhook (for example Mattermost) over outbound HTTPS, so app containers/pods need egress to the webhook host on port 443, in addition to SMTP (typically 465/587), PostgreSQL, Redis, and object storage. Browser crash reports reach the app at `/api/client-errors` and are forwarded the same way.
- **Branding and home page** (instance name, logo and home page path) is configured only in the panel and has no environment variable; the rules live in `lib/instanceBranding.ts`. With nothing saved, everything is Yuyu's own: the "Yuyu" titles and lockup, email header and footer, share card and marketing page at `/`. A saved **name** (plain text, up to 60 characters) replaces "Yuyu" in page titles (`%s · Name`), the site name, the header (when there is no logo), email headers, footers and sign-offs, the account email subjects and share images. A **logo** is uploaded, never linked: it passes the image safety pipeline (signature and 25-megapixel checks, single-frame decode, resize to fit 800 × 240, metadata stripping, lossless WebP), is stored under `instance/instance-logos/<uuid>.webp` and is served by `/api/uploads/…`; email clients and share images get a PNG copy from `/api/instance-logo/<uuid>.png`. Emails include the logo only when `NEXT_PUBLIC_BASE_URL` is set, and show the name otherwise. A **home page path** makes `/` answer with a 307 redirect to that same-site path instead of the marketing page; it must start with a single `/`, and schemes, `//`, backslashes, whitespace, control characters, percent-encoded slashes, backslashes or dot segments, `/api`, `/_next` and `/` itself are refused on save and dropped on read. With a name or logo set, a small "Powered by Yuyu" credit stays in the site footer, email footers and share images. The sender display name for email still comes from the **Sender address** (or `EMAIL_FROM`). Changes are audited (`INSTANCE_BRANDING_UPDATED`, `INSTANCE_LOGO_UPLOADED`, `INSTANCE_LOGO_REMOVED`, boolean metadata only). The home path is read fresh on every visit to `/`, so it applies on every replica at once; name and logo apply on the server that saved them at once and reach other replicas within a minute. The web app manifest and favicon stay Yuyu's.
- **Hosting credit** (the "Hosted on" card on the About page and the credit in the site and event footers) is configured only in the panel and has no environment variable. With nothing saved it credits IdliStack with its built-in logo and link; the defaults live in `lib/hostingCredit.ts`. A super-admin can hide it, or name another provider with an optional absolute `https://` link and a one-line description. Only the default provider has a logo: the credit never loads images from other sites. **Reset to default** restores the built-in credit. It is not a secret; changes are audited (`HOSTING_CREDIT_UPDATED`, `HOSTING_CREDIT_RESET`, boolean metadata only), apply on the server that saved them at once, and reach other replicas within a minute.

### Privacy page

The public privacy page (`/privacy`) is a built-in starting point
(`lib/privacyPolicy.ts`) that every operator should complete and have
reviewed. Under **Super admin → Settings → Privacy page** a super-admin can
set, with no environment variable:

| Setting | Default | Effect |
| --- | --- | --- |
| Operator name | blank | Adds "This instance is run by …" to *Who is responsible* and names the operator in *Contact*. Plain text, one line, up to 120 characters. |
| Privacy contact email | blank | Adds the address to *Contact*. A plain address only (stored in lower case). |
| Children's section | off | Replaces the built-in *Children* paragraph ("Yuyu is not designed for children…") with a section about what event groups collect for minors, why, who sees it and when it is deleted. |
| Children's section text | blank | The operator's own wording, plain text with blank lines between paragraphs (up to 6,000 characters). Blank uses the built-in text. |

With every field blank and the children's section off, the page reads
exactly as the built-in policy, including its date; once something is saved,
"Last updated" shows the save date. **A person must review the wording**,
including the built-in children's text, against the law that applies to the
operator; it is not legal advice. Values are rendered as escaped text, never
HTML. Changes are audited (`PRIVACY_SETTINGS_UPDATED` with booleans only,
`PRIVACY_SETTINGS_RESET`), apply at once on the server that saved them and
reach other replicas within a minute. **Reset to built-in policy** clears
them all.

These settings change only the built-in policy. If a super-admin saves the
privacy policy's own text under **Legal pages** (below), that text replaces
the whole built-in policy and these settings stop changing the page until
the text is reset.

### Legal pages

Under **Super admin → Settings → Legal pages** (`/super-admin/settings/legal`)
a super-admin can replace the whole text of the privacy policy (`/privacy`)
and of the terms of use (`/terms`). There is no environment variable.

- **Starting point.** Each editor opens with the page's current built-in
  text, converted to the editing format; for the privacy policy, the saved
  operator name, contact email and children's section are already applied.
  The page titles stay fixed.
- **Format.** A small Markdown subset (`lib/legalMarkup.ts`): `## Heading`
  starts a section (listed under "On this page"), `### Subheading`, a blank
  line between paragraphs, `- ` bullets, `1. ` numbered items, `**bold**`,
  and `[text](target)` links. A link target must be an absolute `http(s)://`
  address without credentials, a same-site path such as `/help`, a
  `#fragment`, or `mailto:` with one plain address; anything else (such as
  `javascript:`, `data:` or `//host`) is refused on save and shown as plain
  text if it is ever stored. HTML is never rendered: it shows exactly as
  typed. Up to 60,000 characters; control characters are refused.
  **Preview** renders the text with the same renderer as the public page.
- **Which text wins.** With nothing saved each page reads exactly as before,
  with its built-in date and its "starting point" notice. A saved text
  replaces the whole built-in text and the notice. For the privacy policy,
  the saved text wins over the privacy page settings above.
- **Last updated.** Saving sets the page's date to the day of the save
  (UTC). For a typo fix in text that is already saved, tick **Minor
  correction: keep the "Last updated" date**. **Reset to built-in text**
  deletes the saved text and restores the built-in text and date.
- **Audit and caching.** Changes are audited as `LEGAL_PAGE_UPDATED` (page,
  length, number of sections and whether the date changed, never the text)
  and `LEGAL_PAGE_RESET`. They apply at once on the server that saved them
  and reach other replicas within a minute.

A person who knows the law that applies to the operator must review the
wording; neither the built-in text nor this editor is legal advice.

## Object storage

| Variable | Production | Purpose |
| --- | --- | --- |
| `S3_BUCKET` | Required | Private object-store bucket |
| `S3_REGION` | Required | Bucket region |
| `S3_ENDPOINT` | Provider-dependent | Custom HTTPS endpoint for R2, MinIO, or another compatible service |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Provider-dependent | Configure both, or neither when using a workload/IAM role |
| `S3_FORCE_PATH_STYLE` | Optional | Set to `1` for providers that require path-style addressing |

The bucket must remain private. Existing database-backed assets can be moved with `npm run storage:migrate` after S3 is configured.

## Operational metadata

| Variable | Production | Purpose |
| --- | --- | --- |
| `BACKUP_PROVIDER` | Legacy fallback | Displayed backup provider name (up to 80 characters) |
| `BACKUP_LAST_SUCCESS_AT` | Legacy fallback | Displayed time of the last successful backup, as an ISO 8601 datetime |
| `BACKUP_RETENTION_DAYS` | Legacy fallback | Displayed retention period, 1 to 3650 days |

These values are display-only and do not run or retain backups; configure new instances in Super admin → Settings.

## Organisation webhooks

| Variable | Production | Purpose |
| --- | --- | --- |
| `WEBHOOKS_ALLOW_PRIVATE_TARGETS` | **Never** (development/test only) | `1` lets organisation webhooks use `http://` and private or loopback receivers on any port, for a local test receiver. A production server ignores it except in the CI-only test mode below, and `npm run production:check` fails when it is set |

Webhook signing secrets are encrypted with a domain-separated key derived from `MFA_ENCRYPTION_KEY`; no new secret is needed. App processes need outbound HTTPS (ports 443 and 8443) to the receivers organisations configure. See [Organisation webhooks](WEBHOOKS.md).

## Test-only bypass

`ALLOW_INSECURE_PRODUCTION_TESTS=1` has an effect only when `CI=true`. Together they permit local HTTP, non-TLS test services, the controlled in-memory Redis fallback, and `WEBHOOKS_ALLOW_PRIVATE_TARGETS` while exercising a production build. Never configure this pair in a deployed environment. While it is set, `npm run production:check` refuses to pass unless it is run as `npm run production:check -- --allow-insecure-test-mode` (the Quality gate does this); with the flag it prints a warning and reports "passed IN INSECURE TEST MODE". The server still starts in this mode, but announces it at every start: as an error in the log and on the operational alerts webhook unless it runs on a GitHub Actions runner, and as "Insecure test mode ON" under Super admin → Monitoring.

## Single-host staging

| Variable | Production | Purpose |
| --- | --- | --- |
| `ALLOW_PLAINTEXT_LOCAL_SERVICES` | **Never** (single-host staging only) | `1` lets PostgreSQL, Redis, the S3 endpoint and the SMTP relay be used without TLS when their host is a loopback address or a single-label service name such as `postgres` or `minio`, as in `compose.staging.yml`. A host with a dot in its name or any other IP address still needs TLS, and nothing else is relaxed: HTTPS origins, the webhook SSRF guard and the Redis requirement stay enforced. The server and the preflight print a warning while it is set. Only for a single-host Docker Compose stack: never set it in Kubernetes or any cluster, where a single-label name is a Service that may run on another node, nor on a host whose resolver has a DNS search domain that could turn such a name into another machine |

Validate production configuration with:

```bash
npm run production:check
```
