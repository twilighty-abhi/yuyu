import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateRuntimeEnvironment } from "@/lib/env";
import { databaseTlsStatus, libpqTlsEnvironment } from "../../scripts/database-tls-rules.mjs";

const backup = await import("../../scripts/db-backup-lib.mjs");
const script = path.join(process.cwd(), "scripts/check-production-env.mjs");
const generated = () => randomBytes(32).toString("base64");
const databasePassword = "pw-kept-out-of-messages";
const databaseUrl = (query: string, host = "db.example.test") => `postgresql://yuyu:${databasePassword}@${host}:5432/yuyu${query}`;

/** A complete production environment; only DATABASE_URL varies per case. */
const environment: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  NODE_ENV: "production",
  AUTH_SECRET: generated(), CRON_SECRET: generated(), HEALTHCHECK_SECRET: generated(),
  NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: generated(), MFA_ENCRYPTION_KEY: generated(),
  AUTH_URL: "https://events.example.test", NEXT_PUBLIC_BASE_URL: "https://events.example.test",
  REDIS_URL: "rediss://redis.example.test", TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  S3_BUCKET: "private-assets", S3_REGION: "us-east-1",
};
const switches = ["DATABASE_TLS_ALLOW_UNVERIFIED", "CI", "ALLOW_INSECURE_PRODUCTION_TESTS", "GITHUB_ACTIONS", "ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY"];
const original = { ...process.env };

beforeEach(() => {
  Object.assign(process.env, environment);
  for (const name of switches) delete process.env[name];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
  Object.assign(process.env, original);
});

function preflight(extra: Record<string, string>) {
  return spawnSync(process.execPath, [script, "--allow-insecure-test-mode"], { env: { ...environment, NODE_ENV: "production", ...extra }, encoding: "utf8" });
}

function startup(extra: Record<string, string>) {
  Object.assign(process.env, extra);
  try {
    validateRuntimeEnvironment();
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    for (const name of switches) delete process.env[name];
  }
}

describe("database TLS rules follow what Prisma does with the URL", () => {
  it("accepts required TLS with certificate verification", () => {
    expect(databaseTlsStatus(databaseUrl("?sslmode=require&sslaccept=strict"))).toEqual({ error: null, warning: null });
    expect(databaseTlsStatus(databaseUrl("?sslmode=require&sslaccept=strict&sslcert=/etc/yuyu/db-ca.pem")).error).toBeNull();
  });

  it("rejects the libpq-only modes that Prisma turns into opportunistic TLS", () => {
    for (const mode of ["verify-ca", "verify-full"]) {
      const status = databaseTlsStatus(databaseUrl(`?sslmode=${mode}`));
      expect(status.error, mode).toMatch(/Prisma driver does not implement/);
      expect(status.error, mode).toContain("sslmode=require&sslaccept=strict");
      // The explicit opt-out is about verification, not about encryption.
      expect(databaseTlsStatus(databaseUrl(`?sslmode=${mode}`), { allowUnverified: true }).error, mode).toMatch(/does not implement/);
      // Even on loopback the value does not mean what it says.
      expect(databaseTlsStatus(databaseUrl(`?sslmode=${mode}`, "127.0.0.1")).error, mode).toMatch(/does not implement/);
    }
  });

  it("rejects a connection that may be unencrypted", () => {
    for (const query of ["", "?sslmode=disable", "?sslmode=prefer", "?sslmode=allow", "?sslaccept=strict"]) {
      expect(databaseTlsStatus(databaseUrl(query)).error, query).toMatch(/DATABASE_URL must require TLS/);
      expect(databaseTlsStatus(databaseUrl(query), { allowUnverified: true }).error, query).toMatch(/must require TLS/);
    }
    expect(databaseTlsStatus("not a url").error).toMatch(/valid PostgreSQL URL/);
  });

  it("rejects encryption without certificate verification unless the operator accepts it explicitly", () => {
    for (const query of ["?sslmode=require", "?sslmode=require&sslaccept=accept_invalid_certs"]) {
      const refused = databaseTlsStatus(databaseUrl(query));
      expect(refused.error, query).toMatch(/does not verify the database server/);
      expect(refused.error, query).toContain("DATABASE_TLS_ALLOW_UNVERIFIED=1");
      const accepted = databaseTlsStatus(databaseUrl(query), { allowUnverified: true });
      expect(accepted.error, query).toBeNull();
      expect(accepted.warning, query).toMatch(/server certificate is not verified/);
    }
  });

  it("does not ask a loopback server or a Unix socket for a verified certificate", () => {
    for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "[::1]", "LOCALHOST", "localhost."]) {
      expect(databaseTlsStatus(databaseUrl("?sslmode=require", host)), host).toEqual({ error: null, warning: null });
      // Loopback is exempt from verification only; TLS is still required on TCP, as before.
      expect(databaseTlsStatus(databaseUrl("", host)).error, host).toMatch(/must require TLS/);
    }
    expect(databaseTlsStatus(databaseUrl("?host=/var/run/postgresql", "localhost"))).toEqual({ error: null, warning: null });
    // A host that only starts like loopback is remote.
    expect(databaseTlsStatus(databaseUrl("?sslmode=require", "localhost.example.test")).error).toMatch(/does not verify/);
    expect(databaseTlsStatus(databaseUrl("?sslmode=require", "127.0.0.1.example.test")).error).toMatch(/does not verify/);
  });

  it("never puts the URL or its password in a message", () => {
    for (const query of ["", "?sslmode=verify-full", "?sslmode=require"]) {
      const { error, warning } = databaseTlsStatus(databaseUrl(query), { allowUnverified: query === "?sslmode=require" });
      expect(`${error} ${warning}`).not.toContain(databasePassword);
      expect(`${error} ${warning}`).not.toContain("db.example.test");
    }
  });
});

