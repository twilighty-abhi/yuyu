/**
 * Mobile Google sign-in returns a device token like password sign-in and
 * refresh (mobile contract 1.6.0). Runs the real route and session issuing
 * against PostgreSQL; only the Google ID-token check is replaced.
 */
import { afterAll, describe, expect, it, vi } from "vitest";

const google = vi.hoisted(() => {
  process.env.REDIS_URL = "";
  process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
  process.env.AUTH_SECRET ||= "integration-auth-secret-with-at-least-32-characters";
  const suffix = Math.random().toString(36).slice(2, 14);
  const email = `g-device-token-${suffix}@example.test`;
  return { email, identity: { sub: `g-device-token-${suffix}`, email, emailAuthoritative: true, name: "Google user", picture: null, tokenId: `token-${suffix}` } };
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-real-ip": "198.51.100.120" }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/googleSignIn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/googleSignIn")>()),
  getMobileGoogleConfig: vi.fn(async () => ({ webClientId: "web.apps.googleusercontent.com", mobileClientIds: ["android.apps.googleusercontent.com"] })),
  verifyGoogleIdToken: vi.fn(async () => google.identity),
}));

import { POST as mobileGoogle } from "@/app/api/mobile/v1/auth/google/route";
import { prisma } from "@/lib/db";
import { readMobileDeviceToken } from "@/lib/knownDevice";

const email = google.email;

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email }, select: { id: true } });
  const ids = users.map((user) => user.id);
  await prisma.auditEvent.deleteMany({ where: { OR: [{ targetId: { in: ids } }, { actorUserId: { in: ids } }] } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("mobile Google sign-in", () => {
  it("returns a device token for the account and its current session version", async () => {
    const user = await prisma.user.create({ data: { email, name: "Google user", emailVerified: new Date(), sessionVersion: 3 } });
    const response = await mobileGoogle(
      new Request("https://yuyu.test/api/mobile/v1/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: "verified-by-the-mock", deviceName: "Test phone", platform: "android" }),
      }),
      { params: Promise.resolve({}) },
    );
    const body = await response.json() as { ok: boolean; data?: { deviceToken?: string; user: { id: string } } };
    expect(response.status).toBe(200);
    expect(body.data?.user.id).toBe(user.id);
    expect(body.data?.deviceToken).toMatch(/^ykd_/);
    expect(readMobileDeviceToken(body.data!.deviceToken, email)).toEqual({ userId: user.id, sessionVersion: 3 });

    // The same ID token again (a copy) is refused like a bad token, and issues no session.
    const sessions = await prisma.mobileSession.count({ where: { userId: user.id } });
    const replay = await mobileGoogle(
      new Request("https://yuyu.test/api/mobile/v1/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: "verified-by-the-mock", deviceName: "Other phone", platform: "android" }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("UNAUTHENTICATED");
    expect(await prisma.mobileSession.count({ where: { userId: user.id } })).toBe(sessions);
  });
});
