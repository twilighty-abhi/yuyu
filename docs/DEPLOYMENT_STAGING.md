# Isolated staging deployment

[Documentation index](README.md)

This guide describes a disposable staging/test deployment, here called
`https://events.example.com` (replace it with your staging hostname). The
application and all backing services run on the same VM under Docker Compose;
Nginx remains installed directly on the Ubuntu host as the TLS reverse proxy.

It is deliberately **not** a real production topology: PostgreSQL, Redis,
MinIO and Mailpit run without TLS on the private Docker network. The staging
template therefore sets `ALLOW_PLAINTEXT_LOCAL_SERVICES=1`, which allows
plaintext only to a loopback address or a single-label service name
(`postgres`, `redis`, `minio`, `mailpit`). Every other production check stays
on: HTTPS origins, the webhook SSRF guard, the Redis-backed rate limiter. Never
use this template for production or real user data.

Do not set `CI=true` with `ALLOW_INSECURE_PRODUCTION_TESTS=1` on this host.
Earlier versions of the template did. That pair is the test mode of the
automated production-build tests and switches off all transport checks; a
server started with it outside a GitHub Actions runner now refuses to start
and names the two variables. To move an existing staging host over, replace
the two lines in `.env.staging` with `ALLOW_PLAINTEXT_LOCAL_SERVICES="1"` and
recreate the `app` container.

## Server layout

The repository is deployed at:

```text
/opt/yuyu-staging/app
```

The stack uses two environment files, both ignored by git. Copy the templates
and put real staging-only secrets in them:

```bash
cd /opt/yuyu-staging/app
cp .env.staging.example .env.staging
cp .env.staging.services.example .env.staging.services
chmod 600 .env.staging .env.staging.services
```

- `.env.staging` holds the application's settings. It is the only file the
  `app` container receives. Generate the five secrets (`AUTH_SECRET`,
  `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, `MFA_ENCRYPTION_KEY`, `CRON_SECRET`,
  and `HEALTHCHECK_SECRET`) as documented in [Configuration](CONFIGURATION.md).
- `.env.staging.services` holds the passwords of the backing services: the
  PostgreSQL owner (`POSTGRES_PASSWORD`), the application's database role
  (`POSTGRES_APP_PASSWORD`), Redis, the MinIO root account and the Mailpit UI,
  plus the build-only `NEXT_BUILD_ACTION_SALT`.
  Compose reads it only to fill in `compose.staging.yml`. Use letters and
  digits only (`openssl rand -hex 32`): the database and Redis passwords also
  go into connection URLs.

`compose.staging.yml` builds the application's `DATABASE_URL` and `REDIS_URL`
from the second file, so they are not set in `.env.staging`. Every command
below passes both files; to shorten them, define

```bash
alias dcs='docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml'
```

and use `dcs up -d app` and so on.

`migrate` receives the same `MFA_ENCRYPTION_KEY` as `app`. Keep that value when
redeploying or recreating the file: it decrypts the SMTP password, Google
client secret, and alert webhook saved in Super admin → Settings. A changed key
leaves those settings unreadable (check with
`docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml run --rm migrate node scripts/check-instance-secrets.mjs`).

### Database roles

The PostgreSQL container's `POSTGRES_USER` (`yuyu`) is a superuser and owns the
schema. Only `migrate` (and `postgres-roles`) sign in with it. The application
signs in as `yuyu_app`, which can read and write rows but cannot change the
schema, create objects, or use any superuser function. The one-shot
`postgres-roles` service runs
[`scripts/staging/postgres-app-role.sql`](../scripts/staging/postgres-app-role.sql)
after every migration: it creates the role (or resets its password to
`POSTGRES_APP_PASSWORD`) and grants it the tables and sequences, including
the ones later migrations add. `app` starts only after it succeeds.

### Container hardening

The `app` container runs with a read-only root filesystem. Next.js writes only
its fetch cache under `/app/.next/cache`; that path and `/tmp` are in-memory
`tmpfs` mounts, empty after every restart. The container drops all Linux
capabilities, sets `no-new-privileges`, and is limited to 512 processes and
`APP_MEMORY_LIMIT` of memory (default `4g`, the Helm chart's limit). In the
image itself the application files belong to root, so even without the
read-only mount the server process cannot change them. When Next.js
regenerates a prerendered metadata route (`/sitemap.xml`, `/robots.txt` and
similar) it logs `Failed to update prerender cache` and serves the fresh
result; that line is expected.

The Server Actions key (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`) is read by the
running server from `.env.staging`. It is not passed to the image build, and
the image does not contain it. The build instead gets `NEXT_BUILD_ACTION_SALT`
from `.env.staging.services` as the BuildKit secret `next_build_action_salt`:
a separate, stable value that only derives the Server Action ids, so open
pages and check-in desks keep working after a rebuild. Generate it once with
`openssl rand -base64 32` and keep it. The app refuses to start when the
runtime key equals it.

## Email, Google SSO, and alerts

The template's `EMAIL_FROM`/`SMTP_*` values point at the bundled Mailpit and
are only a fallback. Once SMTP is saved in Super admin → Settings, those
environment values are ignored entirely; clear the panel's SMTP to return to
Mailpit. Panel changes apply on the next send or sign-in without rebuilding or
restarting the container. The app container sends email from its in-process
outbox worker (there is no separate worker service) and posts operational
alerts directly to the configured webhook, so the VM must allow outbound HTTPS
(and outbound SMTP for a real relay).

The application runs with `NODE_ENV=production`, so its SMTP transport requires
TLS with a verified certificate. Mailpit listens on plain SMTP (port 1025);
`ALLOW_PLAINTEXT_LOCAL_SERVICES=1` permits that because `mailpit` is a service
name on the same Docker network. A relay on another machine saved in the panel
is still used only over verified TLS.

