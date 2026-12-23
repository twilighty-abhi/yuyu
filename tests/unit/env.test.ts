import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateRuntimeEnvironment } from "@/lib/env";

const original = { ...process.env };
/** What `openssl rand -base64 32` prints: a new value on every call. */
const generated = () => randomBytes(32).toString("base64");
const secrets = {
  AUTH_SECRET: generated(), CRON_SECRET: generated(), HEALTHCHECK_SECRET: generated(),
  NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: generated(), MFA_ENCRYPTION_KEY: generated(),
};

beforeEach(() => {
  Object.assign(process.env, {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:pass@db.example.test/yuyu?sslmode=require&sslaccept=strict",
    ...secrets, AUTH_URL: "https://events.example.test", NEXT_PUBLIC_BASE_URL: "https://events.example.test",
    REDIS_URL: "rediss://redis.example.test",
    EMAIL_FROM: "Yuyu <noreply@example.test>",
    SMTP_SERVICE: "test", SMTP_ALLOW_UNAUTHENTICATED: "1", TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    S3_BUCKET: "private-assets", S3_REGION: "us-east-1",
  });
  delete process.env.CI;
  delete process.env.ALLOW_INSECURE_PRODUCTION_TESTS;
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
  Object.assign(process.env, original);
});

describe("production environment validation", () => {
  it("accepts a complete TLS-protected configuration", () => expect(validateRuntimeEnvironment).not.toThrow());
  it("rejects plaintext database and public origins", () => {
    process.env.DATABASE_URL = "postgresql://user:pass@db.example.test/yuyu?sslmode=disable";
    expect(validateRuntimeEnvironment).toThrow(/DATABASE_URL must require TLS/);
    process.env.DATABASE_URL = "postgresql://user:pass@db.example.test/yuyu?sslmode=require&sslaccept=strict";
    process.env.AUTH_URL = "http://events.example.test";
    process.env.NEXT_PUBLIC_BASE_URL = "http://events.example.test";
    expect(validateRuntimeEnvironment).toThrow(/same HTTPS origin/);
  });
  it("rejects missing secrets and half-configured object credentials", () => {
    delete process.env.CRON_SECRET;
    expect(validateRuntimeEnvironment).toThrow(/CRON_SECRET/);
    process.env.CRON_SECRET = secrets.CRON_SECRET;
    process.env.S3_ACCESS_KEY_ID = "access";
    expect(validateRuntimeEnvironment).toThrow(/S3_SECRET_ACCESS_KEY/);
  });
  it("does not require SMTP or Google SSO environment values, which the super-admin panel can supply", () => {
    for (const name of ["EMAIL_FROM", "SMTP_SERVICE", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_ALLOW_UNAUTHENTICATED", "AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET"]) {
      delete process.env[name];
    }
    expect(validateRuntimeEnvironment).not.toThrow();
  });
  it("treats blank optional values copied from .env.example as unset", () => {
    Object.assign(process.env, {
      SMTP_SERVICE: "", SMTP_HOST: "", SMTP_USER: "", SMTP_PASSWORD: "", S3_ENDPOINT: "",
      S3_ACCESS_KEY_ID: "", S3_SECRET_ACCESS_KEY: "", BACKUP_LAST_SUCCESS_AT: "", AUTH_GOOGLE_ID: "",
    });
    expect(validateRuntimeEnvironment).not.toThrow();
  });
  it("still rejects a blank required value", () => {
    process.env.MFA_ENCRYPTION_KEY = "  ";
    expect(validateRuntimeEnvironment).toThrow(/MFA_ENCRYPTION_KEY/);
  });
  it("requires MFA_ENCRYPTION_KEY to be canonical base64 for exactly 32 bytes", () => {
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(16, 1).toString("base64");
    expect(validateRuntimeEnvironment).toThrow(/MFA_ENCRYPTION_KEY/);
    process.env.MFA_ENCRYPTION_KEY = "not base64!";
    expect(validateRuntimeEnvironment).toThrow(/MFA_ENCRYPTION_KEY/);
  });
  it("accepts only exact HTTPS embed origins in production", () => {
    process.env.ALLOWED_EMBED_ORIGINS = "https://host.example.test,https://www.example.test";
    expect(validateRuntimeEnvironment).not.toThrow();
    process.env.ALLOWED_EMBED_ORIGINS = "https://host.example.test/path";
    expect(validateRuntimeEnvironment).toThrow(/ALLOWED_EMBED_ORIGINS/);
  });
  it("refuses to start with a TRUSTED_PROXY_HOPS that is not a whole number from 1 to 10", () => {
    for (const hops of ["1", "2", "10", " 3 ", ""]) {
      process.env.TRUSTED_PROXY_HOPS = hops;
      expect(validateRuntimeEnvironment, JSON.stringify(hops)).not.toThrow();
    }
    for (const hops of ["0", "-1", "11", "1.5", "two", "+2"]) {
      process.env.TRUSTED_PROXY_HOPS = hops;
      expect(validateRuntimeEnvironment, hops).toThrow(/TRUSTED_PROXY_HOPS/);
    }
  });
});

describe("production secret rules at startup", () => {
  it("rejects the placeholder .env.example printed and the values committed in the CI workflow", () => {
    process.env.AUTH_SECRET = "generate-with-openssl-rand-base64-32";
    expect(validateRuntimeEnvironment).toThrow(/AUTH_SECRET is a placeholder published in the Yuyu repository/);
    process.env.AUTH_SECRET = "ci-only-not-a-production-secret-0123456789";
    expect(validateRuntimeEnvironment).toThrow(/AUTH_SECRET is a placeholder published/);
    process.env.AUTH_SECRET = secrets.AUTH_SECRET;
    process.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    expect(validateRuntimeEnvironment).toThrow(/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is a placeholder published/);
  });
  it("rejects placeholder wording and predictable values without printing them", () => {
    process.env.CRON_SECRET = "change-me-before-going-to-production-0001";
    expect(validateRuntimeEnvironment).toThrow(/CRON_SECRET looks like a template placeholder/);
    process.env.CRON_SECRET = "c".repeat(32);
    expect(validateRuntimeEnvironment).toThrow(/CRON_SECRET is predictable/);
    process.env.CRON_SECRET = secrets.CRON_SECRET;
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString("base64");
    expect(validateRuntimeEnvironment).toThrow(/MFA_ENCRYPTION_KEY is predictable/);
    process.env.MFA_ENCRYPTION_KEY = secrets.MFA_ENCRYPTION_KEY;
    const typed = "0123456789abcdef".repeat(2);
    process.env.HEALTHCHECK_SECRET = typed;
    let message = "";
    try { validateRuntimeEnvironment(); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/HEALTHCHECK_SECRET is predictable/);
    expect(message).not.toContain(typed);
  });
  it("rejects one value used for two secrets or for a secret and another credential", () => {
    process.env.MFA_ENCRYPTION_KEY = secrets.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY;
    expect(validateRuntimeEnvironment).toThrow(/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY and MFA_ENCRYPTION_KEY have the same value/);
    process.env.MFA_ENCRYPTION_KEY = secrets.MFA_ENCRYPTION_KEY;
    process.env.HEALTHCHECK_SECRET = secrets.AUTH_SECRET;
    expect(validateRuntimeEnvironment).toThrow(/AUTH_SECRET and HEALTHCHECK_SECRET have the same value/);
    process.env.HEALTHCHECK_SECRET = secrets.HEALTHCHECK_SECRET;
    process.env.SMTP_PASSWORD = secrets.CRON_SECRET;
    expect(validateRuntimeEnvironment).toThrow(/CRON_SECRET has the same value as SMTP_PASSWORD/);
  });
  it("relaxes the placeholder rules in CI test mode, but not the reuse rule", () => {
    Object.assign(process.env, { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", AUTH_SECRET: "ci-only-not-a-production-secret-0123456789" });
    expect(validateRuntimeEnvironment).not.toThrow();
    process.env.CRON_SECRET = process.env.AUTH_SECRET;
    expect(validateRuntimeEnvironment).toThrow(/have the same value/);
  });
  it("accepts hexadecimal and base64url secrets", () => {
    process.env.AUTH_SECRET = randomBytes(32).toString("hex");
    process.env.CRON_SECRET = randomBytes(16).toString("hex");
    process.env.HEALTHCHECK_SECRET = randomBytes(32).toString("base64url");
    expect(validateRuntimeEnvironment).not.toThrow();
  });
  it("gives the same verdict as npm run production:check for every secret case", () => {
    const script = path.join(process.cwd(), "scripts/check-production-env.mjs");
    const names = [
      "NODE_ENV", "PATH", "DATABASE_URL", "AUTH_URL", "NEXT_PUBLIC_BASE_URL", "REDIS_URL", "EMAIL_FROM", "SMTP_SERVICE",
      "SMTP_ALLOW_UNAUTHENTICATED", "TRUSTED_PROXY_IP_HEADER", "S3_BUCKET", "S3_REGION", "CI", "ALLOW_INSECURE_PRODUCTION_TESTS",
      ...Object.keys(secrets),
    ];
    const shared = generated();
    const testMode = { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1" };
    const cases: Array<{ change: Record<string, string>; accepted: boolean }> = [
      { change: {}, accepted: true },
      { change: { AUTH_SECRET: randomBytes(32).toString("hex") }, accepted: true },
      { change: { AUTH_SECRET: "generate-with-openssl-rand-base64-32" }, accepted: false },
      { change: { AUTH_SECRET: "ci-only-not-a-production-secret-0123456789" }, accepted: false },
      { change: { AUTH_SECRET: "ci-only-not-a-production-secret-0123456789", ...testMode }, accepted: true },
      { change: { CRON_SECRET: "c".repeat(32) }, accepted: false },
      { change: { CRON_SECRET: "c".repeat(32), ...testMode }, accepted: true },
      { change: { HEALTHCHECK_SECRET: "too-short" }, accepted: false },
      { change: { MFA_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64") }, accepted: false },
      { change: { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: shared, MFA_ENCRYPTION_KEY: shared }, accepted: false },
      { change: { AUTH_SECRET: shared, HEALTHCHECK_SECRET: shared }, accepted: false },
      { change: { AUTH_SECRET: shared, CRON_SECRET: shared, ...testMode }, accepted: false },
    ];
    for (const { change, accepted } of cases) {
      Object.assign(process.env, secrets, change);
      let startupAccepts = true;
      try { validateRuntimeEnvironment(); } catch { startupAccepts = false; }
      const environment: Record<string, string> = Object.fromEntries(names.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
      const preflight = spawnSync(process.execPath, [script, "--allow-insecure-test-mode"], { env: { NODE_ENV: "production", ...environment }, encoding: "utf8" });
      const label = Object.keys(change).join(", ") || "valid configuration";
      expect(startupAccepts, `startup: ${label}`).toBe(accepted);
      expect(preflight.status === 0, `preflight: ${label}`).toBe(accepted);
      delete process.env.CI;
      delete process.env.ALLOW_INSECURE_PRODUCTION_TESTS;
    }
  });
});
