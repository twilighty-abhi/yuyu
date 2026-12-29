import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const script = path.join(process.cwd(), "scripts/check-production-env.mjs");
/** What `openssl rand -base64 32` prints: a new value on every call. */
const generated = () => randomBytes(32).toString("base64");
const secretNames = ["AUTH_SECRET", "CRON_SECRET", "HEALTHCHECK_SECRET", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MFA_ENCRYPTION_KEY"];

const base = {
  PATH: process.env.PATH ?? "",
  DATABASE_URL: "postgresql://user:pass@db.example.test/yuyu?sslmode=require&sslaccept=strict",
  AUTH_SECRET: generated(),
  AUTH_URL: "https://events.example.test",
  NEXT_PUBLIC_BASE_URL: "https://events.example.test",
  REDIS_URL: "rediss://redis.example.test",
  CRON_SECRET: generated(),
  HEALTHCHECK_SECRET: generated(),
  NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: generated(),
  MFA_ENCRYPTION_KEY: generated(),
  TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
  S3_BUCKET: "private-assets",
  S3_REGION: "us-east-1",
};

function run(env: Record<string, string>, args: string[] = ["--allow-insecure-test-mode"]) {
  return spawnSync(process.execPath, [script, ...args], { env: { NODE_ENV: "production", ...env }, encoding: "utf8" });
}

/**
 * The literal values a shipped file assigns to one of the five secrets, from
 * dotenv lines (`NAME="value"`) and YAML lines (`NAME: value`). Blank values
 * and references such as `${VAR}` or `${{ secrets.X }}` are not literals.
 */
function shippedSecretValues(file: string) {
  const found: Array<{ name: string; value: string }> = [];
  for (const line of readFileSync(path.join(process.cwd(), file), "utf8").split("\n")) {
    const match = /^\s*([A-Z_]+)\s*[:=]\s*(.*?)\s*$/.exec(line);
    if (!match || !secretNames.includes(match[1])) continue;
    const value = match[2].replace(/^["']|["']$/g, "");
    if (value && !value.includes("${") && value !== match[1]) found.push({ name: match[1], value });
  }
  return found;
}

const workflowFiles = readdirSync(path.join(process.cwd(), ".github/workflows")).map((name) => `.github/workflows/${name}`);
const templateFiles = [".env.example", ".env.staging.example"];
const shippedFiles = [...templateFiles, ...workflowFiles, "docker-compose.yml", "compose.staging.yml", "charts/yuyu/values.yaml"];

describe("npm run production:check", () => {
  it("reports every problem in one run instead of stopping at the first", () => {
    const result = run({
      ...base,
      AUTH_URL: "https://auth.example.test",
      DATABASE_URL: "postgresql://user:pass@db.example.test/yuyu?sslmode=disable",
      REDIS_URL: "redis://redis.example.test",
      CRON_SECRET: "c".repeat(32),
      HEALTHCHECK_SECRET: "too-short",
      S3_BUCKET: "",
    }, []);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/preflight failed \(\d+ problems\)/);
    for (const pattern of [/Missing required production configuration: S3_BUCKET/, /HEALTHCHECK_SECRET must be at least 32 characters/, /CRON_SECRET is predictable/, /same HTTPS origin/, /DATABASE_URL must require TLS/, /REDIS_URL must use TLS/]) {
      expect(result.stderr).toMatch(pattern);
    }
    expect(result.stdout).not.toMatch(/preflight passed/);
  });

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
    expect(run({ ...base, WEBHOOKS_ALLOW_PRIVATE_TARGETS: "1", CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true" }).status).toBe(0);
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

describe("npm run production:check: insecure test mode", () => {
  const testMode = { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true" };

  it("refuses the pair outside a GitHub Actions runner unless the local-testing switch is set too", () => {
    const pair = { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1" };
    const refused = run({ ...base, ...pair });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/refused outside a GitHub Actions runner/);
    expect(refused.stderr).toMatch(/ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY=1/);
    expect(refused.stdout).not.toMatch(/passed/);
    const local = run({ ...base, ...pair, ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY: "1" });
    expect(local.status).toBe(0);
    expect(local.stdout).toMatch(/passed IN INSECURE TEST MODE/);
    // The switch alone, or with half of the pair, changes nothing.
    expect(run({ ...base, ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY: "1" }, []).status).toBe(0);
    expect(run({ ...base, CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY: "1" }, []).stdout).not.toMatch(/INSECURE TEST MODE/);
  });

  it("refuses CI=true with ALLOW_INSECURE_PRODUCTION_TESTS=1 unless --allow-insecure-test-mode is passed", () => {
    const refused = run({ ...base, ...testMode }, []);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/insecure test mode/);
    expect(refused.stderr).toMatch(/--allow-insecure-test-mode/);
    const allowed = run({ ...base, ...testMode }, ["--allow-insecure-test-mode"]);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toMatch(/passed IN INSECURE TEST MODE/);
  });

  it("does not need the flag when only one half of the pair is set", () => {
    expect(run({ ...base, CI: "true" }, []).status).toBe(0);
    expect(run({ ...base, ALLOW_INSECURE_PRODUCTION_TESTS: "1" }, []).status).toBe(0);
  });

  it("is what the Quality gate passes", () => {
    const workflow = readFileSync(path.join(process.cwd(), ".github/workflows/quality.yml"), "utf8");
    expect(workflow).toMatch(/npm run production:check -- --allow-insecure-test-mode/);
  });
});

describe("npm run production:check: secrets that are not secret", () => {
  it("accepts the usual generator formats", () => {
    expect(run({ ...base, AUTH_SECRET: randomBytes(32).toString("hex") }).status).toBe(0);
    expect(run({ ...base, CRON_SECRET: randomBytes(16).toString("hex") }).status).toBe(0);
    expect(run({ ...base, HEALTHCHECK_SECRET: randomBytes(32).toString("base64url") }).status).toBe(0);
    expect(run({ ...base, NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: randomBytes(16).toString("base64") }).status).toBe(0);
  });

  it("rejects the AUTH_SECRET placeholder that .env.example printed, although it is long enough", () => {
    const placeholder = "generate-with-openssl-rand-base64-32";
    const result = run({ ...base, AUTH_SECRET: placeholder });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/AUTH_SECRET is a placeholder published in the Yuyu repository/);
    expect(result.stderr).not.toContain(placeholder);
  });

  it("rejects every literal value that a shipped template, workflow, compose file or chart assigns to a secret", () => {
    const shipped = shippedFiles.flatMap((file) => shippedSecretValues(file).map((entry) => ({ file, ...entry })));
    // quality.yml alone assigns all five; an empty scan would prove nothing.
    expect(shipped.length).toBeGreaterThanOrEqual(5);
    for (const { file, name, value } of shipped) {
      const result = run({ ...base, [name]: value });
      expect(result.status, `${name} from ${file}`).toBe(1);
      expect(result.stderr, `${name} from ${file}`).toContain(name);
    }
  });

  it("does not pass for an operator who copies a template and fills in only the blank lines", () => {
    // .env.example pre-fills none of the five secrets, so nothing can be left in by mistake.
    expect(shippedSecretValues(".env.example")).toEqual([]);
    for (const file of templateFiles) {
      const prefilled = Object.fromEntries(shippedSecretValues(file).map(({ name, value }) => [name, value]));
      if (Object.keys(prefilled).length === 0) continue;
      expect(run({ ...base, ...prefilled }).status, file).toBe(1);
    }
  });

  it("rejects placeholder wording and predictable values", () => {
    for (const value of ["please-replace-me-with-a-real-secret-value", "Example-Secret-Value-For-The-Docs-000001"]) {
      const result = run({ ...base, AUTH_SECRET: value });
      expect(result.status, value).toBe(1);
      expect(result.stderr).toMatch(/AUTH_SECRET looks like a template placeholder/);
    }
    for (const value of ["a".repeat(32), "passwordpasswordpasswordpassword", "8f3k2j9d1m".repeat(4), "abcdefghijklmnopqrstuvwxyz0123456789", `${"Kx7qPz2wRm".repeat(4)}42`, `v1-${"Tg5nWq8Lr3".repeat(3)}`]) {
      const result = run({ ...base, CRON_SECRET: value });
      expect(result.status, value).toBe(1);
      expect(result.stderr).toMatch(/CRON_SECRET is predictable/);
      expect(result.stderr).not.toContain(value);
    }
    for (const bytes of [Buffer.alloc(32, 7), Buffer.from(Array.from({ length: 32 }, (_, index) => index))]) {
      const result = run({ ...base, MFA_ENCRYPTION_KEY: bytes.toString("base64") });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/MFA_ENCRYPTION_KEY is predictable/);
    }
  });

  it("rejects one value used for two secrets", () => {
    const shared = generated();
    const bearer = run({ ...base, AUTH_SECRET: shared, CRON_SECRET: shared });
    expect(bearer.status).toBe(1);
    expect(bearer.stderr).toMatch(/AUTH_SECRET and CRON_SECRET have the same value/);
    expect(bearer.stderr).not.toContain(shared);
    const keys = run({ ...base, NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: shared, MFA_ENCRYPTION_KEY: shared });
    expect(keys.status).toBe(1);
    expect(keys.stderr).toMatch(/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY and MFA_ENCRYPTION_KEY have the same value/);
  });

  it("rejects an application secret that doubles as another credential", () => {
    const shared = randomBytes(24).toString("hex");
    const database = run({ ...base, HEALTHCHECK_SECRET: shared, DATABASE_URL: `postgresql://yuyu:${shared}@db.example.test/yuyu?sslmode=require&sslaccept=strict` });
    expect(database.status).toBe(1);
    expect(database.stderr).toMatch(/HEALTHCHECK_SECRET has the same value as the password in DATABASE_URL/);
    const storage = run({ ...base, AUTH_SECRET: shared, S3_ACCESS_KEY_ID: "access", S3_SECRET_ACCESS_KEY: shared });
    expect(storage.status).toBe(1);
    expect(storage.stderr).toMatch(/AUTH_SECRET has the same value as S3_SECRET_ACCESS_KEY/);
  });

  it("lets the Quality gate run on its committed values in CI test mode only, and never on a shared value", () => {
    const workflow = load(readFileSync(path.join(process.cwd(), ".github/workflows/quality.yml"), "utf8")) as { jobs: { verify: { env: Record<string, string> } } };
    const ciEnvironment: Record<string, string> = { PATH: process.env.PATH ?? "", ...workflow.jobs.verify.env };
    expect(ciEnvironment.ALLOW_INSECURE_PRODUCTION_TESTS).toBe("1");
    // GitHub Actions sets CI=true and GITHUB_ACTIONS=true itself; with them the gate's own step passes.
    expect(run({ ...ciEnvironment, CI: "true", GITHUB_ACTIONS: "true" }).status).toBe(0);
    // The same block copied into a deployment has no CI=true and is refused.
    const copied = run(ciEnvironment);
    expect(copied.status).toBe(1);
    expect(copied.stderr).toMatch(/is a placeholder published in the Yuyu repository/);
    // Test mode relaxes the placeholder rules, not the reuse rule.
    const reused = run({ ...ciEnvironment, CI: "true", GITHUB_ACTIONS: "true", MFA_ENCRYPTION_KEY: ciEnvironment.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY });
    expect(reused.status).toBe(1);
    expect(reused.stderr).toMatch(/have the same value/);
  });
});
