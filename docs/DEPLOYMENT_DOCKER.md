# Production Docker deployment

[Documentation index](README.md)

This guide describes the Docker deployment that the repository supports today.
It is intended for a single host or another container platform that does not use
Kubernetes. For Kubernetes, use the [Helm chart](../charts/yuyu/README.md).

Yuyu does **not** currently provide a production `docker compose up` installer.
The root `docker-compose.yml` is for local PostgreSQL development, and
`compose.staging.yml` deliberately enables insecure CI/staging exceptions. Do
not use either file for production or real attendee data.

## Production topology

Run the Yuyu application container behind a TLS-terminating reverse proxy or
load balancer. Supply these production services separately:

- PostgreSQL with TLS, encryption at rest, point-in-time recovery, and tested
  backups;
- Redis over TLS (`rediss://`);
- private S3-compatible object storage, using an HTTPS endpoint when one is
  configured;
- authenticated transactional SMTP; and
- a CDN/WAF or reverse proxy that reports the client address in the configured
  trusted header, sets `Host`/`X-Forwarded-Host` itself, and is the only way to
  reach the container (see
  [Client address behind proxies](CONFIGURATION.md#client-address-behind-proxies)).

The application container needs outbound network access to all of these, and
to the operational alert webhook (for example Mattermost) over HTTPS when
alerts are enabled in Super admin → Settings. Every application process sends
email from its in-process outbox worker and posts alerts itself; there is no
separate worker container. Docker's default bridge network allows this egress;
check any host firewall or egress proxy.

The live ticket page holds a Server-Sent Events stream at
`/api/ticket/:token/events`. Configure the reverse proxy not to buffer
`text/event-stream` responses (nginx: `proxy_buffering off` for
`/api/ticket/`; the route also sends `X-Accel-Buffering: no`) and to allow idle
reads of at least 30 seconds. Redis pub/sub carries check-in notifications
between application replicas, so run more than one application container only
when they all share the same `REDIS_URL` (rate limits are shared through it
too). Mobile Google sign-in also needs outbound HTTPS to `www.googleapis.com`
to fetch Google's signing keys. The mobile app-link variables
(`ANDROID_APP_SHA256_CERT_FINGERPRINTS`, `APPLE_APP_IDS`) are optional;
`GOOGLE_MOBILE_CLIENT_IDS` is required for Google sign-in in the mobile apps,
which stays off without it. See [Configuration](CONFIGURATION.md).

The application image contains only the application. It does not run
PostgreSQL, Redis, object storage, TLS termination, or SMTP. Keep the container
port private and expose it only through the trusted proxy.

## Build immutable images

For automated builds and Docker Hub publishing after successful GitHub Actions
checks, follow [Build and publish to Docker Hub](DOCKERHUB_ACTIONS.md).
The commands below are the manual alternative.

Build the application and migration targets from the same reviewed commit and
give both the same immutable release version:

```bash
export YUYU_VERSION=1.0.0

docker build \
  --target migrator \
  --tag registry.example.com/yuyu-migrator:${YUYU_VERSION} \
  .

docker build \
  --target runner \
  --secret id=next_build_action_salt,env=NEXT_BUILD_ACTION_SALT \
  --build-arg NEXT_PUBLIC_BASE_URL="$NEXT_PUBLIC_BASE_URL" \
  --build-arg YUYU_BUILD_SHA="$(git rev-parse HEAD)" \
  --tag registry.example.com/yuyu:${YUYU_VERSION} \
  .
```

The application build gives Node a 4 GB heap for its type check, so the build
machine needs roughly that much free memory. On a smaller or busier builder,
add `--build-arg NODE_BUILD_HEAP_MB=3072` (or another value in megabytes);
if the build stops with "JavaScript heap out of memory", raise it instead. The
setting affects only the build step, not the running image.

Export `NEXT_PUBLIC_BASE_URL` with the production HTTPS origin before building.
It is compiled into the image and must match the runtime canonical URL. Two
settings are build-visible: this one, and `ALLOWED_ACTION_ORIGINS`, which the
Dockerfile does not pass into the build (see
[Configuration](CONFIGURATION.md#deployment-example-eventsexamplecom); it must be
set both for the build and at runtime). SMTP, Google SSO, backup posture, and alerts
saved in Super admin → Settings are read from the database at runtime and never
require a rebuild or restart.

Two values look alike here and must stay different:

- `NEXT_BUILD_ACTION_SALT`, given to the build only as the BuildKit secret
  `next_build_action_salt` (the build fails without it). Next.js uses it to
  derive the Server Action ids and stores it in the image's server reference
  manifest, so treat it as known to anyone with the image. Keep it stable for
  the instance: with the same salt, an unchanged action keeps its id across
  releases and across the `linux/amd64` and `linux/arm64` builds, so pages that
  are already open, such as a check-in desk, keep working through a rolling
  update. A new salt changes every id once; open pages then get "Failed to find
  Server Action" and need a reload. Generate it once with
  `openssl rand -base64 32` and keep it with the build settings.
- `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, the runtime key. The build never
  receives it and the image never contains it. The running server encrypts with
  it, because Next.js reads it from the environment before the manifest's
  value, and Yuyu refuses to start in production without it or when it equals
  the salt stored in an image built by the Dockerfile (the image carries the
  marker `.next/BUILD_ACTION_SALT`). Give every replica the same key, and do
  not reuse a key between independent Yuyu instances. To rotate it, change it
  in the runtime environment and restart the replicas; a rolling restart is
  fine and no rebuild is needed. As long as
  `tests/unit/server-action-key-coverage.test.ts` holds (no Edge routes and
  no inline `"use server"` closures), nothing Yuyu sends to browsers is
  encrypted with this key, so rotating it does not affect pages that are
  already open.

A plain `npm run build` outside Docker (local production tests, the
performance setup) needs nothing extra: Next.js takes the key from the shell
or `.env` for that build, and the startup check above does not apply without
the marker.

Images built before this change (with `--secret
id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,...`) contain the runtime key in
`.next/server/server-reference-manifest.json`. Treat any copy of such an image
as holding the key: keep those images in a private registry and delete old
tags you no longer need. When moving to this build, the simplest path is to
use the old key's value as `NEXT_BUILD_ACTION_SALT` (action ids stay the same,
so nothing needs a reload) and give the runtime a newly generated
`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`; the server refuses to start until the
two differ.

Push immutable version tags to a private registry. Do not deploy a mutable
`latest` tag.

## Configure the runtime

Create a production environment file outside the repository, restrict it to its
owner, and populate the variables documented in
[Configuration](CONFIGURATION.md). A deployment-platform secrets manager is
preferred; an owner-only environment file is the minimum single-host option.

```bash
umask 077
touch /secure/path/yuyu.env
```

At minimum, verify that:

- `AUTH_URL` and `NEXT_PUBLIC_BASE_URL` are the same public HTTPS origin;
- `DATABASE_URL` requires TLS and verifies the server:
  `?sslmode=require&sslaccept=strict`, plus `&sslcert=/path/ca.pem` for a
  private certificate authority (mount that file into the container).
  `sslmode=verify-full` is a `psql` setting that Prisma ignores; see
  [Database TLS](CONFIGURATION.md#database-tls);
- `REDIS_URL` starts with `rediss://`;
- a custom `S3_ENDPOINT`, when used, starts with `https://`;
- the S3 bucket is private;
- `MFA_ENCRYPTION_KEY` is set, stable, and identical for the application and
  every migrator or one-off container: it decrypts the SMTP, Google, and alert
  secrets saved in the panel, so reuse the existing value on upgrades;
- optionally, `EMAIL_FROM` and an authenticated `SMTP_SERVICE` or `SMTP_HOST`
  fallback for bootstrap and disaster recovery (once SMTP is saved in the
  panel these variables are ignored entirely);
- `TRUSTED_PROXY_IP_HEADER` and, with `x-forwarded-for`, `TRUSTED_PROXY_HOPS`
  match the proxies in front of the container. For the usual single reverse
  proxy on the same host set `TRUSTED_PROXY_IP_HEADER=x-forwarded-for` and
  `TRUSTED_PROXY_HOPS=1`; with a CDN or second proxy in front, follow
  [Client address behind proxies](CONFIGURATION.md#client-address-behind-proxies)
  and run its forged-header check after deploying; and
- `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` is set (a stable base64 AES key, the
  same for every replica) and differs from the build's
  `NEXT_BUILD_ACTION_SALT`. The image does not contain it.

Run the preflight from a trusted release checkout before deploying:

```bash
node --env-file=/secure/path/yuyu.env scripts/check-production-env.mjs
```

Do not expose the contents of the environment file in logs, shell tracing, or a
deployment record.

## First installation

For a new empty database, run the one-shot migration image before starting the
application:

```bash
docker pull registry.example.com/yuyu-migrator:${YUYU_VERSION}
docker pull registry.example.com/yuyu:${YUYU_VERSION}

docker run --rm \
  --env-file /secure/path/yuyu.env \
  registry.example.com/yuyu-migrator:${YUYU_VERSION}

docker run --rm \
  --env-file /secure/path/yuyu.env \
  registry.example.com/yuyu-migrator:${YUYU_VERSION} \
  node scripts/verify-production-schema.mjs
```

The migrator image includes `scripts/verify-production-schema.mjs`,
`scripts/check-instance-secrets.mjs` and the one-off
`scripts/clear-invalid-upload-urls.mjs` (see
[Production release](PRODUCTION_RELEASE.md#upload-url-clean-up)), so they can
run with exactly the application's environment file.

Start the application on a loopback-only port when the reverse proxy runs on
the host:

```bash
docker run -d \
  --name yuyu \
  --restart unless-stopped \
  --env-file /secure/path/yuyu.env \
  --publish 127.0.0.1:3000:3000 \
  --read-only \
  --tmpfs /tmp:size=256m,mode=1777,noexec,nosuid,nodev \
  --tmpfs /app/.next/cache:size=1g,uid=1001,gid=1001,mode=0750,noexec,nosuid,nodev \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --memory 4g \
  --pids-limit 512 \
  registry.example.com/yuyu:${YUYU_VERSION}
```

If the proxy is another container, use a private Docker network instead of a
published host port. Do not publish PostgreSQL, Redis, or object-storage
administration ports to the internet.

The hardening options mirror the Helm chart's pod settings. The root filesystem
is read-only; Next.js writes only its fetch cache under `/app/.next/cache`, and
`/tmp` is scratch space, both kept in memory and emptied on restart. In the
image the application files belong to root, so the server process cannot
change them even without `--read-only`. When Next.js regenerates a prerendered
metadata route (`/sitemap.xml`, `/robots.txt` and similar) it logs
`Failed to update prerender cache` and serves the fresh result; that line is
expected. `--cap-drop ALL` and `no-new-privileges` remove Linux capabilities
and setuid privilege gains, and the memory and process limits stop one runaway
container from taking the host down (4 GB is the Helm chart's limit; see the
memory note in [Production release](PRODUCTION_RELEASE.md)).

Verify liveness locally and through the public HTTPS origin:

```bash
curl --fail http://127.0.0.1:3000/api/health
curl --fail https://events.example.com/api/health
```

Also call `GET /api/health/db` from the monitoring system with the
`Authorization` header set to `Bearer $HEALTHCHECK_SECRET`. Do not place that
bearer value in a URL. When the image was built with
`--build-arg YUYU_BUILD_SHA="$(git rev-parse HEAD)"` (the workflows do this),
that authenticated response carries an `X-Yuyu-Build` header with the first 12
characters of the commit, and Super admin → Monitoring shows the same value, so
you can check which release is deployed. Public routes never show it.

After the first sign-in, enroll authenticator MFA for the super-admin account,
then configure SMTP (replacing any environment fallback), optional Google SSO,
and optional operational alerts under `/super-admin/settings`. Saved values take
effect on the next send or sign-in; no restart is needed. Test email delivery
before accepting registrations. Keeping environment SMTP credentials in the
deployment secret store as a disaster-recovery fallback is recommended; they
apply only while the panel has no SMTP configured.

## Upgrade an existing installation

Use this order for every release:

1. Complete the [production release checklist](PRODUCTION_RELEASE.md).
2. Take and verify a database backup and record the current application image.
3. Pull the new application and migrator images.
4. Run the new migrator image once. A failed migration blocks the rollout.
   Then run `node scripts/check-instance-secrets.mjs` in the same image and
   environment; it fails if `MFA_ENCRYPTION_KEY` cannot decrypt the settings
   saved in the panel (see
   [Configuration](CONFIGURATION.md#application-secrets)).
5. Replace the application container with the new immutable image.
6. Verify liveness, authenticated database readiness, outbox heartbeat, email
   delivery, Redis health, and error rate before completing the deployment.

Example container replacement after a successful migration:

```bash
docker stop yuyu
docker rename yuyu yuyu-previous

docker run -d \
  --name yuyu \
  --restart unless-stopped \
  --env-file /secure/path/yuyu.env \
  --publish 127.0.0.1:3000:3000 \
  --read-only \
  --tmpfs /tmp:size=256m,mode=1777,noexec,nosuid,nodev \
  --tmpfs /app/.next/cache:size=1g,uid=1001,gid=1001,mode=0750,noexec,nosuid,nodev \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --memory 4g \
  --pids-limit 512 \
  registry.example.com/yuyu:${YUYU_VERSION}
```

### If the new release refuses to start

A production server checks its configuration when it starts (`lib/env.ts`,
the same rules as `npm run production:check`). When the check fails, the
process prints one `Invalid production environment configuration (N problems)`
message that lists every problem, then exits with status 1. Docker shows the
container restarting (`--restart unless-stopped`) or exited, `docker logs yuyu`
shows the list, and `/api/health` does not answer, so the release is plainly not
running; it does not sit "Up" answering 500 to every request. The messages name
variables, never their values. To recover:

1. Read the whole list with `docker logs yuyu 2>&1 | grep -A20 "Invalid production environment"`.
2. Fix every item in the environment file. `npm run production:check` from a
   checkout of the same commit lists the same problems without starting a
   server.
3. Start the container again. While you fix it, you can bring back
   `yuyu-previous` (`docker stop yuyu && docker start yuyu-previous`) if the
   migration you ran is safe for the previous release (see the rollback notes in
   [Production release](PRODUCTION_RELEASE.md)).

Remove `yuyu-previous` only after the new release is healthy. Reverting the
application image does not reverse a database migration; migrations must be
reviewed for backward compatibility and restored from a verified backup when a
database rollback is genuinely required.

## Outbox scheduling and readiness

Each application process runs the outbox worker once per minute. In production,
also configure an independent scheduler to call `POST /api/internal/outbox`
with `Authorization: Bearer $CRON_SECRET` as a recovery path. Monitor the
worker heartbeat and failed queue items.

Use `/api/health` for dependency-free liveness. Use the bearer-protected
`/api/health/db` endpoint for readiness. Never expose either bearer secret in
monitoring URLs or logs.

Both `/api/internal/` and `/api/health/db` answer 404 without their bearer
secret. As defence in depth, do not route them through the public reverse proxy
either: have it answer 404 for those two prefixes, and call them from the host
or the internal network instead.

## Current image-packaging limitations

The `runner` image does not contain the Prisma CLI or operational scripts. The
`migrator` image contains Prisma migrations and the schema and stored-secret
checks, but not the storage migration, backup, or restore scripts. Consequently:

- run `npm run storage:migrate` from a trusted checkout when legacy
  database-backed assets still exist; and
- run `npm run db:backup` and `npm run db:restore` from a trusted operational
  host with compatible PostgreSQL client tools.

Follow [Production operations](production-operations.md) for backup storage,
restore acknowledgement, retention, monitoring, and incident requirements.
An image-only production installer and bundled production Compose stack are
future deployment work, not current repository capabilities.
