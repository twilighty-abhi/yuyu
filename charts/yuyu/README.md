# Yuyu Helm chart

Use this chart only on Kubernetes. For a single VPS or another container host
without Kubernetes, use the
[production Docker deployment guide](../../docs/DEPLOYMENT_DOCKER.md) instead.

## Images

Publish two images from the same commit and use immutable tags:

```bash
docker build --target migrator -t registry.example.com/yuyu-migrator:VERSION .
docker build --target runner \
  --secret id=next_build_action_salt,env=NEXT_BUILD_ACTION_SALT \
  --build-arg NEXT_PUBLIC_BASE_URL="$NEXT_PUBLIC_BASE_URL" \
  -t registry.example.com/yuyu:VERSION .
```

The application build takes `NEXT_BUILD_ACTION_SALT`, a stable build-only
value (`openssl rand -base64 32`, kept for the instance) that derives the
Server Action ids, so an unchanged action keeps its id across releases and
platforms and open pages keep working through the rolling update. The image
stores it. It is never the runtime key: `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`
belongs in the runtime Secret only, with one stable value for every pod; the
running server reads it before anything stored in the image, refuses to start
when it equals the stored salt, and the image does not contain it. To rotate
the runtime key, change it in the Secret and restart the Deployment (a rolling
restart is fine; open pages are not affected); no rebuild is needed. See
[Docker deployment](../../docs/DEPLOYMENT_DOCKER.md#build-immutable-images),
also for images built with the earlier `--secret id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`
step, which do contain the key and must stay private.

## Runtime secret

Create the namespace and a Kubernetes Secret outside Helm. It must include every production value required by `.env.example` / `npm run production:check`.

```bash
kubectl create namespace yuyu
kubectl -n yuyu create secret generic yuyu-runtime --from-env-file=/secure/path/yuyu.env
```

Use External Secrets or Sealed Secrets in a real production cluster; do not commit the secret manifest.

The Secret is loaded with `envFrom` into every application pod, so all of them receive the same values. In particular `MFA_ENCRYPTION_KEY` must stay identical across pods and stable across releases: it decrypts MFA seeds and the SMTP password, Google client secret, and alert webhook saved in Super admin → Settings. A pod with a different key still starts and passes probes, but email, Google sign-in, alerts, and MFA fail on it. When rotating the Secret, restart all pods together (`kubectl rollout restart`), because `envFrom` values are read only at pod start.

The migration Job does not get the whole Secret. It receives only the keys listed in `migration.secretKeys` (default: `DATABASE_URL`), plus `MFA_ENCRYPTION_KEY` when `migration.checkInstanceSecrets=true`; see [Migration Job settings](#migration-job-settings).

`EMAIL_FROM`, `SMTP_*`, and `AUTH_GOOGLE_*` are optional fallbacks. Settings saved in Super admin → Settings are stored in PostgreSQL and read on every send/sign-in, so they apply to all replicas immediately with no rollout; once SMTP is saved there, the environment SMTP values are ignored entirely. `AUTH_URL` and `NEXT_PUBLIC_BASE_URL` must be the same HTTPS origin as the ingress host, and `NEXT_PUBLIC_BASE_URL` is also baked into the image at build time. `ALLOWED_ACTION_ORIGINS` must be set both when the image is built and in this Secret: the build freezes Next's own check, and the proxy checks it again at runtime (see `docs/CONFIGURATION.md`).

## Install

Create a `values-production.yaml` outside source control:

```yaml
image:
  repository: registry.example.com/yuyu
  tag: "VERSION"
  # Or pin the exact image that was tested; the tag is then ignored:
  # digest: "sha256:..."
migration:
  image:
    repository: registry.example.com/yuyu-migrator
    tag: "VERSION"
    # digest: "sha256:..."
# Required since chart 0.3.0 (see "Network policy"): who may call Yuyu, and
# where PostgreSQL and Redis are.
networkPolicy:
  ingress:
    from:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: ingress-nginx
        podSelector:
          matchLabels:
            app.kubernetes.io/name: ingress-nginx
            app.kubernetes.io/component: controller
  egress:
    backingServices:
      to:
        - ipBlock:
            cidr: 10.20.0.0/24 # your database and Redis subnet
ingress:
  enabled: true
  className: nginx
  annotations:
    # Live ticket stream (/api/ticket/:token/events) must not be buffered.
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "60"
  hosts:
    - host: events.example.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: events-example-com-tls
      hosts: [events.example.com]
```

### Live ticket stream and ingress buffering

`GET /api/ticket/:token/events` is a long-lived `text/event-stream` that tears
an attendee's ticket the moment they are checked in. The route sends
`X-Accel-Buffering: no` and a comment heartbeat every 25 seconds, but the
ingress must not buffer the response and must allow idle reads of at least
30 seconds; otherwise the tear waits for the ticket's 15-second status check.
The chart's `ingress.annotations` default is empty, so add the controller's
equivalent of the ingress-nginx annotations above. They apply to every path on
the host, which is harmless for Yuyu's other responses; to scope them, serve
`/api/ticket/` from a separate Ingress object. Other controllers (Traefik, cloud
load balancers) need their own unbuffered-streaming and idle-timeout settings.

Validate and deploy:

```bash
helm lint charts/yuyu --values /secure/path/values-production.yaml
helm template yuyu charts/yuyu --namespace yuyu --values /secure/path/values-production.yaml > /dev/null
helm upgrade --install yuyu charts/yuyu --namespace yuyu --create-namespace --values /secure/path/values-production.yaml --wait --timeout 10m
```

The migration Job is a Helm pre-install/pre-upgrade hook that runs `prisma migrate deploy` (the same as `npm run db:deploy`). A failed migration blocks the application rollout.

Set `migration.checkInstanceSecrets=true` to also run `scripts/check-instance-secrets.mjs` in the Job after migrating; the release then fails before any pod rolls if `MFA_ENCRYPTION_KEY` cannot decrypt the secrets already saved in the panel. It needs a migrator image built from this repository's Dockerfile at this version or later.

## Migration Job settings

| Value | Default | Meaning |
| --- | --- | --- |
| `migration.existingSecret` | `""` | Secret the Job reads from. Empty means `existingSecret`. Point it at a Secret that holds only `DATABASE_URL` to keep the session, scheduler, SMTP and storage secrets away from the Job completely; that Secret can also carry the migrator-only `lock_timeout` URL option described in `docs/production-operations.md`. |
| `migration.secretKeys` | `[DATABASE_URL]` | Keys of that Secret passed to the Job as environment variables. `MFA_ENCRYPTION_KEY` is added when `checkInstanceSecrets` is true. A key that is missing from the Secret stops the Job with `CreateContainerConfigError`. |
| `migration.envFromSecret` | `false` | `true` loads the whole Secret with `envFrom`, as chart 0.1.0 did. |
| `migration.podSecurityContext`, `migration.securityContext` | non-root uid/gid 1000 (the migrator image's `node` user), `RuntimeDefault` seccomp, no privilege escalation, all capabilities dropped | Security context of the Job's pod and container. |
| `migration.readOnlyRootFilesystem.enabled`, `.writablePaths` | `true`; `/tmp` and `/home/node` (64Mi each) | Mounts the Job's root filesystem read-only. `npx prisma migrate deploy` and the check scripts write only npm's cache and logs and Prisma's cache under the home directory, and temporary files under `/tmp`; both are `emptyDir` volumes. |
| `migration.serviceAccount.create`, `.name` | `true`, `""` | The Job runs under its own ServiceAccount, `<release>-yuyu-migrate`, created as a pre-install/pre-upgrade hook just before the Job and deleted with it when the migration succeeds (after a failure both stay until the next attempt). No API token is mounted. `create=false` with an empty name goes back to the namespace's `default` account; `create=false` with a name uses an account you manage. If your cluster attaches image pull secrets to the `default` account, list them in `imagePullSecrets` or set `create=false`. |
| `migration.resources` | requests 100m / 256Mi, limits 1 CPU / 1Gi | The Job had no requests or limits before. Raise the memory limit if a migration is killed with `OOMKilled`. |
| `migration.ttlSecondsAfterFinished` | `86400` | Helm deletes the Job when it succeeds. A failed Job is kept this long for its log, then removed by Kubernetes. `null` keeps it. |

The Job's pod carries the labels `app.kubernetes.io/name: <name>-migrate` and `app.kubernetes.io/component: migration`, not the application's selector labels, so the Service, the PodDisruptionBudget and the autoscaler never count it as an application pod. It runs under its own ServiceAccount (`migration.serviceAccount`; the application's account does not exist yet when a pre-install hook runs) with no API token mounted.

## Pod hardening

All of these are values, so a cluster with other requirements can change them:

| Value | Default | Meaning |
| --- | --- | --- |
| `podSecurityContext` | `runAsNonRoot: true`, `runAsUser: 1001`, `runAsGroup: 1001`, `seccompProfile.type: RuntimeDefault` | Pod-level context of the application pods. 1001 is the `nextjs` user and `nodejs` group created in the Dockerfile's `runner` stage. |
| `securityContext` | `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]` | Container-level context of the application container. |
| `automountServiceAccountToken` | `false` | Yuyu never calls the Kubernetes API, so no token is mounted into application pods or the migration Job. |
| `serviceAccount.create`, `.name`, `.annotations` | `true`, `""`, `{}` | Application pods run under a ServiceAccount of their own. `create=false` with an empty name goes back to the namespace's `default` account. If your cluster attaches image pull secrets to the `default` account, list them in `imagePullSecrets` or keep `create=false`. |
| `readOnlyRootFilesystem.enabled` | `true` | Mounts the container's root filesystem read-only and adds the `emptyDir` volumes in `readOnlyRootFilesystem.writablePaths`. |
| `readOnlyRootFilesystem.writablePaths` | `/app/.next/cache` (1Gi), `/tmp` (256Mi) | Name, mount path and optional `sizeLimit` of each writable volume. |
| `resources` | requests 500m / 1Gi, limits 2 CPU / 4Gi | Add `ephemeral-storage` here if the cluster enforces it. |
| `image.digest`, `migration.image.digest` | `""` | `sha256:...` digest; when set the image is referenced as `repository@digest`. |
| `uvThreadpoolSize` | `"16"` | `UV_THREADPOOL_SIZE` for the application container (libuv threads for sharp, bcrypt, zlib and DNS). Empty leaves the image's own value. |

`readOnlyRootFilesystem` is on by default. The writable paths come from the Dockerfile and the Next.js server code: the application itself writes no files (uploads go to object storage); Next.js writes its fetch and image cache under `/app/.next/cache`; when one of the prerendered metadata routes (`/sitemap.xml`, `/robots.txt`, `/manifest.webmanifest`, `/icon.svg`, `/apple-icon.png`) is regenerated, Next.js also tries to store the result under `/app/.next/server/app`, which stays read-only, and then logs `Failed to update prerender cache` instead of failing the request. If a future release needs another writable path, add it to `writablePaths` (or set `enabled=false` while investigating). The volumes are `emptyDir`, so their content is lost when a pod restarts and counts against the pod's ephemeral storage.

## Client address and database pool

Two values in the runtime Secret depend on the cluster rather than on Yuyu:

- `TRUSTED_PROXY_IP_HEADER` names the header that carries the client address for rate limits (sign-in, sign-up, registration). It must be a header that the outermost proxy you trust **overwrites**; a header the client can set freely lets anyone choose a fresh rate-limit bucket for every request. ingress-nginx with its default settings overwrites `X-Real-IP` and `X-Forwarded-For` with the address it saw, so `x-real-ip` fits. With `use-forwarded-headers` or `compute-full-forwarded-for` enabled (common behind a cloud load balancer) it passes the client's values on, and the load balancer in front must overwrite them. Traefik keeps and appends to `X-Forwarded-For` for peers listed in `forwardedHeaders.trustedIPs`. Behind Cloudflare use `cf-connecting-ip` and accept origin traffic from Cloudflare only (Cloudflare Tunnel, a firewall limited to Cloudflare's ranges, or Authenticated Origin Pulls). After each deployment, check that repeated sign-in attempts with a changing, made-up `X-Forwarded-For` header still end in HTTP 429. See `docs/CONFIGURATION.md`.
- `DATABASE_URL` must verify the database server: `sslmode=require&sslaccept=strict` (the server refuses to start otherwise). Providers that sign with their own certificate authority (Amazon RDS, Google Cloud SQL, Azure and others publish a CA bundle) need that bundle as `sslcert`. Put the PEM file in a Secret, for example `kubectl -n yuyu create secret generic yuyu-db-ca --from-file=ca.pem=./rds-global-bundle.pem`, set `database.caSecret.name=yuyu-db-ca` (and `database.caSecret.key` if the key is not `ca.pem`), and append `&sslcert=/etc/yuyu/db-ca/ca.pem` to `DATABASE_URL`. The chart mounts the file read-only at that path in the application pods and the migration Job.
- `ALLOW_PLAINTEXT_LOCAL_SERVICES` must not be set in a cluster. It exists for a single-host Docker Compose stack, where a single-label host name such as `postgres` is a container on the same machine; in Kubernetes such a name is a Service whose pods may run on another node, and with a DNS search domain it can resolve to another machine.
- `DATABASE_URL` should size Prisma's connection pool per pod, for example `...?sslmode=require&sslaccept=strict&connection_limit=10&pool_timeout=20`. Without `connection_limit` each pod opens up to `2 × CPUs + 1` connections. Keep `replicas × connection_limit`, plus one connection for the migration Job, below the database's `max_connections` (minus what other clients use).

## Probes

The Deployment defines three probes (`templates/deployment.yaml`):

- startup and liveness: `GET /api/health`, dependency-free;
- readiness: an `exec` probe that calls `GET /api/health/db` on the pod with `Authorization: Bearer $HEALTHCHECK_SECRET`, so the runtime Secret must contain `HEALTHCHECK_SECRET`. A pod whose database check fails is taken out of the Service without being restarted.

## Replicas, Redis, and egress

With `autoscaling.enabled=true` the HPA owns the replica count (the Deployment omits `replicas`). Multiple replicas need the shared `REDIS_URL` (`rediss://`) for rate limiting and live ticket check-in; panel settings need nothing extra because each request reads them from the database. Every pod runs its own outbox worker (row claims make that safe) and posts operational alerts itself.

## Network policy

Since chart 0.3.0 the chart creates two NetworkPolicy objects by default (`networkPolicy.enabled=true`). Without them, any other pod in the cluster could call the application Service directly and bypass the ingress controller, and with it the client address the ingress sets for rate limits. They only have an effect when the cluster's network plugin enforces NetworkPolicy (Calico, Cilium, and most managed offerings with network policy switched on; plain flannel does not).

Two things depend on your cluster, so the chart **refuses to render** until each is stated or explicitly waived:

| Value | Meaning | Opt-out |
| --- | --- | --- |
| `networkPolicy.ingress.from` | NetworkPolicyPeer entries that may reach the application port: your ingress controller. | `networkPolicy.ingress.allowAllSources=true` (every source may call the application port) |
| `networkPolicy.egress.backingServices.to` | NetworkPolicyPeer entries for PostgreSQL and Redis. | `networkPolicy.egress.backingServices.allowAnyDestination=true` (the database and Redis ports to any address) |

An empty `from` is never rendered as "everyone" on its own; setting a list together with its opt-out is an error too. The switches must be real booleans (`true`, not `"true"`; a quoted `"false"` is refused rather than read as on), and every entry of `ingress.from`, `backingServices.to` and `egress.dnsTo` must set at least one of `podSelector`, `namespaceSelector` or `ipBlock`, or the chart does not render. `networkPolicy.enabled=false` creates no policy at all.

Ingress sources for common controllers (check the labels with `kubectl get pods -n <namespace> --show-labels`):

```yaml
# ingress-nginx
networkPolicy:
  ingress:
    from:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: ingress-nginx
        podSelector:
          matchLabels:
            app.kubernetes.io/name: ingress-nginx
            app.kubernetes.io/component: controller
```

```yaml
# Traefik. k3s runs its bundled Traefik in kube-system: use
# kubernetes.io/metadata.name: kube-system there.
networkPolicy:
  ingress:
    from:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: traefik
        podSelector:
          matchLabels:
            app.kubernetes.io/name: traefik
```

`namespaceSelector` and `podSelector` in one list item mean "these pods in that namespace"; written as two items they mean "either", which is much wider. `- namespaceSelector: {}` on its own is a valid peer and means every pod in every namespace: it is the opt-out by another spelling, so do not use it as a placeholder. A controller that runs with `hostNetwork`, or a cloud load balancer that sends traffic straight to pod addresses, is not matched by a pod selector: use an `ipBlock` with the node or load balancer range. If a monitoring system scrapes `GET /api/health` on the pod, add it as another peer.

Backing services:

```yaml
networkPolicy:
  egress:
    backingServices:
      to:
        # PostgreSQL and Redis in the cluster
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: databases
        # or managed services, by address
        - ipBlock:
            cidr: 10.20.0.0/24
```

What the two policies allow:

- **Application pods.** Ingress: TCP to the application port only, from `networkPolicy.ingress.from`. Egress:
  - DNS (UDP and TCP 53) when `networkPolicy.egress.allowDns` is true: to any address by default, including private and link-local ranges, or only to the peers in `networkPolicy.egress.dnsTo` (set it to the cluster resolver where you can; the install notes remind you while it is empty);
  - the TCP ports in `networkPolicy.egress.backingServices.ports` (default 5432 and 6379) to the `backingServices.to` peers;
  - when `networkPolicy.egress.public.enabled` is true, the TCP ports in `networkPolicy.egress.public.ports` (default 443, 8443, 465, 587) to `public.cidr` (`0.0.0.0/0`) minus `public.except` (default `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `198.18.0.0/15`, `240.0.0.0/4`). This covers object storage, Google sign-in, the alert webhook, organisation webhooks, web push, wallet passes and SMTP submission on public addresses, and keeps a misdirected request away from the cloud metadata address and from other services in a cluster whose ranges are inside that list. Add your cluster's pod, service and node CIDRs to `public.except` when they are outside these ranges (some clusters use other blocks); a control plane or node with a public address stays reachable on these ports like any other public host;
  - any further NetworkPolicyEgressRule entries in `networkPolicy.egress.rules` (default none).
- **Migration Job.** No ingress. Egress: DNS, the TCP ports in `networkPolicy.migrationEgress.ports` (default 5432) to the same `backingServices.to` peers, plus `networkPolicy.migrationEgress.rules` (default none). This policy is a Helm hook with a lower weight than the Job so that it exists before the Job starts; Helm therefore does not remove it on `helm uninstall`, and it also stays, still selecting the next migration Job's pod, when you later set `networkPolicy.enabled=false` or `migration.enabled=false`. In each of those cases delete it yourself: `kubectl -n <namespace> delete networkpolicy <release>-yuyu-migrate`.

Things the defaults do not cover; add a rule to `networkPolicy.egress.rules` (or change the value named) for each one you rely on:

- an S3 endpoint or SMTP relay inside the cluster or on a private address (for example MinIO on 9000);
- PostgreSQL or Redis on another port (`backingServices.ports`, `migrationEgress.ports`);
- SMTP on 25 or 2525 (`public.ports`);
- link-local credential endpoints such as EKS Pod Identity (169.254.170.23) or instance metadata, which are blocked on purpose;
- NodeLocal DNSCache when `dnsTo` is set (its link-local address needs an `ipBlock`);
- a dual-stack or IPv6 cluster (an IPv6 `ipBlock`; the public rule is IPv4 only).

Probes keep working: readiness is an `exec` probe inside the pod, and the HTTP startup and liveness probes come from the kubelet on the pod's own node, which most network plugins allow whatever the NetworkPolicy says (if yours does not, add the node range to `ingress.from`).

Render the result before you deploy and read it:

```bash
helm template yuyu charts/yuyu --namespace yuyu --values /secure/path/values-production.yaml --show-only templates/networkpolicy.yaml
```

`charts/yuyu/ci/` holds three small values files (stated peers, the opt-outs, policy disabled) that the repository's tests render.

### Upgrading to chart 0.3.1

The migration Job now runs with a read-only root filesystem and under its own
hook ServiceAccount instead of the namespace's `default` account. Nothing is
needed unless your cluster adds image pull secrets (or other settings) to the
`default` ServiceAccount: then list the pull secrets in `imagePullSecrets`, or
set `migration.serviceAccount.create=false` to keep `default`. A migrator image
that writes somewhere other than `/tmp` and its home directory (one built from
an older or changed Dockerfile) can be run as before with
`migration.readOnlyRootFilesystem.enabled=false`.

### Upgrading from chart 0.2.0

Chart 0.2.0 created no NetworkPolicy unless asked. On 0.3.0 `helm upgrade` stops with an error until your values file does one of these:

1. Recommended: set `networkPolicy.ingress.from` to your ingress controller and `networkPolicy.egress.backingServices.to` to your PostgreSQL and Redis peers, as above. If S3 or SMTP are on private addresses, add them to `networkPolicy.egress.rules` first, or uploads and email stop.
2. Keep a policy but waive a restriction: `networkPolicy.ingress.allowAllSources=true` and/or `networkPolicy.egress.backingServices.allowAnyDestination=true`.
3. Keep the old behaviour: `networkPolicy.enabled=false`. If an install or upgrade attempt already ran with the policy enabled (including one that failed at the migration Job), also run `kubectl -n <namespace> delete networkpolicy <release>-yuyu-migrate`: that policy is a Helm hook, is not removed when the policy is switched off, and would keep restricting the migration Job.

If you had already set `networkPolicy.enabled=true` on 0.2.0: `networkPolicy.egress.rules` and `networkPolicy.migrationEgress.rules` no longer hold the default rules. The database and Redis rule moved to `egress.backingServices` (and `migrationEgress.ports`), the public HTTPS and SMTP rule to `egress.public`, and a list of your own in `rules` is now added to those instead of replacing them. Remove entries you had copied from the old defaults, and set `backingServices.to`.

The failed render happens before anything is changed in the cluster. After the upgrade, check sign-in, an upload, a test email from Super admin → Settings, and `kubectl logs` of the migration Job.

### Paths that need no public route

`/api/internal/` (the scheduler trigger, `CRON_SECRET`) and `/api/health/db` (readiness, `HEALTHCHECK_SECRET`) are for callers inside your infrastructure. Both already answer 404 without their bearer secret, but as defence in depth do not route them through the public ingress: the readiness probe calls the pod directly, and a scheduler inside the cluster can call the Service once it is listed in `networkPolicy.ingress.from`. The chart's Ingress routes every path of the host to the application, so block the two prefixes at the controller or the proxy in front of it: for example a more specific Ingress path for `/api/internal/` and `/api/health/db` that points at a backend answering 404, a Traefik router with a higher priority, or a rule at the CDN or load balancer.

