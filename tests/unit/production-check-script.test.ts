import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const script = path.join(process.cwd(), "scripts/check-production-env.mjs");
const key = Buffer.alloc(32, 7).toString("base64");

const base = {
  PATH: process.env.PATH ?? "",
  DATABASE_URL: "postgresql://user:pass@db.example.test/yuyu?sslmode=require",
  AUTH_SECRET: "a".repeat(32),
  AUTH_URL: "https://events.example.test",
  NEXT_PUBLIC_BASE_URL: "https://events.example.test",
  REDIS_URL: "rediss://redis.example.test",
  CRON_SECRET: "c".repeat(32),
  HEALTHCHECK_SECRET: "h".repeat(32),
  NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: key,
  MFA_ENCRYPTION_KEY: key,
  TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  S3_BUCKET: "private-assets",
  S3_REGION: "us-east-1",
};

function run(env: Record<string, string>) {
  return spawnSync(process.execPath, [script], { env: { NODE_ENV: "production", ...env }, encoding: "utf8" });
}

describe("npm run production:check", () => {
  it("passes without SMTP or Google environment values, noting that the panel must supply SMTP", () => {
    const result = run(base);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/Super admin -> Settings/);
    expect(result.stdout).toMatch(/preflight passed/);
  });

  it("accepts blank SMTP placeholders as no fallback", () => {
    const result = run({ ...base, EMAIL_FROM: "", SMTP_HOST: "", SMTP_SERVICE: "", SMTP_USER: "", SMTP_PASSWORD: "" });
    expect(result.status).toBe(0);
  });

  it("still requires credentials for an environment SMTP fallback", () => {
    const result = run({ ...base, SMTP_HOST: "smtp.example.test" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SMTP requires credentials/);
  });

  it("requires MFA_ENCRYPTION_KEY as base64 for a 32-byte key", () => {
    expect(run({ ...base, MFA_ENCRYPTION_KEY: "" }).stderr).toMatch(/MFA_ENCRYPTION_KEY/);
    const short = run({ ...base, MFA_ENCRYPTION_KEY: Buffer.alloc(16, 1).toString("base64") });
    expect(short.status).toBe(1);
    expect(short.stderr).toMatch(/MFA_ENCRYPTION_KEY/);
  });

  it("notes a missing GOOGLE_MOBILE_CLIENT_IDS when a Google client is set in the environment, and checks its format", () => {
    const google = { ...base, AUTH_GOOGLE_ID: "web.apps.googleusercontent.com", AUTH_GOOGLE_SECRET: "s".repeat(24) };
    const unset = run(google);
    expect(unset.status).toBe(0);
    expect(unset.stderr).toMatch(/GOOGLE_MOBILE_CLIENT_IDS is not set/);
    expect(run({ ...google, GOOGLE_MOBILE_CLIENT_IDS: " , " }).stderr).toMatch(/GOOGLE_MOBILE_CLIENT_IDS is not set/);

    const set = run({ ...google, GOOGLE_MOBILE_CLIENT_IDS: "1-android.apps.googleusercontent.com, 1-ios.apps.googleusercontent.com" });
    expect(set.status).toBe(0);
    expect(set.stderr).not.toMatch(/GOOGLE_MOBILE_CLIENT_IDS/);
    // Without an environment Google client the preflight cannot tell whether Google is in use.
    expect(run(base).stderr).not.toMatch(/GOOGLE_MOBILE_CLIENT_IDS/);

    for (const malformed of ["android-client", "1-android.apps.googleusercontent.com;1-ios.apps.googleusercontent.com", "https://1-android.apps.googleusercontent.com"]) {
      const refused = run({ ...base, GOOGLE_MOBILE_CLIENT_IDS: malformed });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/GOOGLE_MOBILE_CLIENT_IDS must be/);
    }
  });

  it("refuses the development-only webhook private-target flag outside CI test mode", () => {
    const refused = run({ ...base, WEBHOOKS_ALLOW_PRIVATE_TARGETS: "1" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/WEBHOOKS_ALLOW_PRIVATE_TARGETS/);
    expect(run({ ...base, WEBHOOKS_ALLOW_PRIVATE_TARGETS: "" }).status).toBe(0);
    expect(run({ ...base, WEBHOOKS_ALLOW_PRIVATE_TARGETS: "1", CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1" }).status).toBe(0);
  });

  it("refuses a TRUSTED_PROXY_HOPS value that is not a whole number from 1 to 10", () => {
    for (const hops of ["0", "-1", "11", "1.5", "two", "2 3", "0x2"]) {
      const result = run({ ...base, TRUSTED_PROXY_HOPS: hops });
      expect(result.status, hops).toBe(1);
      expect(result.stderr, hops).toMatch(/TRUSTED_PROXY_HOPS must be a whole number from 1 to 10/);
    }
  });

  it("warns when X-Forwarded-For is trusted without a stated number of proxies", () => {
    expect(run(base).stderr).toMatch(/WARNING: TRUSTED_PROXY_HOPS is not set/);
    const confirmed = run({ ...base, TRUSTED_PROXY_HOPS: "1" });
    expect(confirmed.status).toBe(0);
    expect(confirmed.stderr).not.toMatch(/TRUSTED_PROXY_HOPS/);
    expect(run({ ...base, TRUSTED_PROXY_IP_HEADER: "cf-connecting-ip" }).stderr).not.toMatch(/TRUSTED_PROXY_HOPS/);
  });
});
