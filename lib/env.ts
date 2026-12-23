import "server-only";

import { z } from "@/lib/zod";
import { applicationSecretProblems } from "../scripts/production-secret-rules.mjs";
import { databaseTlsStatus } from "../scripts/database-tls-rules.mjs";
import { isLocalServiceHost, plaintextLocalServicesEnabled, relaxedTransportNotice } from "../scripts/transport-relaxations.mjs";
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
  // Single-host staging stacks only: plaintext to backing services on the same host or container network (scripts/transport-relaxations.mjs).
  ALLOW_PLAINTEXT_LOCAL_SERVICES: z.enum(["0", "1"]).optional(),
  // Development/test only; ignored by a production server outside CI test mode (lib/webhooks/urlSafety.ts).
  WEBHOOKS_ALLOW_PRIVATE_TARGETS: z.enum(["0", "1"]).optional(),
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

function issueMessages(error: z.ZodError) {
  return error.issues.map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`);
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
  const parsed = envSchema.safeParse(environmentValues());
  const missing = ["AUTH_URL", "NEXT_PUBLIC_BASE_URL", "REDIS_URL", "CRON_SECRET", "HEALTHCHECK_SECRET", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MFA_ENCRYPTION_KEY", "TRUSTED_PROXY_IP_HEADER", "S3_BUCKET", "S3_REGION"]
    .filter((key) => !process.env[key]?.trim());
  if (Boolean(process.env.S3_ACCESS_KEY_ID) !== Boolean(process.env.S3_SECRET_ACCESS_KEY)) {
    missing.push("both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither when using an IAM role");
  }
  if (!parsed.success || missing.length > 0) {
    const details = [...(parsed.success ? [] : issueMessages(parsed.error)), ...missing.map((key) => `${key}: required in production`)];
    throw new Error(`Invalid production environment configuration: ${details.join("; ")}`);
  }
  const insecureCiTest = process.env.CI === "true" && process.env.ALLOW_INSECURE_PRODUCTION_TESTS === "1";
  // Same rules as `npm run production:check`: no published placeholder, no
  // hand-typed value, no value shared by two secrets. Refusing to start is
  // deliberate, because a server that runs on a public AUTH_SECRET accepts
  // forged sessions.
  const secretProblems = applicationSecretProblems(process.env, { allowPublishedTestValues: insecureCiTest });
  if (secretProblems.length > 0) {
    throw new Error(`Invalid production environment configuration: ${secretProblems.join(" ")}`);
  }
  const baseUrl = new URL(process.env.NEXT_PUBLIC_BASE_URL!);
  const authUrl = new URL(process.env.AUTH_URL!);
  if ((!insecureCiTest && (baseUrl.protocol !== "https:" || authUrl.protocol !== "https:")) || baseUrl.origin !== authUrl.origin) {
    throw new Error("AUTH_URL and NEXT_PUBLIC_BASE_URL must be the same HTTPS origin in production.");
  }
  const databaseUrl = new URL(process.env.DATABASE_URL!);
  // ALLOW_PLAINTEXT_LOCAL_SERVICES=1 lifts TLS for a backing service on the same host or container network, and nothing else.
  const localPlaintext = (url: URL) => plaintextLocalServicesEnabled() && isLocalServiceHost(url.hostname);
  // Prisma, not libpq, decides what the TLS parameters mean: see scripts/database-tls-rules.mjs.
  const databaseTls = localPlaintext(databaseUrl)
    ? { error: null, warning: null }
    : databaseTlsStatus(process.env.DATABASE_URL!, { allowUnverified: process.env.DATABASE_TLS_ALLOW_UNVERIFIED === "1" });
  if (!insecureCiTest && databaseTls.error) {
    throw new Error(databaseTls.error);
  }
  if (!insecureCiTest && databaseTls.warning) console.warn(databaseTls.warning);
  const redisUrl = new URL(process.env.REDIS_URL!);
  if (!insecureCiTest && redisUrl.protocol !== "rediss:" && !(redisUrl.protocol === "redis:" && localPlaintext(redisUrl))) {
    throw new Error("REDIS_URL must use TLS (rediss://) in production.");
  }
  const s3Endpoint = process.env.S3_ENDPOINT ? new URL(process.env.S3_ENDPOINT) : null;
  if (!insecureCiTest && s3Endpoint && s3Endpoint.protocol !== "https:" && !(s3Endpoint.protocol === "http:" && localPlaintext(s3Endpoint))) {
    throw new Error("S3_ENDPOINT must use HTTPS in production.");
  }
  for (const value of (process.env.ALLOWED_EMBED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean)) {
    let origin: URL;
    try {
      origin = new URL(value);
    } catch {
      throw new Error("ALLOWED_EMBED_ORIGINS must contain valid origins only.");
    }
    if (origin.origin !== value || (!insecureCiTest && origin.protocol !== "https:")) {
      throw new Error("ALLOWED_EMBED_ORIGINS must contain exact HTTPS origins without paths.");
    }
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
