/**
 * Sign-up must answer the same for a registered and an unregistered address,
 * also after the caller's sign-up quota is spent. Runs the real action and the
 * real limiter (process memory store) against PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

const edge = vi.hoisted(() => {
  // Never talk to a real Redis from this file; use the in-process limiter.
  process.env.REDIS_URL = "";
  process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";
  return { ip: "198.51.100.7", verificationMails: 0 };
});

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": edge.ip }) }));
vi.mock("@/lib/outbox", () => ({ enqueueEmailVerification: async () => { edge.verificationMails += 1; } }));

import { signUpWithPassword } from "@/app/actions/auth";
import { prisma } from "@/lib/db";

const run = randomUUID().replace(/-/g, "").slice(0, 12);
const address = (label: string) => `signup-enum-${label}-${run}@example.test`;

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email: { contains: `-${run}@example.test` } }, select: { id: true } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: users.map((user) => `email-verification:${user.id}`) } } });
  await prisma.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
  await prisma.$disconnect();
});

describe.sequential("sign-up does not reveal registered addresses", () => {
  it("returns one answer for registered and unregistered addresses once the quota is spent", async () => {
    const registered = address("registered");
    // Any existing account, including a Google-only one without a password.
    await prisma.user.create({ data: { email: registered, emailVerified: new Date() } });

    for (let i = 0; i < 5; i += 1) {
      expect((await signUpWithPassword({ name: "Filler", email: address(`filler${i}`), password: "filler-password-1" })).ok).toBe(true);
    }
    const mailsBefore = edge.verificationMails;
    const forRegistered = await signUpWithPassword({ name: "Probe", email: registered, password: "probe-password-1" });
    const forUnregistered = await signUpWithPassword({ name: "Probe", email: address("unregistered"), password: "probe-password-1" });

    expect(forRegistered).toEqual({ ok: false, error: "Too many attempts. Please try again later." });
    expect(forUnregistered).toEqual(forRegistered);
    expect(edge.verificationMails).toBe(mailsBefore);
    expect(await prisma.user.count({ where: { email: address("unregistered") } })).toBe(0);
  });

  it("still answers a registered address with the generic success while quota remains", async () => {
    edge.ip = "198.51.100.8";
    const registered = address("registered2");
    await prisma.user.create({ data: { email: registered, emailVerified: new Date() } });
    const mailsBefore = edge.verificationMails;
    expect(await signUpWithPassword({ name: "Probe", email: registered, password: "probe-password-1" }))
      .toEqual({ ok: true, data: { email: registered } });
    expect(await signUpWithPassword({ name: "New", email: address("fresh"), password: "fresh-password-1" }))
      .toEqual({ ok: true, data: { email: address("fresh") } });
    // Only the new account gets mail; the existing one is left untouched.
    expect(edge.verificationMails).toBe(mailsBefore + 1);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: registered }, select: { passwordHash: true } })).passwordHash).toBeNull();
  });
});
