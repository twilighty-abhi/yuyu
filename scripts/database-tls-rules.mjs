/**
 * What the production checks accept as TLS settings in DATABASE_URL. One
 * implementation, used by the preflight (scripts/check-production-env.mjs) and
 * the server startup check (lib/env.ts).
 *
 * The rules follow the driver the application really uses, Prisma's query
 * engine, not libpq:
 *
 * - `sslmode` knows only `disable`, `prefer` (the default) and `require`. Any
 *   other value, including `verify-ca` and `verify-full`, is treated as
 *   `prefer`: TLS if the server offers it, plaintext otherwise.
 * - The server certificate and host name are checked only with
 *   `sslaccept=strict`. The default, `accept_invalid_certs`, accepts any
 *   certificate, also with `sslmode=require`.
 * - `sslcert=<file>` is the certificate authority to trust (libpq calls that
 *   `sslrootcert`). Without it the system trust store is used.
 *
 * Source: prisma-engines 6.19.3, quaint/src/connector/postgres/url.rs.
 */

const STRICT_HINT = "sslmode=require&sslaccept=strict (add sslcert=<CA file> for a private certificate authority)";

/** A loopback host, including `[::1]` (how URL spells IPv6) and a trailing-dot `localhost.`. */
export function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** URL parameters that decide where and how securely the connection goes. */
export const TLS_PARAMETERS = ["sslmode", "sslaccept", "sslcert", "sslrootcert", "host"];

/**
 * Parameters that appear more than once. These checks read the first copy
 * (`URLSearchParams.get`), but Prisma's parser lets the last one win, so a
 * repeated parameter could pass here while the engine connects differently.
 * Such a URL is refused rather than interpreted.
 *
 * @param {URL} url
 * @returns {string[]}
 */
export function repeatedTlsParameters(url) {
  return TLS_PARAMETERS.filter((name) => url.searchParams.getAll(name).length > 1);
}

/** Prisma selects a Unix socket with `?host=/directory`; PostgreSQL has no TLS on a socket. */
export function usesUnixSocket(url) {
  return (url.searchParams.get("host") ?? "").startsWith("/");
}

/**
 * Judge the TLS settings of a production DATABASE_URL.
 *
 * - A Unix socket needs no TLS: the connection never leaves the host.
 * - Every TCP connection must use `sslmode=require`.
 * - A TCP connection to another host must also verify the server with
 *   `sslaccept=strict`. Loopback is exempt from verification only: nothing on
 *   the network can stand between the application and a server on the same host.
 * - `allowUnverified` (DATABASE_TLS_ALLOW_UNVERIFIED=1) is the operator's
 *   explicit decision to run encrypted but unverified, for a provider whose
 *   certificate cannot be verified. It is reported as a warning, never silently.
 *
 * Messages never contain the URL.
 *
 * @param {string} databaseUrl
 * @param {{ allowUnverified?: boolean }} [options]
 * @returns {{ error: string | null, warning: string | null }}
 */
export function databaseTlsStatus(databaseUrl, { allowUnverified = false } = {}) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    return { error: "DATABASE_URL must be a valid PostgreSQL URL.", warning: null };
  }
  const repeated = repeatedTlsParameters(url);
  if (repeated.length > 0) {
    return { error: `DATABASE_URL repeats ${repeated.join(", ")}. Give each connection parameter once: Prisma uses the last copy, so a repeated one can silently weaken the connection.`, warning: null };
  }
  if (usesUnixSocket(url)) return { error: null, warning: null };

  const sslMode = url.searchParams.get("sslmode") ?? "";
  if (sslMode === "verify-ca" || sslMode === "verify-full") {
    return {
      error: `DATABASE_URL uses sslmode=${sslMode}, which the Prisma driver does not implement: it falls back to opportunistic TLS, so the connection can be unencrypted and the server certificate is never checked. Use ${STRICT_HINT}.`,
      warning: null,
    };
  }
  if (sslMode !== "require") {
    return { error: `DATABASE_URL must require TLS: use ${STRICT_HINT}.`, warning: null };
  }
  if (isLoopbackHost(url.hostname) || url.searchParams.get("sslaccept") === "strict") return { error: null, warning: null };
  if (allowUnverified) {
    return {
      error: null,
      warning: "Warning: DATABASE_TLS_ALLOW_UNVERIFIED=1. The database connection is encrypted, but the server certificate is not verified, so whoever can intercept traffic between the application and the database can impersonate the database. Use sslaccept=strict when the provider's certificate can be verified.",
    };
  }
  return {
    error: `DATABASE_URL encrypts the connection but does not verify the database server: Prisma checks the certificate only with sslaccept=strict. Use ${STRICT_HINT}. If the provider's certificate cannot be verified, set DATABASE_TLS_ALLOW_UNVERIFIED=1 to accept that risk explicitly.`,
    warning: null,
  };
}

/**
 * The libpq environment (pg_dump, pg_restore, psql) that matches a URL written
 * for Prisma, so the backup tools verify the server exactly when the
 * application does. Returns only the TLS variables.
 *
 * - `sslaccept=strict` becomes `PGSSLMODE=verify-full`.
 * - In strict mode Prisma's `sslcert` (a CA file) becomes `PGSSLROOTCERT`. An
 *   explicit libpq `sslrootcert` wins. With neither, `system` selects the
 *   system trust store, as Prisma does (PostgreSQL client 16 or newer).
 * - Otherwise `sslmode` is passed through; libpq does honour `verify-ca` and
 *   `verify-full`.
 *
 * @param {URL} url
 * @returns {Record<string, string>}
 */
export function libpqTlsEnvironment(url) {
  const repeated = repeatedTlsParameters(url);
  if (repeated.length > 0) throw new Error(`DATABASE_URL repeats ${repeated.join(", ")}; give each connection parameter once.`);
  const sslMode = url.searchParams.get("sslmode");
  // libpq rejects an empty PGSSLMODE; without sslmode its own default applies.
  if (url.searchParams.get("sslaccept") !== "strict") return sslMode ? { PGSSLMODE: sslMode } : {};
  return {
    PGSSLMODE: "verify-full",
    PGSSLROOTCERT: url.searchParams.get("sslrootcert") || url.searchParams.get("sslcert") || "system",
  };
}
