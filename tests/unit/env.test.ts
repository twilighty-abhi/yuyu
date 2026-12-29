import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enforceRuntimeEnvironment, InvalidRuntimeEnvironmentError, validateRuntimeEnvironment } from "@/lib/env";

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
  delete process.env.GITHUB_ACTIONS;
  delete process.env.ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY;
});

afterEach(() => {
  vi.restoreAllMocks();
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
    Object.assign(process.env, { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true", AUTH_SECRET: "ci-only-not-a-production-secret-0123456789" });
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
      "GITHUB_ACTIONS", ...Object.keys(secrets),
    ];
    const shared = generated();
    const testMode = { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true" };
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
      delete process.env.GITHUB_ACTIONS;
    }
  });
});

/** Four independent mistakes, each of which used to be reported on its own start. */
function breakFourThings() {
  Object.assign(process.env, {
    AUTH_URL: "https://auth.example.test",
    DATABASE_URL: "postgresql://user:pass@db.example.test/yuyu?sslmode=disable",
    REDIS_URL: "redis://redis.example.test",
    CRON_SECRET: "change-me-before-going-to-production-0001",
  });
}

describe("refused production configuration", () => {
  it("lists every problem in one error instead of stopping at the first", () => {
    breakFourThings();
    let error: unknown;
    try { validateRuntimeEnvironment(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(InvalidRuntimeEnvironmentError);
    const { message, problems } = error as InvalidRuntimeEnvironmentError;
    expect(problems).toHaveLength(4);
    expect(message).toMatch(/\(4 problems\)/);
    expect(message).toMatch(/CRON_SECRET looks like a template placeholder/);
    expect(message).toMatch(/same HTTPS origin/);
    expect(message).toMatch(/DATABASE_URL must require TLS/);
    expect(message).toMatch(/REDIS_URL must use TLS/);
  });

  it("still checks the rest when a value is missing or not a URL", () => {
    delete process.env.REDIS_URL;
    process.env.NEXT_PUBLIC_BASE_URL = "not a url";
    process.env.S3_ENDPOINT = "http://s3.example.test";
    let problems: string[] = [];
    try { validateRuntimeEnvironment(); } catch (error) { problems = (error as InvalidRuntimeEnvironmentError).problems; }
    expect(problems.join("\n")).toMatch(/REDIS_URL: required in production/);
    expect(problems.join("\n")).toMatch(/NEXT_PUBLIC_BASE_URL/);
    expect(problems.join("\n")).toMatch(/S3_ENDPOINT must use HTTPS/);
  });

  it("logs all problems and exits with status 1 so the container stops instead of answering 500", () => {
    breakFourThings();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    enforceRuntimeEnvironment();
    expect(exit).toHaveBeenCalledWith(1);
    expect(logged).toHaveBeenCalledTimes(1);
    const output = String(logged.mock.calls[0]?.[0]);
    for (const pattern of [/CRON_SECRET/, /same HTTPS origin/, /DATABASE_URL/, /REDIS_URL/, /refuses to start/]) expect(output).toMatch(pattern);
    expect(output).not.toContain("change-me-before-going-to-production-0001");
  });

  it("starts normally with a valid configuration", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    expect(enforceRuntimeEnvironment).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });

  it("never validates or exits outside production", () => {
    breakFourThings();
    Object.assign(process.env, { NODE_ENV: "development" });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    expect(enforceRuntimeEnvironment).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });

  it("keeps the thrown error in CI's insecure production-build test mode", () => {
    Object.assign(process.env, { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true", CRON_SECRET: secrets.AUTH_SECRET });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    expect(enforceRuntimeEnvironment).toThrow(InvalidRuntimeEnvironmentError);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("the build-only Server Action salt", () => {
  // An image built by the Dockerfile holds the value `next build` stored in the
  // server reference manifest (next_build_action_salt) and leaves the marker
  // .next/BUILD_ACTION_SALT. The runtime key must be another secret there. A
  // plain local `npm run build` leaves no marker: it stores whatever key the
  // shell or .env held, which the local server then uses, and is not checked.
  async function withBuild(encryptionKey: string, { marker }: { marker: boolean }, run: () => void) {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const directory = await mkdtemp(path.join(tmpdir(), "yuyu-manifest-"));
    try {
      await mkdir(path.join(directory, ".next", "server"), { recursive: true });
      await writeFile(path.join(directory, ".next", "server", "server-reference-manifest.json"), JSON.stringify({ node: {}, edge: {}, encryptionKey }));
      if (marker) await writeFile(path.join(directory, ".next", "BUILD_ACTION_SALT"), "next_build_action_salt\n");
      vi.spyOn(process, "cwd").mockReturnValue(directory);
      run();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it("refuses, in an image build, a runtime key equal to the stored salt, also when only the padding differs", async () => {
    await withBuild(secrets.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, { marker: true }, () => {
      expect(validateRuntimeEnvironment).toThrow(/equals the value stored in this image build[\s\S]*NEXT_BUILD_ACTION_SALT/);
    });
    await withBuild(secrets.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY.replace(/=+$/, ""), { marker: true }, () => {
      expect(validateRuntimeEnvironment).toThrow(/equals the value stored in this image build/);
    });
  });

  it("accepts a different runtime key in an image build", async () => {
    await withBuild(generated(), { marker: true }, () => {
      expect(validateRuntimeEnvironment).not.toThrow();
    });
  });

  it("does not check a local build without the marker, or a missing manifest", async () => {
    await withBuild(secrets.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, { marker: false }, () => {
      expect(validateRuntimeEnvironment).not.toThrow();
    });
    vi.spyOn(process, "cwd").mockReturnValue(path.join(process.env.TMPDIR ?? "/tmp", "no-such-yuyu-build"));
    expect(validateRuntimeEnvironment).not.toThrow();
  });
});
