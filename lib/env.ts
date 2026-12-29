import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "@/lib/zod";
import { applicationSecretProblems } from "../scripts/production-secret-rules.mjs";
import { databaseTlsStatus } from "../scripts/database-tls-rules.mjs";
import { insecureTestModeEnabled, insecureTestModeRefusal, isLocalServiceHost, plaintextLocalServicesEnabled, relaxedTransportNotice } from "../scripts/transport-relaxations.mjs";
import { parseSourceCodeUrl } from "@/lib/openSource";

const secret = z.string().min(32, "must be at least 32 characters");

function isValidServerActionsKey(value: string) {
  try {
    const normalized = value.replace(/=+$/, "");
    const decoded = Buffer.from(value, "base64");
    return (
      [16, 24, 32].includes(decoded.length) &&
      decoded.toString("base64").replace(/=+$/, "") === normalized
    );
  } catch {
    return false;
  }
}

const serverActionsKey = z.string().refine(isValidServerActionsKey, {
  message: "must be valid base64 that decodes to a 16, 24, or 32 byte AES key",
});

const mfaEncryptionKey = z.string().refine((value) => {
  try {
    const normalized = value.replace(/=+$/, "");
    const decoded = Buffer.from(value, "base64");
    return decoded.length === 32 && decoded.toString("base64").replace(/=+$/, "") === normalized;
  } catch {
    return false;
  }
}, {
  message: "must be valid base64 that decodes to a 32 byte AES key",
});

export const envSchema = z.object({
  DATABASE_URL: z.string().url("must be a valid database connection URL"),
  // Explicit acceptance of an encrypted but unverified database connection (scripts/database-tls-rules.mjs).
  DATABASE_TLS_ALLOW_UNVERIFIED: z.enum(["0", "1"]).optional(),
  AUTH_SECRET: secret,
  AUTH_URL: z.string().url("must be a valid URL").optional(),
  EMAIL_FROM: z.string().min(3).optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_SECURE: z.enum(["true", "false"]).optional(),
  SMTP_SERVICE: z.string().min(1).optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_ALLOW_UNAUTHENTICATED: z.enum(["0", "1"]).optional(),
  NEXT_PUBLIC_BASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),
  CRON_SECRET: secret.optional(),
  HEALTHCHECK_SECRET: secret.optional(),
  NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: serverActionsKey.optional(),
  MFA_ENCRYPTION_KEY: mfaEncryptionKey.optional(),
  S3_BUCKET: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  S3_FORCE_PATH_STYLE: z.enum(["0", "1"]).optional(),
  ALLOW_INSECURE_PRODUCTION_TESTS: z.enum(["0", "1"]).optional(),
  // Lets the pair above apply outside a GitHub Actions runner, for a local run of the production-build tests.
  ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY: z.enum(["0", "1"]).optional(),
  // Single-host staging stacks only: plaintext to backing services on the same host or container network (scripts/transport-relaxations.mjs).
  ALLOW_PLAINTEXT_LOCAL_SERVICES: z.enum(["0", "1"]).optional(),
  // Development/test only; ignored by a production server outside CI test mode (lib/webhooks/urlSafety.ts).
  WEBHOOKS_ALLOW_PRIVATE_TARGETS: z.enum(["0", "1"]).optional(),
  // The operator's own alert chat server on a private address (lib/opsWebhookTransport.ts); honoured in production.
  OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS: z.enum(["0", "1"]).optional(),
  ALLOWED_ACTION_ORIGINS: z.string().optional(),
  ALLOWED_EMBED_ORIGINS: z.string().optional(),
  TRUSTED_PROXY_IP_HEADER: z.enum(["cf-connecting-ip", "x-forwarded-for", "x-real-ip"]).optional(),
  // Trusted proxies that append to x-forwarded-for (TRUSTED_PROXY_HOPS_PATTERN in lib/clientIp.ts).
  TRUSTED_PROXY_HOPS: z.string().trim().regex(/^(?:[1-9]|10)$/, "must be a whole number from 1 to 10").optional(),
  SUPER_ADMIN_EMAIL: z.string().email().optional(),
  BACKUP_PROVIDER: z.string().max(80).optional(),
  BACKUP_LAST_SUCCESS_AT: z.preprocess((value) => value === "" ? undefined : value, z.string().datetime().optional()),
  BACKUP_RETENTION_DAYS: z.coerce.number().int().positive().max(3650).optional(),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().positive().max(365).optional(),
  // The footers' "Source code" link (AGPL-3.0 section 13; lib/openSource.ts). Unset: the official repository.
  SOURCE_CODE_URL: z.string().refine((value) => parseSourceCodeUrl(value) !== null, {
    message: "must be an absolute https:// URL without credentials",
  }).optional(),
});