describe("the preflight and the startup check agree on DATABASE_URL", () => {
  const cases: Array<{ query: string; host?: string; extra?: Record<string, string>; accepted: boolean }> = [
    { query: "?sslmode=require&sslaccept=strict", accepted: true },
    { query: "?sslmode=require&sslaccept=strict&sslcert=/etc/yuyu/db-ca.pem", accepted: true },
    { query: "?sslmode=verify-full", accepted: false },
    { query: "?sslmode=verify-ca", accepted: false },
    { query: "?sslmode=require", accepted: false },
    { query: "?sslmode=require&sslaccept=accept_invalid_certs", accepted: false },
    { query: "?sslmode=disable", accepted: false },
    { query: "", accepted: false },
    { query: "?sslmode=require", extra: { DATABASE_TLS_ALLOW_UNVERIFIED: "1" }, accepted: true },
    { query: "?sslmode=require", extra: { DATABASE_TLS_ALLOW_UNVERIFIED: "0" }, accepted: false },
    { query: "?sslmode=verify-full", extra: { DATABASE_TLS_ALLOW_UNVERIFIED: "1" }, accepted: false },
    { query: "", extra: { DATABASE_TLS_ALLOW_UNVERIFIED: "1" }, accepted: false },
    { query: "?sslmode=require", host: "127.0.0.1", accepted: true },
    { query: "", host: "127.0.0.1", accepted: false },
    { query: "?host=/var/run/postgresql", host: "localhost", accepted: true },
    { query: "", extra: { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true" }, accepted: true },
  ];

  it.each(cases)("$query $host $extra -> accepted: $accepted", ({ query, host, extra = {}, accepted }) => {
    const variables = { DATABASE_URL: databaseUrl(query, host), ...extra };
    const startupError = startup(variables);
    const result = preflight(variables);
    expect(startupError === null, `startup: ${startupError}`).toBe(accepted);
    expect(result.status === 0, `preflight: ${result.stderr}`).toBe(accepted);
    expect(`${startupError} ${result.stderr} ${result.stdout}`).not.toContain(databasePassword);
  });

  it("refuses a URL that repeats a connection parameter, because Prisma uses the last copy", () => {
    const repeated = [
      "?sslmode=require&sslaccept=strict&sslaccept=accept_invalid_certs",
      "?sslmode=require&sslmode=prefer&sslaccept=strict",
      "?host=/var/run/postgresql&host=db.example.test&sslmode=require",
      "?sslmode=require&sslaccept=strict&sslcert=/a.pem&sslcert=/b.pem",
    ];
    for (const query of repeated) {
      const variables = { DATABASE_URL: databaseUrl(query) };
      expect(databaseTlsStatus(variables.DATABASE_URL).error, query).toMatch(/repeats/);
      expect(databaseTlsStatus(variables.DATABASE_URL, { allowUnverified: true }).error, query).toMatch(/repeats/);
      expect(startup(variables), query).toMatch(/repeats/);
      const result = preflight(variables);
      expect(result.status, query).toBe(1);
      expect(result.stderr, query).toMatch(/repeats/);
      expect(() => libpqTlsEnvironment(new URL(variables.DATABASE_URL)), query).toThrow(/repeats/);
    }
  });

  it("explains the Prisma spelling when an operator picked verify-full", () => {
    const variables = { DATABASE_URL: databaseUrl("?sslmode=verify-full") };
    expect(startup(variables)).toMatch(/sslmode=verify-full, which the Prisma driver does not implement/);
    expect(preflight(variables).stderr).toMatch(/Use sslmode=require&sslaccept=strict/);
  });

  it("says so on every start and every preflight when verification is switched off", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const variables = { DATABASE_URL: databaseUrl("?sslmode=require"), DATABASE_TLS_ALLOW_UNVERIFIED: "1" };
    expect(startup(variables)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/DATABASE_TLS_ALLOW_UNVERIFIED=1.*not verified/));
    const result = preflight(variables);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/DATABASE_TLS_ALLOW_UNVERIFIED=1.*not verified/);
    warn.mockClear();
    expect(startup({ DATABASE_URL: databaseUrl("?sslmode=require&sslaccept=strict") })).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("backup tools verify the server when the application does", () => {
  it("translates Prisma's strict mode and CA file into libpq settings", () => {
    expect(libpqTlsEnvironment(new URL(databaseUrl("?sslmode=require&sslaccept=strict&sslcert=/etc/yuyu/db-ca.pem")))).toEqual({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "/etc/yuyu/db-ca.pem" });
    expect(libpqTlsEnvironment(new URL(databaseUrl("?sslmode=require&sslaccept=strict")))).toEqual({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" });
    expect(libpqTlsEnvironment(new URL(databaseUrl("?sslmode=require&sslaccept=strict&sslcert=/a.pem&sslrootcert=/b.pem")))).toEqual({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "/b.pem" });
    // Without strict mode the libpq meaning of the URL is kept.
    expect(libpqTlsEnvironment(new URL(databaseUrl("?sslmode=require")))).toEqual({ PGSSLMODE: "require" });
    expect(libpqTlsEnvironment(new URL(databaseUrl("?sslmode=verify-full")))).toEqual({ PGSSLMODE: "verify-full" });
    // No sslmode (Unix socket, staging): leave PGSSLMODE unset, libpq rejects an empty value.
    expect(libpqTlsEnvironment(new URL(databaseUrl("")))).toEqual({});
  });

  it("gives pg_dump and psql the translated settings", async () => {
    await mkdir(backup.backupDirectory, { recursive: true });
    const strict = await backup.createDatabaseEnvironment(backup.databaseDetails(databaseUrl("?sslmode=require&sslaccept=strict&sslcert=/etc/yuyu/db-ca.pem")));
    try {
      expect(strict.environment.PGSSLMODE).toBe("verify-full");
      expect(strict.environment.PGSSLROOTCERT).toBe("/etc/yuyu/db-ca.pem");
      // Prisma's sslcert is a CA file, not a libpq client certificate.
      expect(strict.environment.PGSSLCERT).toBeUndefined();
    } finally {
      await strict.dispose();
    }
    const plain = await backup.createDatabaseEnvironment(backup.databaseDetails(databaseUrl("?sslmode=require&sslrootcert=/b.pem&sslcert=/client.pem")));
    try {
      expect(plain.environment.PGSSLMODE).toBe("require");
      expect(plain.environment.PGSSLROOTCERT).toBe("/b.pem");
      expect(plain.environment.PGSSLCERT).toBe("/client.pem");
    } finally {
      await plain.dispose();
    }
  });
});
