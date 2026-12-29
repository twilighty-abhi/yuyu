import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import nodemailer from "nodemailer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ settings: vi.fn() }));
vi.mock("@/lib/instanceSettings", () => ({ getEmailSettings: mocks.settings }));

import { getEmailTransport } from "@/lib/email/transporter";
import { announceRelaxedTransport, validateRuntimeEnvironment } from "@/lib/env";
import { webhookPrivateTargetsAllowed } from "@/lib/webhooks/urlSafety";
import { isLocalServiceHost, plaintextAllowedFor, relaxedTransportNotice } from "../../scripts/transport-relaxations.mjs";

const root = process.cwd();
const script = path.join(root, "scripts/check-production-env.mjs");
const generated = () => randomBytes(32).toString("base64");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

/** Uncommented `NAME=value` lines of a dotenv template. */
function templateValues(file: string) {
  const values: Record<string, string> = {};
  for (const line of read(file).split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2].replace(/^"(.*)"$/, "$1");
  }
  return values;
}

type ComposeService = { env_file?: string; environment?: Record<string, string> };

/**
 * What the staging `app` container receives once an operator fills in the two
 * templates: .env.staging (every CHANGE_ME replaced by its own generated
 * value), plus the DATABASE_URL and REDIS_URL that compose.staging.yml builds
 * from .env.staging.services. Nothing else from that second file.
 */
function filledStagingTemplate() {
  const values = templateValues(".env.staging.example");
  const services = templateValues(".env.staging.services.example");
  for (const [name, value] of Object.entries(values)) if (value === "CHANGE_ME") values[name] = generated();
  for (const name of Object.keys(services)) services[name] = randomBytes(18).toString("hex");
  values.S3_SECRET_ACCESS_KEY = randomBytes(18).toString("hex");
  const app = (load(read("compose.staging.yml")) as { services: Record<string, ComposeService> }).services.app;
  expect(app.env_file).toBe(".env.staging");
  for (const [name, value] of Object.entries(app.environment ?? {})) {
    values[name] = value.replace(/\$\{([A-Z0-9_]+)(?::\?[^}]*)?\}/g, (_, variable: string) => services[variable] ?? values[variable] ?? "");
  }
  return values;
}