/**
 * Treat blank values as unset. Environment files copied from `.env.example`
 * commonly keep panel-managed fallbacks such as `SMTP_HOST=""` or
 * `S3_ENDPOINT=""`; those must not fail optional `min(1)`/URL rules and stop a
 * production server from starting.
 */
function environmentValues(source: NodeJS.ProcessEnv = process.env) {
  return Object.fromEntries(
    Object.entries(source).filter(([, value]) => typeof value === "string" && value.trim() !== ""),
  );
}

// Optional display-only configuration for server-rendered operations pages.
// Runtime startup validation is handled explicitly by validateRuntimeEnvironment.
export const env = envSchema.safeParse(environmentValues()).data;

/**
 * The build-only value `next build` stored as `encryptionKey` in the server
 * reference manifest, for an image built by the Dockerfile (which leaves
 * `.next/BUILD_ACTION_SALT` beside it, meaning the value came from the
 * `next_build_action_salt` secret). Null otherwise: no marker (a plain local
 * `npm run build`, which stores whatever key the shell or `.env` held), or no
 * readable manifest, as in tests and development.
 */
export function storedBuildActionKey(directory = process.cwd()): string | null {
  try {
    readFileSync(path.join(directory, ".next", "BUILD_ACTION_SALT"));
    const manifest = JSON.parse(readFileSync(path.join(directory, ".next", "server", "server-reference-manifest.json"), "utf8")) as { encryptionKey?: unknown };
    return typeof manifest.encryptionKey === "string" && manifest.encryptionKey.trim() ? manifest.encryptionKey : null;
  } catch {
    return null;
  }
}

function sameBase64Bytes(left: string, right: string) {
  const a = Buffer.from(left.trim(), "base64");
  const b = Buffer.from(right.trim(), "base64");
  return a.length > 0 && a.equals(b);
}

