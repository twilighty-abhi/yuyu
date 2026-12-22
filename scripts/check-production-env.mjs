const required = [
  "DATABASE_URL",
  "AUTH_SECRET",
  "AUTH_URL",
  "NEXT_PUBLIC_BASE_URL",
  "REDIS_URL",
  "CRON_SECRET",
  "HEALTHCHECK_SECRET",
  "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
  "MFA_ENCRYPTION_KEY",
  "TRUSTED_PROXY_IP_HEADER",
  "S3_BUCKET",
  "S3_REGION",
];

// SMTP (EMAIL_FROM, SMTP_*) and Google SSO (AUTH_GOOGLE_*) are not required
// here: Super admin -> Settings stores them in the database, and that copy
// overrides the environment at send/sign-in time. This preflight cannot see the
// database, so it only reports whether an environment fallback exists. Use
// scripts/check-instance-secrets.mjs to confirm that MFA_ENCRYPTION_KEY can
// decrypt the secrets already saved in the panel.
const missing = required.filter((key) => !process.env[key]?.trim());
const hasSmtpFallback = Boolean(process.env.SMTP_SERVICE?.trim() || process.env.SMTP_HOST?.trim());
// Mobile Google sign-in is off unless GOOGLE_MOBILE_CLIENT_IDS lists the apps'
// OAuth client ids (lib/googleSignIn.ts). Only an environment Google client is
// visible here; a client saved in Super admin -> Settings needs the same list.
const hasGoogleFallback = Boolean(process.env.AUTH_GOOGLE_ID?.trim() || process.env.GOOGLE_CLIENT_ID?.trim());
const mobileGoogleClientIds = (process.env.GOOGLE_MOBILE_CLIENT_IDS ?? "").split(",").map((value) => value.trim()).filter(Boolean);

if (missing.length > 0) {
  console.error(`Missing required production configuration: ${missing.join(", ")}`);
  process.exit(1);
}

for (const key of ["AUTH_SECRET", "CRON_SECRET", "HEALTHCHECK_SECRET"]) {
  if (process.env[key].trim().length < 32) {
    console.error(`${key} must be at least 32 characters.`);
    process.exit(1);
  }
}

for (const key of ["NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MFA_ENCRYPTION_KEY"]) {
  const value = process.env[key];
  const decoded = Buffer.from(value, "base64");
  const normalized = value.replace(/=+$/, "");
  const allowedLengths = key === "MFA_ENCRYPTION_KEY" ? [32] : [16, 24, 32];
  if (!allowedLengths.includes(decoded.length) || decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    console.error(`${key} must be valid base64 with the required AES key length.`);
    process.exit(1);
  }
}

if (hasSmtpFallback && process.env.SMTP_ALLOW_UNAUTHENTICATED !== "1" && (!process.env.SMTP_USER?.trim() || !process.env.SMTP_PASSWORD?.trim())) {
  console.error("SMTP requires credentials unless SMTP_ALLOW_UNAUTHENTICATED=1 is explicitly set.");
  process.exit(1);
}

if (Boolean(process.env.S3_ACCESS_KEY_ID) !== Boolean(process.env.S3_SECRET_ACCESS_KEY)) {
  console.error("Configure both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither when using an IAM role.");
  process.exit(1);
}

if (mobileGoogleClientIds.some((id) => !/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(id))) {
  console.error("GOOGLE_MOBILE_CLIENT_IDS must be a comma-separated list of Google OAuth client ids ending in .apps.googleusercontent.com.");
  process.exit(1);
}

if (!["cf-connecting-ip", "x-forwarded-for", "x-real-ip"].includes(process.env.TRUSTED_PROXY_IP_HEADER)) {
  console.error("TRUSTED_PROXY_IP_HEADER must be cf-connecting-ip, x-forwarded-for, or x-real-ip.");
  process.exit(1);
}
// The client address is the X-Forwarded-For entry TRUSTED_PROXY_HOPS places
// from the right (lib/clientIp.ts, docs/CONFIGURATION.md "Client address behind proxies").
const trustedProxyHops = process.env.TRUSTED_PROXY_HOPS?.trim() ?? "";
if (trustedProxyHops && !/^(?:[1-9]|10)$/.test(trustedProxyHops)) {
  console.error("TRUSTED_PROXY_HOPS must be a whole number from 1 to 10: the number of trusted proxies that append to X-Forwarded-For.");
  process.exit(1);
}
if (process.env.TRUSTED_PROXY_IP_HEADER === "x-forwarded-for" && !trustedProxyHops) {
  console.warn("WARNING: TRUSTED_PROXY_HOPS is not set, so the last X-Forwarded-For entry (one proxy) is used. Behind a CDN or a second proxy every visitor would share one rate-limit identity; see docs/CONFIGURATION.md and run its forged-header check after deploying.");
}

try {
  const authUrl = new URL(process.env.AUTH_URL);
  const baseUrl = new URL(process.env.NEXT_PUBLIC_BASE_URL);
  const databaseUrl = new URL(process.env.DATABASE_URL);
  const redisUrl = new URL(process.env.REDIS_URL);
  const s3Endpoint = process.env.S3_ENDPOINT ? new URL(process.env.S3_ENDPOINT) : null;
  const insecureCiTest = process.env.CI === "true" && process.env.ALLOW_INSECURE_PRODUCTION_TESTS === "1";
  if ((!insecureCiTest && (authUrl.protocol !== "https:" || baseUrl.protocol !== "https:")) || authUrl.origin !== baseUrl.origin) {
    throw new Error("AUTH_URL and NEXT_PUBLIC_BASE_URL must be the same HTTPS origin.");
  }
  if (!insecureCiTest && !["require", "verify-ca", "verify-full"].includes(databaseUrl.searchParams.get("sslmode") ?? "")) {
    throw new Error("DATABASE_URL must require TLS using sslmode=require, verify-ca, or verify-full.");
  }
  if (!insecureCiTest && redisUrl.protocol !== "rediss:") {
    throw new Error("REDIS_URL must use TLS (rediss://) in production.");
  }
  if (!insecureCiTest && s3Endpoint && s3Endpoint.protocol !== "https:") {
    throw new Error("S3_ENDPOINT must use HTTPS in production.");
  }
  // Development/test only: lets organisation webhooks reach http and private
  // addresses. The production server ignores it outside CI test mode.
  if (!insecureCiTest && process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS?.trim() && process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS.trim() !== "0") {
    throw new Error("WEBHOOKS_ALLOW_PRIVATE_TARGETS is for development and tests only; remove it from production.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid production URLs.");
  process.exit(1);
}

if (!hasSmtpFallback) {
  console.warn("Note: no SMTP_SERVICE/SMTP_HOST fallback is set. Email is sent only once SMTP is configured in Super admin -> Settings.");
}

if (hasGoogleFallback && mobileGoogleClientIds.length === 0) {
  console.warn("Note: Google sign-in is configured but GOOGLE_MOBILE_CLIENT_IDS is not set. Google sign-in in the Yuyu mobile apps stays off until it lists their Android and iOS OAuth client ids.");
}

console.log("Production environment preflight passed.");
