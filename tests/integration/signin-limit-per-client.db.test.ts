/**
 * Wrong guesses from other client addresses must not close an account to its
 * owner, while guesses at one account stay bounded across addresses. Runs the
 * real credential verifier, the real mobile sign-in route and the real
 * limiter (process memory store) against PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { afterAll, describe, expect, it, vi } from "vitest";

const edge = vi.hoisted(() => {
  // Never talk to a real Redis from this file; use the in-process limiter.
  process.env.REDIS_URL = "";
  process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";
  process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
  process.env.AUTH_SECRET ||= "integration-auth-secret-with-at-least-32-characters";
  return { ip: "198.51.100.60", cookies: new Map<string, string>() };
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-real-ip": edge.ip }),
  cookies: async () => ({ get: (name: string) => (edge.cookies.has(name) ? { name, value: edge.cookies.get(name)! } : undefined) }),
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { POST as mobileLogin } from "@/app/api/mobile/v1/auth/login/route";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { prisma } from "@/lib/db";
import { knownDeviceCookieName, knownDeviceCookieValue } from "@/lib/knownDevice";

const run = randomUUID().replace(/-/g, "").slice(0, 12);
const PASSWORD = "owner-correct-password-1";
const address = (label: string) => `signin-limit-${label}-${run}@example.test`;
const userIds: string[] = [];

async function createAccount(label: string) {
  const user = await prisma.user.create({ data: { email: address(label), emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  userIds.push(user.id);
  return user;
}

function signInFrom(ip: string, email: string, password: string) {
  edge.ip = ip;
  return verifyPasswordCredentials({ email, password });
}

async function mobileSignInFrom(ip: string, email: string, password: string) {
  edge.ip = ip;
  const response = await mobileLogin(
    new Request("https://yuyu.test/api/mobile/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, deviceName: "Test phone", platform: "android" }),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, body: await response.json() as { ok: boolean; error?: { code: string } } };
}

const limitEvents = (userId: string) => prisma.auditEvent.findMany({ where: { action: "SIGN_IN_ACCOUNT_LIMIT_REACHED", targetId: userId } });

afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { OR: [{ targetId: { in: userIds } }, { actorUserId: { in: userIds } }] } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("password sign-in limit per client address", () => {
  it("keeps the owner's sign-in open while another address spends its attempts on the account", async () => {
    const owner = await createAccount("owner");

    // Twelve wrong guesses from one outside address: ten are checked, then that address is refused.
    const guesses = [];
    for (let i = 0; i < 12; i += 1) guesses.push(await signInFrom("203.0.113.70", owner.email!, `wrong-guess-${i}`));
    expect(guesses.slice(0, 10)).toEqual(Array(10).fill({ ok: false, reason: "invalid" }));
    expect(guesses.slice(10)).toEqual(Array(2).fill({ ok: false, reason: "rate_limited" }));
    // Even the right password is refused from the address that is over its limit...
    expect(await signInFrom("203.0.113.70", owner.email!, PASSWORD)).toEqual({ ok: false, reason: "rate_limited" });

    // ...while the owner signs in from their own address, on the web and in the mobile app.
    expect(await signInFrom("198.51.100.61", owner.email!, PASSWORD)).toMatchObject({ ok: true, user: { id: owner.id } });
    expect(await mobileSignInFrom("198.51.100.62", owner.email!, PASSWORD)).toMatchObject({ status: 200, body: { ok: true } });
    // Web and mobile share the counters: the outside address is refused on the mobile route too.
    expect(await mobileSignInFrom("203.0.113.70", owner.email!, PASSWORD)).toMatchObject({ status: 429, body: { ok: false, error: { code: "RATE_LIMITED" } } });
    expect(await limitEvents(owner.id)).toHaveLength(0);
  });

  it("bounds guesses at one account across many addresses and audits the limit once", async () => {
    const target = await createAccount("target");
    const guessesFrom = async (ip: string, count: number) => {
      const reasons = [];
      for (let i = 0; i < count; i += 1) {
        const result = await signInFrom(ip, target.email!, `distributed-guess-${ip}-${i}`);
        reasons.push(result.ok ? "ok" : result.reason);
      }
      return reasons;
    };

    // Sixty addresses with ten guesses each reach the account-wide limit of 600 an hour.
    for (let n = 1; n <= 60; n += 1) {
      expect(await guessesFrom(`192.0.2.${n}`, 10)).toEqual(Array(10).fill("invalid"));
    }
    expect(await limitEvents(target.id)).toHaveLength(0);

    // From here on no address gets another guess, and the right password is refused as well.
    expect(await guessesFrom("192.0.2.200", 2)).toEqual(["rate_limited", "rate_limited"]);
    expect(await signInFrom("198.51.100.63", target.email!, PASSWORD)).toEqual({ ok: false, reason: "rate_limited" });

    // One audit row for the whole window: the account id, no address, email or count.
    const events = await limitEvents(target.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ targetType: "User", targetId: target.id, actorUserId: null, organisationId: null, metadata: null });

    // Other accounts are not affected.
    const other = await createAccount("other");
    expect(await signInFrom("198.51.100.63", other.email!, PASSWORD)).toMatchObject({ ok: true, user: { id: other.id } });

    // A browser that signed in to this account before is exempt from the
    // account-wide limit, so the owner still gets in while it holds...
    edge.cookies.set(knownDeviceCookieName(), knownDeviceCookieValue(undefined, target.id, target.email!));
    expect(await signInFrom("198.51.100.64", target.email!, PASSWORD)).toMatchObject({ ok: true, user: { id: target.id } });
    // ...but still has its own per-(account, address) limit.
    const fromKnownDevice = [];
    for (let i = 0; i < 10; i += 1) fromKnownDevice.push((await signInFrom("198.51.100.64", target.email!, `known-device-guess-${i}`)) as { reason?: string });
    expect(fromKnownDevice.map((result) => result.reason)).toEqual([...Array(9).fill("invalid"), "rate_limited"]);
    // A proof for another account, or a forged one, does not exempt anyone.
    edge.cookies.set(knownDeviceCookieName(), knownDeviceCookieValue(undefined, other.id, target.email!));
    expect(await signInFrom("198.51.100.65", target.email!, PASSWORD)).toEqual({ ok: false, reason: "rate_limited" });
    edge.cookies.set(knownDeviceCookieName(), `${knownDeviceCookieValue(undefined, target.id, target.email!)}x`);
    expect(await signInFrom("198.51.100.66", target.email!, PASSWORD)).toEqual({ ok: false, reason: "rate_limited" });
    edge.cookies.clear();
  }, 120_000);
});