const switches = ["CI", "ALLOW_INSECURE_PRODUCTION_TESTS", "ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY", "ALLOW_PLAINTEXT_LOCAL_SERVICES", "WEBHOOKS_ALLOW_PRIVATE_TARGETS", "GITHUB_ACTIONS", "S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "SMTP_HOST", "SMTP_SERVICE", "SMTP_USER", "SMTP_PASSWORD"];
const original = { ...process.env };

beforeEach(() => {
  for (const name of switches) delete process.env[name];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
  Object.assign(process.env, original);
});

function preflight(env: Record<string, string>) {
  return spawnSync(process.execPath, [script, "--allow-insecure-test-mode"], { env: { PATH: process.env.PATH ?? "", ...env, NODE_ENV: "production" }, encoding: "utf8" });
}

function startup(env: Record<string, string>) {
  Object.assign(process.env, env, { NODE_ENV: "production" });
  try {
    validateRuntimeEnvironment();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

describe("shipped templates", () => {
  it("the staging template does not switch on the insecure test mode", () => {
    const values = templateValues(".env.staging.example");
    expect(values.CI).toBeUndefined();
    expect(values.ALLOW_INSECURE_PRODUCTION_TESTS).toBeUndefined();
    expect(values.WEBHOOKS_ALLOW_PRIVATE_TARGETS).toBeUndefined();
    expect(values.ALLOW_PLAINTEXT_LOCAL_SERVICES).toBe("1");
  });

  it("the staging template, filled in, passes the preflight and the startup check without the test mode", () => {
    const values = filledStagingTemplate();
    const result = preflight(values);
    expect(result.stderr).toMatch(/ALLOW_PLAINTEXT_LOCAL_SERVICES=1/);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/INSECURE TEST MODE/);
    expect(startup(values)).toBeNull();
  });

  it("no template, chart default or deployment guide names a real host", () => {
    for (const file of [".env.example", ".env.staging.example", "charts/yuyu/values.yaml", "compose.staging.yml", "docker-compose.yml", "docs/DEPLOYMENT_STAGING.md"]) {
      expect(read(file), file).not.toMatch(/idliapps/i);
    }
    const chart = load(read("charts/yuyu/values.yaml")) as { ingress: { hosts: Array<{ host: string }> } };
    expect(chart.ingress.hosts.map((entry) => entry.host)).toEqual(["events.example.com"]);
  });

  it("the staging stack pins its images and does not give the application the MinIO root account", () => {
    const compose = load(read("compose.staging.yml")) as { services: Record<string, { image?: string }> };
    for (const [service, definition] of Object.entries(compose.services)) {
      if (definition.image) expect(definition.image, service).not.toMatch(/:latest\b|^[^:]+$/);
    }
    const values = templateValues(".env.staging.example");
    expect(values.S3_ACCESS_KEY_ID).toBeTruthy();
    expect(values.S3_ACCESS_KEY_ID).not.toBe(values.MINIO_ROOT_USER);
    expect(read("compose.staging.yml")).toMatch(/mc admin policy attach local yuyu-app --user "\$\$S3_ACCESS_KEY_ID"/);
  });

  it("compose files publish ports on the loopback interface only", () => {
    for (const file of ["docker-compose.yml", "compose.staging.yml"]) {
      const compose = load(read(file)) as { services: Record<string, { ports?: string[] }> };
      const published = Object.entries(compose.services).flatMap(([service, definition]) => (definition.ports ?? []).map((port) => ({ service, port: String(port) })));
      expect(published.length, file).toBeGreaterThan(0);
      for (const { service, port } of published) expect(port, `${file}: ${service}`).toMatch(/^127\.0\.0\.1:\d+:\d+$/);
    }
  });
});

describe("plaintext to local services", () => {
  it("recognises loopback and single-label service names only", () => {
    for (const host of ["postgres", "redis", "minio", "mailpit", "yuyu-postgres", "localhost", "LOCALHOST", "localhost.", "127.0.0.1", "127.8.9.10", "[::1]"]) {
      expect(isLocalServiceHost(host), host).toBe(true);
    }
    for (const host of ["", "db.example.com", "postgres.internal", "postgres.default.svc", "10.0.0.5", "192.168.1.10", "169.254.169.254", "8.8.8.8", "2130706433", "0x7f000001", "017700000001", "1postgres", "-postgres", "postgres-", "[fd00::1]", "[::ffff:10.0.0.5]", "host_name"]) {
      expect(isLocalServiceHost(host), host).toBe(false);
    }
  });

  it("is off unless the switch is set, and never widens to remote hosts", () => {
    expect(plaintextAllowedFor("postgres", {})).toBe(false);
    expect(plaintextAllowedFor("postgres", { ALLOW_PLAINTEXT_LOCAL_SERVICES: "0" })).toBe(false);
    expect(plaintextAllowedFor("postgres", { ALLOW_PLAINTEXT_LOCAL_SERVICES: "1" })).toBe(true);
    expect(plaintextAllowedFor("db.example.com", { ALLOW_PLAINTEXT_LOCAL_SERVICES: "1" })).toBe(false);
    expect(plaintextAllowedFor("db.example.com", { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1", GITHUB_ACTIONS: "true" })).toBe(true);
    expect(plaintextAllowedFor("db.example.com", { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1" })).toBe(false);
  });

  it("still refuses plaintext to another machine, in the preflight and at startup alike", () => {
    const base = filledStagingTemplate();
    const cases: Array<{ change: Record<string, string>; message: RegExp }> = [
      { change: { DATABASE_URL: base.DATABASE_URL.replace("@postgres:", "@db.example.com:") }, message: /DATABASE_URL must require TLS/ },
      { change: { DATABASE_URL: base.DATABASE_URL.replace("@postgres:", "@10.0.0.5:") }, message: /DATABASE_URL must require TLS/ },
      { change: { REDIS_URL: base.REDIS_URL.replace("@redis:", "@redis.example.com:") }, message: /REDIS_URL must use TLS/ },
      { change: { REDIS_URL: "memory://" }, message: /REDIS_URL must use TLS/ },
      { change: { S3_ENDPOINT: "http://storage.example.com:9000" }, message: /S3_ENDPOINT must use HTTPS/ },
      { change: { AUTH_URL: "http://events.example.com", NEXT_PUBLIC_BASE_URL: "http://events.example.com" }, message: /same HTTPS origin/ },
    ];
    for (const { change, message } of cases) {
      const env = { ...base, ...change };
      const result = preflight(env);
      expect(result.status, JSON.stringify(Object.keys(change))).toBe(1);
      expect(result.stderr).toMatch(message);
      expect(startup(env), JSON.stringify(Object.keys(change))).toMatch(message);
    }
    // Without the switch the template's own plaintext services are refused too.
    const off = { ...base, ALLOW_PLAINTEXT_LOCAL_SERVICES: "0" };
    expect(preflight(off).status).toBe(1);
    expect(startup(off)).toMatch(/DATABASE_URL must require TLS/);
  });

  it("does not arm the webhook private-target switch or the preflight's refusal of it", () => {
    const env = { ...filledStagingTemplate(), WEBHOOKS_ALLOW_PRIVATE_TARGETS: "1" };
    expect(webhookPrivateTargetsAllowed({ ...env, NODE_ENV: "production" } as NodeJS.ProcessEnv)).toBe(false);
    const result = preflight(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/WEBHOOKS_ALLOW_PRIVATE_TARGETS/);
  });

  it("lets SMTP skip TLS for a relay on the container network, never for a relay elsewhere", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALLOW_PLAINTEXT_LOCAL_SERVICES", "1");
    vi.spyOn(nodemailer, "createTransport");
    mocks.settings.mockResolvedValue({ host: "mailpit", port: 1025, secure: false, from: "noreply@example.test", allowUnauthenticated: true });
    (await getEmailTransport()).transporter?.close();
    expect(nodemailer.createTransport).toHaveBeenLastCalledWith(expect.objectContaining({ host: "mailpit", requireTLS: false, tls: undefined }));

    for (const settings of [
      { host: "smtp.example.com", port: 587, secure: false, from: "noreply@example.test", user: "fixture-user", password: "fixture-password" },
      { service: "gmail", host: undefined, port: 587, secure: false, from: "noreply@example.test", user: "fixture-user", password: "fixture-password" },
    ]) {
      mocks.settings.mockResolvedValue(settings);
      (await getEmailTransport()).transporter?.close();
      expect(nodemailer.createTransport).toHaveBeenLastCalledWith(expect.objectContaining({ requireTLS: true, tls: { minVersion: "TLSv1.2", rejectUnauthorized: true } }));
    }
    vi.unstubAllEnvs();
  });
});

describe("insecure test mode is never silent", () => {
  const testMode = { CI: "true", ALLOW_INSECURE_PRODUCTION_TESTS: "1" };
  const localRun = { ...testMode, ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY: "1" };

  it("refuses to start with the pair outside a CI runner, and checks everything instead", () => {
    const values = { ...filledStagingTemplate(), ...testMode };
    const refused = startup(values);
    expect(refused).toMatch(/refused outside a GitHub Actions runner/);
    expect(refused).toMatch(/ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY=1/);
    const result = preflight(values);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refused outside a GitHub Actions runner/);
    // Nothing is relaxed by the refused pair: plaintext to another machine is still refused.
    expect(startup({ ...values, DATABASE_URL: "postgresql://yuyu:secret@db.example.com:5432/yuyu" })).toMatch(/DATABASE_URL/);
    // A local test run says so with the second switch; a CI runner needs none.
    for (const name of [...Object.keys(localRun), "GITHUB_ACTIONS"]) delete process.env[name];
    expect(startup({ ...filledStagingTemplate(), ...localRun })).toBeNull();
    for (const name of [...Object.keys(localRun), "GITHUB_ACTIONS"]) delete process.env[name];
    expect(startup({ ...filledStagingTemplate(), ...testMode, GITHUB_ACTIONS: "true" })).toBeNull();
  });

  it("is announced as an error at startup on a local test run", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    Object.assign(process.env, localRun, { NODE_ENV: "production" });
    announceRelaxedTransport();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toMatch(/^\[security\] Insecure test mode is ON/);
    expect(error.mock.calls[0][0]).toMatch(/remove all three variables/);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is a plain notice on a GitHub Actions runner, and nothing is printed when no switch is set", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    Object.assign(process.env, testMode, { NODE_ENV: "production", GITHUB_ACTIONS: "true" });
    announceRelaxedTransport();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/Insecure test mode is ON/);

    warn.mockClear();
    for (const name of ["CI", "ALLOW_INSECURE_PRODUCTION_TESTS", "GITHUB_ACTIONS"]) delete process.env[name];
    // The pair alone, off a CI runner, is refused at startup rather than announced.
    expect(relaxedTransportNotice(testMode)).toBeNull();
    announceRelaxedTransport();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();

    // One half of the pair is not the mode.
    expect(relaxedTransportNotice({ CI: "true" })).toBeNull();
    expect(relaxedTransportNotice({ ALLOW_INSECURE_PRODUCTION_TESTS: "1" })).toBeNull();
  });

  it("warns at startup while plaintext to local services is allowed", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    Object.assign(process.env, { NODE_ENV: "production", ALLOW_PLAINTEXT_LOCAL_SERVICES: "1" });
    announceRelaxedTransport();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/ALLOW_PLAINTEXT_LOCAL_SERVICES=1/));
    expect(error).not.toHaveBeenCalled();
  });

  it("makes a passed preflight say that nothing was checked", () => {
    const env = { ...filledStagingTemplate(), ...localRun, ALLOW_PLAINTEXT_LOCAL_SERVICES: "0", AUTH_URL: "http://localhost:3000", NEXT_PUBLIC_BASE_URL: "http://localhost:3000" };
    const result = preflight(env);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/WARNING: \[security\] Insecure test mode is ON/);
    expect(result.stdout).toMatch(/passed IN INSECURE TEST MODE/);
    expect(preflight({ ...env, GITHUB_ACTIONS: "true" }).stderr).toMatch(/expected in an automated test/);
  });
});
