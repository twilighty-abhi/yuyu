/**
 * Quality rules for the application secrets. One implementation, used by both
 * the production preflight (scripts/check-production-env.mjs) and the server
 * startup check (lib/env.ts), so the two cannot disagree.
 *
 * Length and base64 format are checked by the callers. These rules catch what a
 * length check cannot: a placeholder copied from a template, a value that is
 * public because this repository ships it, a value typed by hand, and one value
 * used for two purposes. Messages name the variable and never contain a value.
 */

export const APPLICATION_SECRET_NAMES = [
  "AUTH_SECRET",
  "CRON_SECRET",
  "HEALTHCHECK_SECRET",
  "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
  "MFA_ENCRYPTION_KEY",
];

const AES_KEY_NAMES = new Set(["NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MFA_ENCRYPTION_KEY"]);

/**
 * Every value this public repository ships, or has shipped, for one of the
 * variables above. Anyone can read them, so none can protect a deployment.
 * Add a line whenever a template, workflow, chart or document gains a literal
 * value; tests/unit/production-check-script.test.ts scans the templates and
 * workflows and fails when one is missing here.
 */
export const PUBLISHED_SECRET_VALUES = [
  // .env.example, AUTH_SECRET, before the template left it blank.
  "generate-with-openssl-rand-base64-32",
  // .env.staging.example, all five.
  "CHANGE_ME",
  // .github/workflows/ci.yml, build step.
  "ci-placeholder-not-used-at-build",
  // .github/workflows/quality.yml, test-mode server.
  "ci-only-not-a-production-secret-0123456789",
  "ci-cron-secret-not-for-production-0123456789",
  "ci-health-secret-not-for-production-012345",
  "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
  "ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA=",
];

const publishedValues = new Set(PUBLISHED_SECRET_VALUES.map(withoutPadding));

/** Words a generated secret does not contain but a template placeholder does. */
const placeholderWording = /change[-_ ]?me|placeholder|example|generate|replace[-_ ]?(?:me|this)|your[-_ ]?(?:secret|key)|not[-_ ](?:a|for)[-_ ]production/i;

/** Credentials that are not application secrets but must not double as one. */
const OTHER_CREDENTIAL_NAMES = ["S3_SECRET_ACCESS_KEY", "SMTP_PASSWORD", "AUTH_GOOGLE_SECRET"];
const CREDENTIAL_URL_NAMES = ["DATABASE_URL", "REDIS_URL"];

const GENERATE_HINT = "generate a new one with `openssl rand -base64 32`";

function withoutPadding(value) {
  return value.replace(/=+$/, "");
}

/**
 * True for a sequence no random generator would produce: fewer than eight
 * different symbols, one block repeated, or mostly a run of neighbouring
 * symbols (0123..., abcd..., aaaa...). The thresholds leave a wide margin for
 * real values: a random 32-character hexadecimal string, the weakest common
 * format, fails with a probability below one in ten million.
 *
 * @param {ArrayLike<number>} symbols character codes or key bytes
 */
export function isPredictableSequence(symbols) {
  const units = Array.from(symbols);
  if (new Set(units).size < 8) return true;
  // One block repeated, also with a short prefix or suffix ("word" four times
  // plus two digits): most positions equal the one a period earlier.
  for (let period = 1; period <= units.length >> 1; period += 1) {
    let repeats = 0;
    for (let index = period; index < units.length; index += 1) if (units[index] === units[index - period]) repeats += 1;
    if (repeats >= (units.length - period) * 0.75) return true;
  }
  let neighbours = 0;
  for (let index = 1; index < units.length; index += 1) {
    if (Math.abs(units[index] - units[index - 1]) <= 1) neighbours += 1;
  }
  return neighbours >= (units.length - 1) * 0.75;
}

/**
 * Why one secret value is unacceptable, or null.
 *
 * @param {string} name
 * @param {string} value trimmed, non-empty
 * @returns {string | null}
 */
function weakness(name, value) {
  if (publishedValues.has(withoutPadding(value))) {
    return `${name} is a placeholder published in the Yuyu repository (templates, CI workflows); anyone can read it, ${GENERATE_HINT}.`;
  }
  if (placeholderWording.test(value)) {
    return `${name} looks like a template placeholder, not a generated secret; ${GENERATE_HINT}.`;
  }
  const symbols = AES_KEY_NAMES.has(name)
    ? Buffer.from(value, "base64")
    : Array.from(value, (character) => character.codePointAt(0) ?? 0);
  if (isPredictableSequence(symbols)) {
    return `${name} is predictable (too few different characters, a repeated block, or a run of consecutive characters); ${GENERATE_HINT}.`;
  }
  return null;
}

function urlPassword(value) {
  try {
    return decodeURIComponent(new URL(value).password);
  } catch {
    return "";
  }
}

/**
 * Problems with the application secrets in `source`, as printable sentences.
 * An empty array means the values pass. Missing variables are not reported
 * here; the callers do that.
 *
 * `allowPublishedTestValues` is for the CI production-build test mode
 * (`CI=true` with `ALLOW_INSECURE_PRODUCTION_TESTS=1`), which runs on the
 * throwaway values committed in the workflow. It skips the placeholder and
 * predictability rules only. One value for two secrets is refused in every mode.
 *
 * @param {Record<string, string | undefined>} source
 * @param {{ allowPublishedTestValues?: boolean }} [options]
 * @returns {string[]}
 */
export function applicationSecretProblems(source, { allowPublishedTestValues = false } = {}) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Array<[string, string]>} */
  const secrets = [];
  for (const name of APPLICATION_SECRET_NAMES) {
    const value = source[name]?.trim();
    if (value) secrets.push([name, value]);
  }

  if (!allowPublishedTestValues) {
    for (const [name, value] of secrets) {
      const problem = weakness(name, value);
      if (problem) problems.push(problem);
    }
  }

  for (let first = 0; first < secrets.length; first += 1) {
    for (let second = first + 1; second < secrets.length; second += 1) {
      if (secrets[first][1] === secrets[second][1]) {
        problems.push(`${secrets[first][0]} and ${secrets[second][0]} have the same value; every secret needs its own independently generated value.`);
      }
    }
  }

  /** @type {Array<[string, string]>} */
  const otherCredentials = [];
  for (const name of OTHER_CREDENTIAL_NAMES) {
    const value = source[name]?.trim();
    if (value) otherCredentials.push([name, value]);
  }
  for (const name of CREDENTIAL_URL_NAMES) {
    const password = urlPassword(source[name]?.trim() ?? "");
    if (password) otherCredentials.push([`the password in ${name}`, password]);
  }
  for (const [name, value] of secrets) {
    for (const [otherName, otherValue] of otherCredentials) {
      if (value === otherValue) {
        problems.push(`${name} has the same value as ${otherName}; every secret needs its own independently generated value.`);
      }
    }
  }

  return problems;
}
