import { applicationSecretProblems } from "./production-secret-rules.mjs";
import { databaseTlsStatus } from "./database-tls-rules.mjs";
import { insecureTestModeEnabled, insecureTestModeRefusal, isLocalServiceHost, plaintextLocalServicesEnabled, relaxedTransportNotice } from "./transport-relaxations.mjs";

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

// Every problem is collected and reported together, so one run lists all the
// fixes a configuration needs. Checks of a value that is missing are skipped:
// the missing-configuration line already names it.
/** @type {string[]} */
const problems = [];
const present = (key) => Boolean(process.env[key]?.trim());

if (missing.length > 0) {
  problems.push(`Missing required production configuration: ${missing.join(", ")}`);
}

// CI=true with ALLOW_INSECURE_PRODUCTION_TESTS=1 switches off every transport
// check below. It exists for the automated tests of a production build, which
// pass --allow-insecure-test-mode; anywhere else the preflight refuses it, so a
// deployment copied from a test configuration cannot pass with a green result.
// Outside a GitHub Actions runner the server refuses the pair altogether unless
// ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY=1 is also set, and so does this check.
const insecureTestRefusal = insecureTestModeRefusal();
if (insecureTestRefusal) problems.push(insecureTestRefusal);
if (insecureTestModeEnabled() && !process.argv.slice(2).includes("--allow-insecure-test-mode")) {
  problems.push([
    "CI=true with ALLOW_INSECURE_PRODUCTION_TESTS=1 is the insecure test mode of the automated production-build tests: it switches off HTTPS and TLS checks for every service.",
    "Remove both variables from a deployment (a single-host staging stack needs ALLOW_PLAINTEXT_LOCAL_SERVICES=1 instead).",
    "Automated tests run this check with --allow-insecure-test-mode.",
  ].join("\n"));
}

for (const key of ["AUTH_SECRET", "CRON_SECRET", "HEALTHCHECK_SECRET"]) {
  if (present(key) && process.env[key].trim().length < 32) {
    problems.push(`${key} must be at least 32 characters.`);
  }
}

for (const key of ["NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MFA_ENCRYPTION_KEY"]) {
  if (!present(key)) continue;
  const value = process.env[key];
  const decoded = Buffer.from(value, "base64");
  const normalized = value.replace(/=+$/, "");
  const allowedLengths = key === "MFA_ENCRYPTION_KEY" ? [32] : [16, 24, 32];
  if (!allowedLengths.includes(decoded.length) || decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    problems.push(`${key} must be valid base64 with the required AES key length.`);
  }
}

// A long value is not yet a secret: refuse placeholders this repository
// publishes, hand-typed values, and one value used for two secrets. The server
// applies the same rules at startup (lib/env.ts). The CI production-build test
// mode may run on the throwaway values committed in the workflow.
const publishedTestValuesAllowed = insecureTestModeEnabled();
problems.push(...applicationSecretProblems(process.env, { allowPublishedTestValues: publishedTestValuesAllowed }));

if (hasSmtpFallback && process.env.SMTP_ALLOW_UNAUTHENTICATED !== "1" && (!process.env.SMTP_USER?.trim() || !process.env.SMTP_PASSWORD?.trim())) {
  problems.push("SMTP requires credentials unless SMTP_ALLOW_UNAUTHENTICATED=1 is explicitly set.");
}

if (Boolean(process.env.S3_ACCESS_KEY_ID) !== Boolean(process.env.S3_SECRET_ACCESS_KEY)) {
  problems.push("Configure both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither when using an IAM role.");
}

if (mobileGoogleClientIds.some((id) => !/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(id))) {
  problems.push("GOOGLE_MOBILE_CLIENT_IDS must be a comma-separated list of Google OAuth client ids ending in .apps.googleusercontent.com.");
}

