import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { getSuperAdminAuthenticatorState } from "@/lib/superAdminPosture";

// The release check (scripts/check-instance-secrets.mjs) and the application
// helper must agree, against a real database, on whether the SUPER_ADMIN_EMAIL
// account has an authenticator.
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const userId = `sa_posture_${suffix}`;
const storedEmail = `sa-posture-${suffix}@example.test`;
const configuredEmail = `SA-Posture-${suffix}@Example.test`;
const script = path.join(process.cwd(), "scripts/check-instance-secrets.mjs");
const key = process.env.MFA_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");

function runCheck(superAdminEmail?: string) {
  return spawnSync(process.execPath, [script], {
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "",
      DATABASE_URL: process.env.DATABASE_URL ?? "",
      MFA_ENCRYPTION_KEY: key,
      ...(superAdminEmail ? { SUPER_ADMIN_EMAIL: superAdminEmail } : {}),
    },
    encoding: "utf8",
  });
}

async function appState() {
  const before = process.env.SUPER_ADMIN_EMAIL;
  process.env.SUPER_ADMIN_EMAIL = configuredEmail;
  try {
    return await getSuperAdminAuthenticatorState();
  } finally {
    if (before === undefined) delete process.env.SUPER_ADMIN_EMAIL;
    else process.env.SUPER_ADMIN_EMAIL = before;
  }
}

describe.sequential("super-admin authenticator posture", () => {
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it("says nothing when no super-admin is configured", () => {
    const result = runCheck();
    expect(result.stderr).not.toMatch(/SUPER_ADMIN_EMAIL/);
  });

  it("warns that the account does not exist yet", async () => {
    expect(await appState()).toBe("no-account");
    expect(runCheck(configuredEmail).stderr).toMatch(/Warning: no account exists yet for SUPER_ADMIN_EMAIL/);
  });

  it("warns, without failing or naming the account, while it has no authenticator", async () => {
    await prisma.user.create({ data: { id: userId, name: "Posture test", email: storedEmail, emailVerified: new Date() } });
    expect(await appState()).toBe("missing");

    const baseline = runCheck();
    const result = runCheck(configuredEmail);
    expect(result.stderr).toMatch(/Warning: the SUPER_ADMIN_EMAIL account has no authenticator/);
    expect(result.status).toBe(baseline.status);
    expect(`${result.stdout}${result.stderr}`.toLowerCase()).not.toContain(suffix);
  });

  it("is quiet once the account has an authenticator", async () => {
    await prisma.user.update({ where: { id: userId }, data: { mfaEnabledAt: new Date() } });
    expect(await appState()).toBe("enrolled");
    expect(runCheck(configuredEmail).stderr).not.toMatch(/SUPER_ADMIN_EMAIL/);
  });
});
