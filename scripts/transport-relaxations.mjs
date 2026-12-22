/**
 * The two ways a production server may run without the transport checks, in
 * one place, used by the server (lib/env.ts, lib/email/transporter.ts) and by
 * the preflight (scripts/check-production-env.mjs).
 *
 * 1. Insecure test mode: `CI=true` with `ALLOW_INSECURE_PRODUCTION_TESTS=1`.
 *    Everything is off: HTTPS origins, database, Redis, S3 and SMTP TLS; it
 *    also arms `WEBHOOKS_ALLOW_PRIVATE_TARGETS` and the in-memory rate limiter.
 *    For automated tests of a production build, never for a server people use.
 *
 * 2. Plaintext to local services: `ALLOW_PLAINTEXT_LOCAL_SERVICES=1`. Only
 *    PostgreSQL, Redis, the S3 endpoint and SMTP may skip TLS, and only when
 *    their host is on the same machine or the same container network (see
 *    `isLocalServiceHost`). Everything else stays enforced. This is what a
 *    single-host Docker Compose stack such as compose.staging.yml needs.
 */

export function insecureTestModeEnabled(env = process.env) {
  return env.CI === "true" && env.ALLOW_INSECURE_PRODUCTION_TESTS === "1";
}

export function plaintextLocalServicesEnabled(env = process.env) {
  return env.ALLOW_PLAINTEXT_LOCAL_SERVICES === "1";
}

/**
 * A loopback address, or a single-label host name such as `postgres`, `redis`
 * or `minio`: the name of a service on the same Docker Compose or cluster
 * network, which public DNS cannot resolve. A name must start with a letter,
 * so numeric address spellings that resolvers accept (`2130706433`,
 * `0x7f000001`) never count as local. Dotted names and all other IP addresses
 * are remote.
 *
 * @param {string} hostname as returned by `new URL(...).hostname`
 */
export function isLocalServiceHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host === "[::1]" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host)) return true;
  return /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
}

/**
 * May a connection to this backing-service host skip TLS?
 *
 * @param {string} hostname
 * @param {Record<string, string | undefined>} [env]
 */
export function plaintextAllowedFor(hostname, env = process.env) {
  return insecureTestModeEnabled(env) || (plaintextLocalServicesEnabled(env) && isLocalServiceHost(hostname));
}

/**
 * What to print when a relaxation is active, or null. `loud` is true for
 * insecure test mode outside a GitHub Actions runner, the case of a deployed
 * server that was started from a test or staging configuration.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ loud: boolean, text: string } | null}
 */
export function relaxedTransportNotice(env = process.env) {
  if (insecureTestModeEnabled(env)) {
    const onCiRunner = env.GITHUB_ACTIONS === "true";
    return {
      loud: !onCiRunner,
      text: [
        "[security] Insecure test mode is ON (CI=true with ALLOW_INSECURE_PRODUCTION_TESTS=1): this production server does not enforce transport security.",
        "HTTPS origins and TLS for PostgreSQL, Redis, S3 and SMTP are not required, and WEBHOOKS_ALLOW_PRIVATE_TARGETS and the in-memory rate limiter can be switched on.",
        onCiRunner
          ? "This is expected in an automated test of a production build."
          : "This mode exists only for automated tests of a production build. If people can reach this server, remove both variables and restart. A single-host Docker Compose stack needs ALLOW_PLAINTEXT_LOCAL_SERVICES=1 instead.",
      ].join("\n"),
    };
  }
  if (plaintextLocalServicesEnabled(env)) {
    return {
      loud: false,
      text: "[security] ALLOW_PLAINTEXT_LOCAL_SERVICES=1: PostgreSQL, Redis, S3 and SMTP may be used without TLS when their host is a loopback address or a single-label service name on the same container network. For a single-host staging stack only; remove it when the services are on other machines.",
    };
  }
  return null;
}