function issueMessages(error: z.ZodError) {
  return error.issues.map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`);
}

function parsedUrl(value: string | undefined) {
  if (!value?.trim()) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * Every reason a production server must refuse this configuration, plus the
 * warnings it should log, collected in one pass so an operator can fix them all
 * before the next restart instead of discovering them one start at a time.
 * Checks that depend on a value that is missing or not a URL are skipped; the
 * schema or required-value message already names that variable.
 */
export function runtimeEnvironmentProblems(): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const parsed = envSchema.safeParse(environmentValues());
  if (!parsed.success) problems.push(...issueMessages(parsed.error));
  const missing = ["AUTH_URL", "NEXT_PUBLIC_BASE_URL", "REDIS_URL", "CRON_SECRET", "HEALTHCHECK_SECRET", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MFA_ENCRYPTION_KEY", "TRUSTED_PROXY_IP_HEADER", "S3_BUCKET", "S3_REGION"]
    .filter((key) => !process.env[key]?.trim());
  problems.push(...missing.map((key) => `${key}: required in production`));
  if (Boolean(process.env.S3_ACCESS_KEY_ID) !== Boolean(process.env.S3_SECRET_ACCESS_KEY)) {
    problems.push("both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither when using an IAM role: required in production");
  }
  // The test-mode pair outside a CI runner (and without the local-testing
  // switch) is refused, and then switches nothing off below.
  const insecureTestRefusal = insecureTestModeRefusal();
  if (insecureTestRefusal) problems.push(insecureTestRefusal);
  const insecureCiTest = insecureTestModeEnabled();
  // Same rules as `npm run production:check`: no published placeholder, no
  // hand-typed value, no value shared by two secrets. Refusing to start is
  // deliberate, because a server that runs on a public AUTH_SECRET accepts
  // forged sessions.
  problems.push(...applicationSecretProblems(process.env, { allowPublishedTestValues: insecureCiTest }));
  // An image built by the Dockerfile holds the build-only value that salts the
  // Server Action ids. The runtime key must be a different secret, or the image
  // would contain it. Compared as decoded bytes: base64 with and without its
  // padding is the same key.
  const runtimeActionKey = process.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY?.trim();
  const storedActionKey = storedBuildActionKey();
  if (runtimeActionKey && storedActionKey && sameBase64Bytes(runtimeActionKey, storedActionKey)) {
    problems.push("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY equals the value stored in this image build (.next/server/server-reference-manifest.json), which came from the build-only NEXT_BUILD_ACTION_SALT (next_build_action_salt). The image therefore contains it. Give the runtime a newly generated key and keep the salt for builds only.");
  }
  const baseUrl = parsedUrl(process.env.NEXT_PUBLIC_BASE_URL);
  const authUrl = parsedUrl(process.env.AUTH_URL);
  if (baseUrl && authUrl && ((!insecureCiTest && (baseUrl.protocol !== "https:" || authUrl.protocol !== "https:")) || baseUrl.origin !== authUrl.origin)) {
    problems.push("AUTH_URL and NEXT_PUBLIC_BASE_URL must be the same HTTPS origin in production.");
  }
  // ALLOW_PLAINTEXT_LOCAL_SERVICES=1 lifts TLS for a backing service on the same host or container network, and nothing else.
  const localPlaintext = (url: URL) => plaintextLocalServicesEnabled() && isLocalServiceHost(url.hostname);
  const databaseUrl = parsedUrl(process.env.DATABASE_URL);
  if (databaseUrl && !insecureCiTest && !localPlaintext(databaseUrl)) {
    // Prisma, not libpq, decides what the TLS parameters mean: see scripts/database-tls-rules.mjs.
    const databaseTls = databaseTlsStatus(process.env.DATABASE_URL!, { allowUnverified: process.env.DATABASE_TLS_ALLOW_UNVERIFIED === "1" });
    if (databaseTls.error) problems.push(databaseTls.error);
    if (databaseTls.warning) warnings.push(databaseTls.warning);
  }
  const redisUrl = parsedUrl(process.env.REDIS_URL);
  if (redisUrl && !insecureCiTest && redisUrl.protocol !== "rediss:" && !(redisUrl.protocol === "redis:" && localPlaintext(redisUrl))) {
    problems.push("REDIS_URL must use TLS (rediss://) in production.");
  }
  const s3Endpoint = parsedUrl(process.env.S3_ENDPOINT);
  if (s3Endpoint && !insecureCiTest && s3Endpoint.protocol !== "https:" && !(s3Endpoint.protocol === "http:" && localPlaintext(s3Endpoint))) {
    problems.push("S3_ENDPOINT must use HTTPS in production.");
  }
  for (const value of (process.env.ALLOWED_EMBED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean)) {
    const origin = parsedUrl(value);
    if (!origin) {
      problems.push("ALLOWED_EMBED_ORIGINS must contain valid origins only.");
      break;
    }
    if (origin.origin !== value || (!insecureCiTest && origin.protocol !== "https:")) {
      problems.push("ALLOWED_EMBED_ORIGINS must contain exact HTTPS origins without paths.");
      break;
    }
  }
  return { problems, warnings };
}

/** A configuration the production server refuses; `problems` lists every reason. */
export class InvalidRuntimeEnvironmentError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Invalid production environment configuration (${problems.length} ${problems.length === 1 ? "problem" : "problems"}):\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    this.name = "InvalidRuntimeEnvironmentError";
    this.problems = problems;
  }
}

/**
 * Validate only when a production server starts, never as an import side effect.
 *
 * SMTP (`EMAIL_FROM`, `SMTP_*`) and Google SSO (`AUTH_GOOGLE_*`) are deliberately
 * not required: they can be configured in Super admin → Settings, which is read
 * from the database at send/sign-in time and needs no restart. Their values are
 * still format-checked when present. `MFA_ENCRYPTION_KEY` is required because it
 * decrypts both MFA seeds and the panel's stored SMTP/Google/alert-webhook
 * secrets; its rule matches lib/instanceConfigSecrets.ts (canonical base64, 32
 * bytes). Whether the key can decrypt the stored values is checked separately by
 * `scripts/check-instance-secrets.mjs`, because a mismatch must not crash-loop
 * the server.
 */
export function validateRuntimeEnvironment() {
  if (process.env.NODE_ENV !== "production") return;
  const { problems, warnings } = runtimeEnvironmentProblems();
  for (const warning of warnings) console.warn(warning);
  if (problems.length > 0) throw new InvalidRuntimeEnvironmentError(problems);
}

/**
 * Called from instrumentation.ts `register()`. Next.js caches a rejected
 * `register()` and then answers 500 on every request while the process stays
 * up, so a container with a refused configuration would look healthy to
 * Docker. Instead, a production server logs every problem in one message and
 * exits with status 1, which `docker compose ps`, restart policies and
 * Kubernetes probes all show. CI's insecure production-build test mode keeps
 * the previous behaviour (the error propagates), and development and test
 * servers are never validated here.
 */
export function enforceRuntimeEnvironment() {
  try {
    validateRuntimeEnvironment();
  } catch (error) {
    if (!(error instanceof InvalidRuntimeEnvironmentError) || insecureTestModeEnabled()) throw error;
    console.error(`${error.message}\nYuyu refuses to start with this configuration. Fix every problem above (npm run production:check lists the same checks) and start the server again.`);
    process.exit(1);
  }
}

/**
 * Say so when a production server runs with transport checks switched off.
 * Called from instrumentation.ts after the alert forwarding is installed, so
 * the line reaches the server log and the operational alerts webhook. Insecure
 * test mode on anything but a CI runner is logged as an error on every start:
 * it must never be a silent state of a server that people can reach.
 */
export function announceRelaxedTransport() {
  if (process.env.NODE_ENV !== "production") return;
  const notice = relaxedTransportNotice();
  if (!notice) return;
  if (notice.loud) console.error(notice.text);
  else console.warn(notice.text);
}
