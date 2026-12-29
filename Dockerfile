# syntax=docker/dockerfile:1
# The base image is pinned by digest, so every build starts from the same
# bytes until someone changes this file. Docker ignores the tag once a digest
# is present; it stays in the line so that people and Dependabot can see which
# tag the digest belongs to.
#   node:22-alpine as published on 2026-12-16, multi-platform
#   index (linux/amd64 and linux/arm64 among others).
# The four FROM lines must name the same digest; update them together.
# Stage 1: Install dependencies
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json .npmrc ./
# `npm ci` runs the Prisma postinstall hook, which needs the schema available.
COPY prisma/schema.prisma ./prisma/schema.prisma
RUN npm ci

# Production dependencies only, for the migration image. The Prisma CLI is a
# production dependency (package.json) because this image runs it against the
# production database. Everything installed here is what `npm audit --omit=dev`
# checks in CI; lint, test and build tooling is left out. `--omit=optional`
# also leaves out packages that are only optional peers of production
# packages (TypeScript for Prisma, Playwright for Next.js) and the platform
# binaries of sharp and Next.js, none of which this image runs.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS migrator-deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json .npmrc ./
# `npm ci` runs the Prisma postinstall hook, which needs the schema available.
COPY prisma/schema.prisma ./prisma/schema.prisma
RUN npm ci --omit=dev --omit=optional

# A small, purpose-built target for CI/CD or Helm pre-upgrade migration Jobs.
# Build and publish this target separately from the application runtime image.
FROM migrator-deps AS migrator
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/twilighty-abhi/yuyu"
WORKDIR /app
# The AGPL text travels with every published image.
COPY LICENSE ./LICENSE
COPY prisma ./prisma
# Post-migration checks that need only Prisma and the runtime environment:
# `node scripts/verify-production-schema.mjs` (schema contract) and
# `node scripts/check-instance-secrets.mjs` (MFA_ENCRYPTION_KEY can decrypt the
# Super admin -> Settings secrets already in the database), and the one-off
# `node scripts/clear-invalid-upload-urls.mjs` (docs/PRODUCTION_RELEASE.md).
COPY scripts/verify-production-schema.mjs scripts/check-instance-secrets.mjs scripts/clear-invalid-upload-urls.mjs ./scripts/
# The migration image only reads /app and connects to the database, so it does
# not need root. 1000:1000 is the `node` user that the official Node image
# ships, with /home/node as its home. The ids are numeric so that Kubernetes
# `runAsNonRoot: true` can verify them without a `runAsUser` override.
USER 1000:1000
CMD ["npx", "prisma", "migrate", "deploy"]

# Stage 2: Rebuild the source code
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
ARG NEXT_PUBLIC_BASE_URL
ENV NEXT_PUBLIC_BASE_URL=$NEXT_PUBLIC_BASE_URL
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1

RUN npx prisma generate
# The build's type check needs more than the default Node heap, which is about
# 2 GB on a builder with little free memory. 4096 MB matches CI; lower or raise
# it with --build-arg NODE_BUILD_HEAP_MB=... to fit the build machine. The
# setting applies to this step only and does not reach the runtime image.
ARG NODE_BUILD_HEAP_MB=4096
# The build gets a stable, build-only value as NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,
# from the BuildKit secret `next_build_action_salt` (one value for every build
# and platform of an instance, never the runtime key). Next.js uses it to derive
# the Server Action ids, so ids stay the same across releases and architectures
# and pages that are already open (check-in desks) keep working through a
# rolling update. It ends up in the server reference manifest; the running
# server encrypts with NEXT_SERVER_ACTIONS_ENCRYPTION_KEY from its own
# environment, which Next.js reads first, and lib/env.ts refuses to start when
# the two are equal. So the image never holds the runtime key.
RUN --mount=type=secret,id=next_build_action_salt,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,required=true \
    test -n "$NEXT_SERVER_ACTIONS_ENCRYPTION_KEY" && \
    NODE_OPTIONS="--max-old-space-size=${NODE_BUILD_HEAP_MB}" npm run build

# Stage 3: Production runner
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runner
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/twilighty-abhi/yuyu"
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# libuv's thread pool (default 4) runs sharp, bcrypt, zlib, DNS lookups and
# file I/O. Image rendering for tickets and certificates would otherwise starve
# the rest; 16 keeps headroom without oversubscribing a 2-CPU pod.
ENV UV_THREADPOOL_SIZE=16

# Sharp renders ticket and certificate SVGs on the server. Alpine has no
# system fonts by default, which otherwise turns every text glyph into a box.
RUN apk add --no-cache font-dejavu && fc-cache -f

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# The application files belong to root and are only readable by the runtime
# user, so a compromised server process cannot rewrite server.js, its chunks
# or the static assets. The one directory Next.js writes at runtime, its fetch
# and image cache, is created below and owned by `nextjs`.
COPY --from=builder /app/public ./public

# Leverage Next.js standalone tracing
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/prisma ./prisma
# The AGPL text travels with every published image.
COPY LICENSE ./LICENSE

# Next's standalone trace may include dotenv files when a build is performed
# from a developer checkout. Secrets belong only in the runtime environment.
# Regenerated prerender output (metadata routes) is not cached on disk: with
# /app/.next/server read-only, Next.js logs "Failed to update prerender cache"
# and serves the fresh result, as it does under Helm's read-only root.
# COPY keeps root as the owner and the builder's 644/755 modes, so nothing
# here is writable by `nextjs` except .next/cache. (A recursive chown would
# copy every file into a new layer and double the image.)
# The marker tells the startup check (lib/env.ts) that this build's stored
# Server Action value is the build-only salt, so the runtime key must differ.
# A plain `npm run build` outside Docker leaves no marker and is not checked.
RUN rm -f .env .env.local .env.production .env.development && \
    mkdir -p .next/cache && chown nextjs:nodejs .next/cache && chmod 0750 .next/cache && \
    printf 'next_build_action_salt\n' > .next/BUILD_ACTION_SALT

# The commit this image was built from, shown to operators on the authenticated
# readiness probe and under Super admin -> Monitoring (lib/buildInfo.ts). The
# workflows pass it; for a manual build add --build-arg YUYU_BUILD_SHA="$(git rev-parse HEAD)".
ARG YUYU_BUILD_SHA=""
ENV YUYU_BUILD_SHA=$YUYU_BUILD_SHA

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