## First deployment

Start infrastructure services:

```bash
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml up -d postgres redis minio mailpit
```

Initialize the private MinIO bucket and the application's MinIO user:

```bash
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml up minio-init
```

`minio-init` signs in with `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`, creates
`S3_BUCKET`, and creates the user `S3_ACCESS_KEY_ID` with a policy that allows
object reads and writes in that bucket only. The application uses that user,
never the root account, so `S3_ACCESS_KEY_ID` must differ from
`MINIO_ROOT_USER` (`minio-init` stops otherwise). An existing staging host whose
`.env.staging` still reuses the root credentials for `S3_*` needs a new
`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` pair, then `minio-init` again and a
recreated `app` container.

### Images

PostgreSQL, Redis and Mailpit are pinned by digest (`tag@sha256:...`) on
plain `image:` lines, so a pull cannot silently fetch a different image.
Dependabot watches `compose.staging.yml` (the `docker-compose` entry in
`.github/dependabot.yml`) and proposes a new digest when a tag moves. To run
another build of one of them on a host, override its `image:` in a
`compose.override.yml` passed with a second `-f`. Set `MINIO_IMAGE` or
`MINIO_MC_IMAGE` in `.env.staging.services` to move MinIO to another release;
Dependabot does not update those two, so they are changed by hand.

MinIO and `mc` are pinned to release tags from April 2025, which are old.
MinIO no longer publishes its community images on Docker Hub, so on a new
host these tags may fail to pull; existing hosts keep their cached images.
Choose a maintained S3-compatible image (or a MinIO build you trust), test
it, and set `MINIO_IMAGE` and `MINIO_MC_IMAGE` to it pinned by digest.

Run database migrations (starting `app` also runs `migrate` first and waits
for it to succeed, but running it explicitly shows the output):

```bash
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml run --rm migrate
```

Build the application image:

```bash
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml build app
```

Start or recreate the application (this also runs `migrate` and
`postgres-roles` first):

```bash
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml up -d app
```

Check status:

```bash
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml ps
```

The expected result of both checks is HTTP 200:

```bash
curl -I http://127.0.0.1:3001/api/health
curl -I https://events.example.com/api/health
```

PostgreSQL, Redis, and MinIO intentionally have no host ports. Mailpit's UI is
bound only to `127.0.0.1:8025` and asks for `MAILPIT_UI_USER` and
`MAILPIT_UI_PASSWORD`; access it through an SSH tunnel when needed. Redis gets
its password from a configuration file written inside its container, not
from its command line, so `docker inspect` and `ps` do not show it.

## Nginx on the host

Nginx is not a Docker service. Its TLS virtual host must proxy the public
staging hostname to the loopback-only application port:

```nginx
server {
    listen 443 ssl http2;
    server_name events.example.com;

    # ssl_certificate and ssl_certificate_key are managed by Certbot.

    # Live ticket check-in stream (text/event-stream): never buffer it, and
    # allow idle reads longer than the route's 25-second heartbeat.
    location /api/ticket/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 60s;
    }

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

The staging template sets `TRUSTED_PROXY_IP_HEADER="x-forwarded-for"` and
`TRUSTED_PROXY_HOPS="1"`. Yuyu takes the client address for rate limiting from
the **last** entry of that header, the one this Nginx wrote (`lib/clientIp.ts`).
The block above overwrites the header with `$remote_addr`; appending with
`$proxy_add_x_forwarded_for` is equally safe, because entries a client sent in
front are ignored. `TRUSTED_PROXY_IP_HEADER="x-real-ip"` works as well, since
the block sets it from `$remote_addr`. If a CDN or a second proxy sits in front
of Nginx, follow
[Client address behind proxies](CONFIGURATION.md#client-address-behind-proxies):
with the default settings every visitor would share the CDN's address. Nginx
already answers `TRACE` with `405`.

Without the `/api/ticket/` location, Nginx buffers the live ticket stream and an
attendee's ticket only tears at its 15-second status check.

Validate and reload any Nginx change:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

## Subsequent deployments

Take a database backup before migrations, then pull, build, migrate, and
recreate the application:

```bash
cd /opt/yuyu-staging/app
git pull --ff-only
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml build app migrate
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml run --rm migrate
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml up -d app
docker compose --env-file .env.staging --env-file .env.staging.services -f compose.staging.yml ps
```

### Moving an existing staging host to the split environment files

Hosts set up before the second environment file need these steps once, after
`git pull` and before the next `up`:

1. Create `.env.staging.services` from `.env.staging.services.example` and
   `chmod 600` it. Move `POSTGRES_PASSWORD`, `REDIS_PASSWORD`,
   `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` into it from `.env.staging`
   (same values), and remove them, `DATABASE_URL` and `REDIS_URL` from
   `.env.staging`.
2. Add a new `POSTGRES_APP_PASSWORD`, the Mailpit `MAILPIT_UI_USER` and
   `MAILPIT_UI_PASSWORD`, and `NEXT_BUILD_ACTION_SALT`. For the salt, reusing
   the old `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` value keeps today's action ids
   (no reload needed), but then give the app a new runtime key in
   `.env.staging`, since the app refuses the two being equal and the old value
   is in earlier images; or generate a new salt and reload open pages once.
3. Run `build app migrate`, then `up -d app` as above. `postgres-roles`
   creates `yuyu_app` in the existing database and grants it the existing
   tables; the app then signs in as that role.
4. Recreate Redis and Mailpit so they pick up the new start-up:
   `up -d --force-recreate redis mailpit`.
