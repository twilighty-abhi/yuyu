// Confirms that MFA_ENCRYPTION_KEY in this environment can decrypt the secrets
// already stored in the database: the Super admin -> Settings SMTP password,
// Google client secret, alert webhook URL and email-provider webhook secrets,
// plus enrolled TOTP seeds.
//
// Run it with exactly the environment the application receives (for example
// `node --env-file=/secure/path/yuyu.env scripts/check-instance-secrets.mjs`,
// or inside the migrator image/job). A failure means the key differs from the
// one that encrypted the data (rotated, or not identical on every replica/job).
// The application keeps running in that state, but email delivery, Google
// sign-in, alerts, and MFA step-up fail at use time.
//
// It also warns (without failing) when the SUPER_ADMIN_EMAIL account has no
// authenticator yet: until it enrols one, a sign-in to that account is enough
// to enrol one and open the super-admin area.
//
// It never prints a decrypted value, a ciphertext, or a user identifier.
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";

const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
const key = Buffer.from(raw, "base64");
if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
  console.error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  process.exit(1);
}

// Must match lib/instanceConfigSecrets.ts (domain-separated subkey; "v2" values carry their purpose
// as associated data, "v1" values from older releases none) and lib/mfa.ts ("v2" seeds: the seed
// subkey with the user id as associated data; "v1" seeds from older releases: the raw key), with the
// tag length pinned as in lib/aesGcm.ts.
const instanceKey = Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), "yuyu-instance-service-settings-v1", 32));
const seedKey = Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), "yuyu-mfa-seed-v2", 32));

function decrypts(value, aesKey, associatedData) {
  try {
    const [version, iv, tag, encrypted] = value.split(".");
    if (version !== (associatedData ? "v2" : "v1") || !iv || !tag || !encrypted) return false;
    const tagBytes = Buffer.from(tag, "base64url");
    if (tagBytes.length !== 16) return false;
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, Buffer.from(iv, "base64url"), { authTagLength: 16 });
    if (associatedData) decipher.setAAD(Buffer.from(associatedData, "utf8"));
    decipher.setAuthTag(tagBytes);
    Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]);
    return true;
  } catch {
    return false;
  }
}

// An instance setting: "v2" bound to its purpose (a value moved from another column fails), or "v1".
function instanceSecretDecrypts(value, purpose) {
  return value.startsWith("v2.") ? decrypts(value, instanceKey, `yuyu-instance-secret:v2:${purpose}`) : decrypts(value, instanceKey);
}

// A v2 seed also fails here when it sits on a different account than the one it was encrypted for.
function seedDecrypts(row) {
  return row.value.startsWith("v2.") ? decrypts(row.value, seedKey, `yuyu-mfa-seed:${row.id}`) : decrypts(row.value, key);
}

const prisma = new PrismaClient();
const failures = [];

try {
  // SELECT * tolerates a database that has not yet applied newer columns.
  const [settings] = await prisma.$queryRaw`SELECT * FROM "InstanceSetting" WHERE id = 'global'`;
  const fields = {
    smtpPasswordEncrypted: { label: "SMTP password", page: "Settings", purpose: "smtpPassword" },
    googleClientSecretEncrypted: { label: "Google client secret", page: "Settings", purpose: "googleClientSecret" },
    opsWebhookUrlEncrypted: { label: "Alert webhook URL", page: "Settings", purpose: "opsWebhookUrl" },
    bounceImapPasswordEncrypted: { label: "Bounce mailbox IMAP password", page: "Email", purpose: "bounceImapPassword" },
  };
  let checked = 0;
  for (const [column, { label, page, purpose }] of Object.entries(fields)) {
    const value = settings?.[column];
    if (typeof value !== "string" || !value) continue;
    checked += 1;
    if (!instanceSecretDecrypts(value, purpose)) failures.push(`${label} (Super admin -> ${page})`);
  }

  // Email-provider webhook secrets (Super admin -> Email). A database without
  // the table yet (migration not applied) has none to check.
  const providerSecrets = await prisma.$queryRaw`SELECT "provider"::text AS provider, "secretEncrypted" AS value FROM "EmailProviderWebhook" WHERE "secretEncrypted" IS NOT NULL`.catch(() => []);
  for (const row of providerSecrets) {
    checked += 1;
    if (!instanceSecretDecrypts(row.value, `emailProviderWebhookSecret:${row.provider}`)) failures.push(`${String(row.provider).toLowerCase()} webhook secret (Super admin -> Email)`);
  }

  // The id is only the associated data of v2 seeds; it is never printed.
  const seeds = await prisma.$queryRaw`SELECT "id", "mfaSecretEncrypted" AS value FROM "User" WHERE "mfaSecretEncrypted" IS NOT NULL`;
  const unreadableSeeds = seeds.filter((row) => !seedDecrypts(row)).length;
  if (unreadableSeeds > 0) failures.push(`${unreadableSeeds} of ${seeds.length} enrolled authenticator seed(s)`);

  if (failures.length > 0) {
    console.error(
      `MFA_ENCRYPTION_KEY cannot decrypt: ${failures.join("; ")}. ` +
        "Use the key that encrypted this data on every replica and job. If that key is lost, re-enter the affected " +
        "settings on the Super admin page named above and have affected users re-enrol MFA.",
    );
    process.exitCode = 1;
  } else {
    console.log(`Stored secrets decrypt with this MFA_ENCRYPTION_KEY (${checked} instance setting(s), ${seeds.length} MFA seed(s)).`);
  }

  // Posture warning, never a failure: a new instance cannot have enrolled yet,
  // so the exit code is unchanged. Keep the wording in step with
  // lib/superAdminPosture.ts. No address or identifier is printed.
  const superAdminEmail = process.env.SUPER_ADMIN_EMAIL?.trim();
  if (superAdminEmail) {
    const admins = await prisma.$queryRaw`SELECT "mfaEnabledAt" FROM "User" WHERE lower("email") = lower(${superAdminEmail})`;
    if (admins.length === 0) {
      console.warn("Warning: no account exists yet for SUPER_ADMIN_EMAIL. Create it, verify its email, and set up an authenticator in Account -> Security.");
    } else if (admins.some((row) => !row.mfaEnabledAt)) {
      console.warn(
        "Warning: the SUPER_ADMIN_EMAIL account has no authenticator. Until it sets one up in Account -> Security, " +
          "anyone who can sign in to that account can enrol their own and open the super-admin area.",
      );
    }
  }
} finally {
  await prisma.$disconnect();
}