if (present("TRUSTED_PROXY_IP_HEADER") && !["cf-connecting-ip", "x-forwarded-for", "x-real-ip"].includes(process.env.TRUSTED_PROXY_IP_HEADER)) {
  problems.push("TRUSTED_PROXY_IP_HEADER must be cf-connecting-ip, x-forwarded-for, or x-real-ip.");
}
// The client address is the X-Forwarded-For entry TRUSTED_PROXY_HOPS places
// from the right (lib/clientIp.ts, docs/CONFIGURATION.md "Client address behind proxies").
const trustedProxyHops = process.env.TRUSTED_PROXY_HOPS?.trim() ?? "";
if (trustedProxyHops && !/^(?:[1-9]|10)$/.test(trustedProxyHops)) {
  problems.push("TRUSTED_PROXY_HOPS must be a whole number from 1 to 10: the number of trusted proxies that append to X-Forwarded-For.");
}
if (process.env.TRUSTED_PROXY_IP_HEADER === "x-forwarded-for" && !trustedProxyHops) {
  console.warn("WARNING: TRUSTED_PROXY_HOPS is not set, so the last X-Forwarded-For entry (one proxy) is used. Behind a CDN or a second proxy every visitor would share one rate-limit identity; see docs/CONFIGURATION.md and run its forged-header check after deploying.");
}

/** @param {string} key */
function urlOf(key) {
  if (!present(key)) return null;
  try {
    return new URL(process.env[key]);
  } catch {
    problems.push(`${key} must be a valid URL.`);
    return null;
  }
}

{
  const authUrl = urlOf("AUTH_URL");
  const baseUrl = urlOf("NEXT_PUBLIC_BASE_URL");
  const databaseUrl = urlOf("DATABASE_URL");
  const redisUrl = urlOf("REDIS_URL");
  const s3Endpoint = urlOf("S3_ENDPOINT");
  const insecureCiTest = insecureTestModeEnabled();
  // ALLOW_PLAINTEXT_LOCAL_SERVICES=1 lifts TLS for a backing service on the same host or container network, and nothing else.
  const localPlaintext = (url) => plaintextLocalServicesEnabled() && isLocalServiceHost(url.hostname);
  if (authUrl && baseUrl && ((!insecureCiTest && (authUrl.protocol !== "https:" || baseUrl.protocol !== "https:")) || authUrl.origin !== baseUrl.origin)) {
    problems.push("AUTH_URL and NEXT_PUBLIC_BASE_URL must be the same HTTPS origin.");
  }
  if (databaseUrl && !insecureCiTest && !localPlaintext(databaseUrl)) {
    const databaseTls = databaseTlsStatus(process.env.DATABASE_URL, { allowUnverified: process.env.DATABASE_TLS_ALLOW_UNVERIFIED === "1" });
    if (databaseTls.error) problems.push(databaseTls.error);
    if (databaseTls.warning) console.warn(databaseTls.warning);
  }
  if (redisUrl && !insecureCiTest && redisUrl.protocol !== "rediss:" && !(redisUrl.protocol === "redis:" && localPlaintext(redisUrl))) {
    problems.push("REDIS_URL must use TLS (rediss://) in production.");
  }
  if (s3Endpoint && !insecureCiTest && s3Endpoint.protocol !== "https:" && !(s3Endpoint.protocol === "http:" && localPlaintext(s3Endpoint))) {
    problems.push("S3_ENDPOINT must use HTTPS in production.");
  }
  // Development/test only: lets organisation webhooks reach http and private
  // addresses. The production server ignores it outside CI test mode.
  if (!insecureCiTest && process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS?.trim() && process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS.trim() !== "0") {
    problems.push("WEBHOOKS_ALLOW_PRIVATE_TARGETS is for development and tests only; remove it from production.");
  }
}

if (problems.length > 0) {
  console.error(`Production environment preflight failed (${problems.length} ${problems.length === 1 ? "problem" : "problems"}):`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

if (!hasSmtpFallback) {
  console.warn("Note: no SMTP_SERVICE/SMTP_HOST fallback is set. Email is sent only once SMTP is configured in Super admin -> Settings.");
}

if (hasGoogleFallback && mobileGoogleClientIds.length === 0) {
  console.warn("Note: Google sign-in is configured but GOOGLE_MOBILE_CLIENT_IDS is not set. Google sign-in in the Yuyu mobile apps stays off until it lists their Android and iOS OAuth client ids.");
}

// A passed preflight must not hide that the checks above were switched off.
const relaxed = relaxedTransportNotice();
if (relaxed) console.warn(`${relaxed.loud ? "WARNING: " : ""}${relaxed.text}`);

console.log(relaxed && insecureTestModeEnabled()
  ? "Production environment preflight passed IN INSECURE TEST MODE: transport security was not checked."
  : "Production environment preflight passed.");
