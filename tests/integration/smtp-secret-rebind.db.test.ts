import net from "node:net";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The saved SMTP password and Google client secret are write-only. A blank
 * secret field keeps the stored value only while the destination it was
 * entered for stays the same; otherwise a super-admin session could point
 * SMTP at a server it runs and read the password from the next test email.
 */

const env = vi.hoisted(() => {
  process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 9).toString("base64");
  return { superAdmin: { id: "", email: "" } };
});
vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: async () => ({ user: env.superAdmin }) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { saveInstanceServiceSettings, sendInstanceTestEmail } from "@/app/actions/instance-settings";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const SMTP_USER = "relay-user@example.test";
const SMTP_PASSWORD = `apis-secret-${suffix}`;

/** An SMTP server that accepts any login and records the credentials it was given. */
function capturingSmtp(captured: string[]) {
  return net.createServer((sock) => {
    let buffer = "";
    let stage = "";
    const reply = (line: string) => sock.write(`${line}\r\n`);
    reply("220 attacker ESMTP");
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (stage === "user") { stage = "pass"; reply("334 UGFzc3dvcmQ6"); continue; }
        if (stage === "pass") { stage = ""; captured.push(Buffer.from(line, "base64").toString()); reply("235 ok"); continue; }
        const cmd = line.toUpperCase();
        if (cmd.startsWith("EHLO")) sock.write("250-attacker\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (cmd.startsWith("AUTH PLAIN")) { captured.push(Buffer.from(line.split(" ")[2] ?? "", "base64").toString().split("\0")[2] ?? ""); reply("235 ok"); }
        else if (cmd.startsWith("AUTH LOGIN")) { stage = "user"; reply("334 VXNlcm5hbWU6"); }
        else if (cmd === "DATA") reply("354 go");
        else if (line === ".") reply("250 queued");
        else if (cmd === "QUIT") { reply("221 bye"); sock.end(); }
        else reply("250 OK");
      }
    });
    sock.on("error", () => undefined);
  });
}

const captured: string[] = [];
const attacker = capturingSmtp(captured);
let attackerPort = 0;

beforeAll(async () => {
  attackerPort = await new Promise<number>((resolve) => attacker.listen(0, "127.0.0.1", () => resolve((attacker.address() as AddressInfo).port)));
  const user = await prisma.user.create({ data: { email: `apis-smtp-admin-${suffix}@example.test`, name: "SMTP admin", emailVerified: new Date() } });
  env.superAdmin = { id: user.id, email: user.email! };
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
});

beforeEach(async () => {
  captured.length = 0;
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: env.superAdmin.id } });
});

afterAll(async () => {
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: env.superAdmin.id } });
  await prisma.user.delete({ where: { id: env.superAdmin.id } });
  await prisma.$disconnect();
  attacker.close();
});

const relay = { smtpHost: "smtp.real-relay.example.test", smtpPort: 587, smtpSecure: false, smtpUser: SMTP_USER, smtpAllowUnauthenticated: false };
const storedPassword = async () => (await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { smtpPasswordEncrypted: true } }))?.smtpPasswordEncrypted ?? null;
const lastAudit = () => prisma.auditEvent.findFirst({ where: { actorUserId: env.superAdmin.id, action: "INSTANCE_SERVICE_SETTINGS_UPDATED" }, orderBy: { createdAt: "desc" } });

describe("write-only SMTP password and Google client secret", () => {
  it("refuses a new host without the password, and never sends the saved password to it", async () => {
    await expect(saveInstanceServiceSettings({ ...relay, smtpPassword: SMTP_PASSWORD })).resolves.toEqual({ ok: true });
    const saved = await storedPassword();
    expect(saved).not.toBeNull();

    const changed = await saveInstanceServiceSettings({ ...relay, smtpHost: "127.0.0.1", smtpPort: attackerPort, smtpPassword: "" });
    expect(changed).toMatchObject({ ok: false, error: expect.stringContaining("Enter the SMTP password again") });
    const row = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID }, select: { smtpHost: true, smtpPasswordEncrypted: true } });
    expect(row).toEqual({ smtpHost: relay.smtpHost, smtpPasswordEncrypted: saved });

    // The test email still goes to the saved relay (unreachable here), never to the new host.
    await sendInstanceTestEmail();
    expect(captured).not.toContain(SMTP_PASSWORD);
  });

  it.each([
    ["port", { smtpPort: 2525 }],
    ["TLS setting", { smtpSecure: true }],
    ["username", { smtpUser: "someone-else@example.test" }],
    ["service", { smtpService: "gmail", smtpHost: undefined, smtpPort: undefined }],
  ])("asks for the password again when only the %s changes", async (_label, change) => {
    await expect(saveInstanceServiceSettings({ ...relay, smtpPassword: SMTP_PASSWORD })).resolves.toEqual({ ok: true });
    await expect(saveInstanceServiceSettings({ ...relay, ...change, smtpPassword: "" })).resolves.toMatchObject({ ok: false });
  });

  it("keeps the password for the same destination, and accepts a new destination with a new password", async () => {
    await expect(saveInstanceServiceSettings({ ...relay, smtpPassword: SMTP_PASSWORD })).resolves.toEqual({ ok: true });
    const saved = await storedPassword();
    // Same server, different case and a sender change: the password stays.
    await expect(saveInstanceServiceSettings({ ...relay, smtpHost: "SMTP.Real-Relay.example.test", emailFrom: "Events <events@example.test>", smtpPassword: "" })).resolves.toEqual({ ok: true });
    expect(await storedPassword()).toBe(saved);
    expect((await lastAudit())?.metadata).toMatchObject({ smtpServerChanged: false, smtpPasswordChanged: false });

    await expect(saveInstanceServiceSettings({ ...relay, smtpHost: "smtp.new-relay.example.test", smtpPassword: `${SMTP_PASSWORD}-new` })).resolves.toEqual({ ok: true });
    expect(await storedPassword()).not.toBe(saved);
    const audit = await lastAudit();
    expect(audit?.metadata).toMatchObject({ smtpServerChanged: true, smtpPasswordChanged: true });
    expect(JSON.stringify(audit)).not.toContain(SMTP_PASSWORD);
  });

  it("asks for the Google client secret again when the client ID changes", async () => {
    const google = { smtpSecure: false, smtpAllowUnauthenticated: false, googleClientId: "first-client.apps.googleusercontent.com", googleClientSecret: `google-secret-${suffix}` };
    await expect(saveInstanceServiceSettings(google)).resolves.toEqual({ ok: true });
    const secret = async () => (await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID }, select: { googleClientSecretEncrypted: true } })).googleClientSecretEncrypted;
    const saved = await secret();
    await expect(saveInstanceServiceSettings({ ...google, googleClientSecret: "" })).resolves.toEqual({ ok: true });
    expect(await secret()).toBe(saved);
    await expect(saveInstanceServiceSettings({ ...google, googleClientId: "second-client.apps.googleusercontent.com", googleClientSecret: "" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining("client secret again") });
    expect(await secret()).toBe(saved);
    await expect(saveInstanceServiceSettings({ ...google, googleClientId: "second-client.apps.googleusercontent.com", googleClientSecret: `${google.googleClientSecret}-2` })).resolves.toEqual({ ok: true });
    expect((await lastAudit())?.metadata).toMatchObject({ googleClientIdChanged: true, googleSecretChanged: true });
  });
});
