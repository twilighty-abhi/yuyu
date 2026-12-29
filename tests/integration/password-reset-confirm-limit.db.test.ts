/**
 * Reset requests for an address are open to anyone. They must not be able to
 * make the owner's valid reset link unusable. Runs the real actions and the
 * real limiter (process memory store) against PostgreSQL.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { afterAll, describe, expect, it, vi } from "vitest";

const edge = vi.hoisted(() => {
  // Never talk to a real Redis from this file; use the in-process limiter.
  process.env.REDIS_URL = "";
  process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";
  return { ip: "198.51.100.40", resetMails: [] as { to: string; resetUrl: string }[] };
});

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": edge.ip }) }));
vi.mock("@/lib/outbox", () => ({
  enqueuePasswordReset: async (_client: unknown, payload: { to: string; resetUrl: string }) => { edge.resetMails.push(payload); },
}));

import { confirmPasswordReset, requestPasswordReset } from "@/app/actions/password-reset";
import { prisma } from "@/lib/db";

const run = randomUUID().replace(/-/g, "").slice(0, 12);
const email = `reset-limit-${run}@example.test`;
const tokenFrom = (url: string) => new URL(url).searchParams.get("token")!;
let userId = "";

afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { actorUserId: userId } });
  await prisma.verificationToken.deleteMany({ where: { identifier: `reset:${email}` } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe.sequential("password reset confirmation limit", () => {
  it("never kills a link already in the owner's inbox, however often a third party asks", async () => {
    const user = await prisma.user.create({ data: { email, emailVerified: new Date(), passwordHash: await bcrypt.hash("original-password-1", 4) } });
    userId = user.id;

    // One outside address asks six times in the hour: three links go out and
    // stay live; the rest send nothing and spend none of the mailbox's budget.
    edge.ip = "203.0.113.50";
    for (let i = 0; i < 6; i += 1) expect((await requestPasswordReset({ email })).ok).toBe(true);
    expect(edge.resetMails).toHaveLength(3);
    expect(await prisma.verificationToken.count({ where: { identifier: `reset:${email}` } })).toBe(3);

    // The owner, from their own address, uses the first link they got.
    edge.ip = "203.0.113.51";
    const first = tokenFrom(edge.resetMails[0]!.resetUrl);
    expect(await confirmPasswordReset({ email, token: first, password: "owner-new-password-1" })).toEqual({ ok: true, data: { reset: true } });
    const after = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true, sessionVersion: true } });
    expect(await bcrypt.compare("owner-new-password-1", after.passwordHash!)).toBe(true);
    expect(after.sessionVersion).toBe(1);

    // Still single use, and a completed reset ends every other open link.
    expect(await confirmPasswordReset({ email, token: first, password: "another-password-12" })).toEqual({ ok: false, error: "Invalid or expired reset link." });
    const other = tokenFrom(edge.resetMails.at(-1)!.resetUrl);
    expect(await confirmPasswordReset({ email, token: other, password: "another-password-12" })).toEqual({ ok: false, error: "Invalid or expired reset link." });
    expect(await prisma.verificationToken.count({ where: { identifier: `reset:${email}` } })).toBe(0);

    // The third party's requests left budget for the owner: a new request sends a link.
    edge.resetMails.length = 0;
    expect((await requestPasswordReset({ email })).ok).toBe(true);
    expect(edge.resetMails).toHaveLength(1);
    await prisma.verificationToken.deleteMany({ where: { identifier: `reset:${email}` } });
  });

  it("still bounds attempts from one client address", async () => {
    const token = randomBytes(32).toString("hex");
    await prisma.verificationToken.create({
      data: { identifier: `reset:${email}`, token: createHash("sha256").update(token).digest("hex"), expires: new Date(Date.now() + 60_000) },
    });

    edge.ip = "203.0.113.52";
    for (let i = 0; i < 10; i += 1) {
      const guess = i.toString(16).padStart(64, "0");
      expect((await confirmPasswordReset({ email, token: guess, password: "guessing-password-1" })).ok).toBe(false);
    }
    // The eleventh attempt from that address is refused before the token is looked at...
    expect(await confirmPasswordReset({ email, token, password: "guessing-password-1" })).toEqual({ ok: false, error: "Invalid or expired reset link." });
    expect(await prisma.verificationToken.count({ where: { identifier: `reset:${email}` } })).toBe(1);
    // ...while the same link still works from the owner's own address.
    edge.ip = "203.0.113.53";
    expect(await confirmPasswordReset({ email, token, password: "owner-final-password-1" })).toEqual({ ok: true, data: { reset: true } });
  });
});
