/**
 * A password chosen by whoever registered an address first must not be
 * activated by the mailbox owner's verification click. Runs the real actions,
 * the real credential verifier and the real limiter (process memory store)
 * against PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

const edge = vi.hoisted(() => {
  // Never talk to a real Redis from this file; use the in-process limiter.
  process.env.REDIS_URL = "";
  process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";
  process.env.AUTH_SECRET = "integration-auth-secret-with-at-least-32-characters";
  process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  return {
    ip: "198.51.100.20",
    verificationMails: [] as { to: string; verificationUrl: string }[],
    resetMails: [] as { to: string; resetUrl: string }[],
  };
});

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": edge.ip }) }));
vi.mock("@/lib/outbox", () => ({
  enqueueEmailVerification: async (_client: unknown, payload: { to: string; verificationUrl: string }) => { edge.verificationMails.push(payload); },
  enqueuePasswordReset: async (_client: unknown, payload: { to: string; resetUrl: string }) => { edge.resetMails.push(payload); },
}));

import { confirmEmailVerification, resendEmailVerification, signUpWithPassword } from "@/app/actions/auth";
import { confirmPasswordReset, requestPasswordReset } from "@/app/actions/password-reset";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { prisma } from "@/lib/db";

const run = randomUUID().replace(/-/g, "").slice(0, 12);
const address = (label: string) => `verify-pw-${label}-${run}@example.test`;
const tokenFrom = (url: string) => new URL(url).searchParams.get("token")!;
let nextIp = 30;
const freshIp = () => { edge.ip = `203.0.113.${nextIp++}`; };

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email: { contains: `-${run}@example.test` } }, select: { id: true, email: true } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: users.map((user) => user.id) } } });
  await prisma.verificationToken.deleteMany({
    where: { identifier: { in: users.flatMap((user) => [`email-verification:${user.id}`, `reset:${user.email}`]) } },
  });
  await prisma.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
  await prisma.$disconnect();
});

describe.sequential("email verification needs the account password", () => {
  it("activates an account for the person who chose its password", async () => {
    const email = address("own");
    freshIp();
    expect((await signUpWithPassword({ name: "Person", email, password: "my-own-password-1" })).ok).toBe(true);
    const token = tokenFrom(edge.verificationMails.at(-1)!.verificationUrl);

    expect(await confirmEmailVerification({ token })).toMatchObject({ ok: false, error: "Enter your password to confirm your email." });
    expect(await confirmEmailVerification({ token, password: "my-own-password-1" })).toEqual({ ok: true, data: { verified: true } });
    // Single use.
    expect(await confirmEmailVerification({ token, password: "my-own-password-1" }))
      .toEqual({ ok: false, error: "This verification link is invalid or has expired." });
    freshIp();
    expect((await verifyPasswordCredentials({ email, password: "my-own-password-1" })).ok).toBe(true);
  });

  it("never activates a password pre-registered by someone else", async () => {
    const email = address("victim");
    const attackerPassword = "attacker-chosen-password";

    // The attacker registers the address first; the owner signs up later and asks for the link again.
    freshIp();
    expect((await signUpWithPassword({ name: "Owner", email, password: attackerPassword })).ok).toBe(true);
    freshIp();
    expect((await signUpWithPassword({ name: "Owner", email, password: "owner-chosen-password" })).ok).toBe(true);
    expect((await resendEmailVerification({ email })).ok).toBe(true);
    const token = tokenFrom(edge.verificationMails.at(-1)!.verificationUrl);

    // The owner holds the link but not the attacker's password: nothing is activated,
    // and the link stays usable in case of a typing mistake.
    const refused = await confirmEmailVerification({ token, password: "owner-chosen-password" });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("reset your password") });
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, emailVerified: true } });
    expect(user.emailVerified).toBeNull();
    // The resend kept the first link too: a new request never kills a live one.
    expect(await prisma.verificationToken.count({ where: { identifier: `email-verification:${user.id}` } })).toBe(2);
    freshIp();
    expect(await verifyPasswordCredentials({ email, password: attackerPassword })).toEqual({ ok: false, reason: "email_verification_required" });

    // Recovery by email verifies the inbox and replaces the password.
    freshIp();
    expect((await requestPasswordReset({ email })).ok).toBe(true);
    const reset = edge.resetMails.at(-1)!;
    expect(await confirmPasswordReset({ email, token: tokenFrom(reset.resetUrl), password: "owner-recovered-password" })).toEqual({ ok: true, data: { reset: true } });
    freshIp();
    expect((await verifyPasswordCredentials({ email, password: "owner-recovered-password" })).ok).toBe(true);
    freshIp();
    expect(await verifyPasswordCredentials({ email, password: attackerPassword })).toEqual({ ok: false, reason: "invalid" });
    // The old verification link died with the reset.
    expect(await prisma.verificationToken.count({ where: { identifier: `email-verification:${user.id}` } })).toBe(0);
  });

  it("stops password guessing through one link", async () => {
    const email = address("guess");
    freshIp();
    await signUpWithPassword({ name: "Person", email, password: "my-own-password-1" });
    const token = tokenFrom(edge.verificationMails.at(-1)!.verificationUrl);
    const answers: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      freshIp();
      const result = await confirmEmailVerification({ token, password: `guess-number-${i}` });
      answers.push(result.ok ? "ok" : result.error);
    }
    expect(answers.slice(0, 10).every((answer) => answer.includes("does not match"))).toBe(true);
    expect(answers.slice(10)).toEqual(["Too many attempts. Please try again later.", "Too many attempts. Please try again later."]);
  });
});
