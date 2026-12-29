# Build and publish to Docker Hub

[Documentation index](README.md) · [Docker deployment](DEPLOYMENT_DOCKER.md)

The `Publish Docker Hub images` workflow runs after `Quality gate` succeeds
for a push to `main`. It checks out that exact tested commit and publishes
both `yuyu` and `yuyu-migrator` for Linux x86-64 and ARM64. Pull requests never
publish. The workflow builds and pushes images; it does not contact the server
or apply database migrations.

> **Paused.** Automatic publishing is switched off until the first image
> release: the `workflow_run` trigger in `.github/workflows/publish-images.yml`
> is commented out, so nothing runs after `Quality gate`. To turn it back on,
> finish the setup below, then uncomment that trigger and remove
> `workflow_dispatch:`. Until then, build the images from source
> ([Docker deployment](DEPLOYMENT_DOCKER.md)).

## One-time setup

1. In Docker Hub, create repositories named `yuyu` and `yuyu-migrator` under
   the same account or organisation. The images contain no instance secret
   (the Server Actions key is read at runtime, see below), but the application
   image has your production hostname compiled in; keep the repositories
   private unless you mean to publish them.
2. Create a Docker Hub access token with **Read & Write** access to these
   repositories. Use a separate read-only token on the deployment server.
3. In the GitHub repository, open **Settings → Secrets and variables → Actions**.
   Add the following repository variables and secrets. Do not put credentials
   in workflow files or paste them into a conversation.

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `DOCKERHUB_USERNAME` | Docker Hub login that owns the token |
| Variable | `DOCKERHUB_NAMESPACE` | Account or organisation owning both repositories |
| Variable | `NEXT_PUBLIC_BASE_URL` | Production HTTPS origin, e.g. `https://events.example.com`, without a trailing slash |
| Secret | `DOCKERHUB_TOKEN` | Docker Hub token with permission to push both repositories |
| Secret | `NEXT_BUILD_ACTION_SALT` | Build-only salt for the Server Action ids (`openssl rand -base64 32`), stable for the instance and never the runtime key |

`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` and `MFA_ENCRYPTION_KEY` belong only to
the deployment environment; the workflow does not read them. If an earlier
setup added a `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` secret to the GitHub
repository, the simplest move is to rename it to `NEXT_BUILD_ACTION_SALT`
(same value, so action ids stay the same) and give the servers a newly
generated runtime key; they refuse to start while the two are equal.

The production hostname is compiled into the image. The server's `AUTH_URL`
and `NEXT_PUBLIC_BASE_URL` must match it. After changing the hostname variable,
publish a new image. Production database, Redis, SMTP and S3 credentials stay
on the server; do not add them to this build workflow.

## Publish a release

1. Commit the workflow and Docker changes, then push or merge them into `main`.
   The publishing workflow must exist on the repository's default branch;
   this setup assumes that branch is `main`.
2. Watch **Actions → Quality gate**. All checks, including dependency audit,
   integration tests and production browser tests, must succeed. Resolve audit
   failures before publishing; the workflow does not bypass them.
3. Watch **Actions → Publish Docker Hub images**. After both pushes succeed,
   its summary lists the image tags and immutable digest references.

Both repositories receive the same tag:

```text
YOUR_NAMESPACE/yuyu:sha-COMMIT_SHA-RUN_ID-ATTEMPT
YOUR_NAMESPACE/yuyu-migrator:sha-COMMIT_SHA-RUN_ID-ATTEMPT
```

Each publishing attempt has a unique tag. No `latest` tag is created. Use the
digest references from the summary when configuring the eventual server
deployment. Treat the release as ready only after the entire publishing job
succeeds: if the second build fails, the first image may already exist.

To retry a failed publication, use GitHub Actions' **Re-run failed jobs**. To
rebuild after changing build settings, re-run a successful `Quality gate` run
originally triggered by a push to `main`; its completion triggers publication
again. Select the intended source commit when doing this.

## Server handoff

The server can later pull the two published images without Node.js or a source
checkout. Keep database migration execution as a separate release step before
replacing the application container. Besides `prisma migrate deploy` (its default
command), the `yuyu-migrator` image carries `scripts/verify-production-schema.mjs`
and `scripts/check-instance-secrets.mjs`, so the schema check and the
`MFA_ENCRYPTION_KEY` check can run from it with the production environment. Follow [Docker deployment](DEPLOYMENT_DOCKER.md)
for runtime configuration, migration ordering, readiness and rollback.

## Server Actions key

The image is built without `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`. Next.js
reads the key from the running server's environment before anything stored in
the build, so the key stays in the deployment environment and never enters an
image, a build cache or a registry. The build gets `NEXT_BUILD_ACTION_SALT`
instead, through a BuildKit secret mount, and uses it only to derive the
Server Action ids. Because it is the same for both platforms and every
release, an unchanged action keeps its id, and open pages keep working through
a rolling update. The salt is stored in the image; it is not a runtime secret.
See [Docker deployment](DEPLOYMENT_DOCKER.md#build-immutable-images) for
rotation and for images built before this change, which do contain the key.
