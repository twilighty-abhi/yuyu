/**
 * Account recovery ends the personal calendar feed link, like the account's
 * other user-bound credentials: changing the password, resetting it and
 * "Sign out everywhere" each delete the feed row in their own transaction and
 * audit it, so a link made by someone who briefly had the account stops
 * working. Runs the real actions against PostgreSQL.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { afterAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => {
  process.env.REDIS_URL = "";
  return { id: "" };
});
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/permissions", () => ({ requireAuth: async () => ({ user: { id: identity.id } }) }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/outbox", () => ({ enqueuePasswordReset: async () => undefined }));

import { updateAccountPassword } from "@/app/actions/account";
import { confirmPasswordReset } from "@/app/actions/password-reset";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { createPersonalCalendarFeedForUser, revokePersonalCalendarFeed } from "@/lib/core/calendarFeeds";
import { prisma } from "@/lib/db";
import { GET as personalRoute } from "@/app/api/calendar/personal/[token]/route";

const BASE = "https://events.example.test";
const run = randomUUID().replace(/-/g, "").slice(0, 12);
const userIds: string[] = [];

async function makeUser(label: string) {
  const user = await prisma.user.create({
    data: { email: `feed-recovery-${label}-${run}@example.test`, emailVerified: new Date(), passwordHash: await bcrypt.hash("original-password-1", 4) },
  });
  userIds.push(user.id);
  return user;
}

async function makeFeed(userId: string) {
  const made = await createPersonalCalendarFeedForUser(userId, BASE);
  if (!made.ok || !made.data) throw new Error("no feed");
  const token = new URL(made.data.feedUrl).pathname.replace(/^\/cal\//, "").replace(/\.ics$/, "");
  expect((await personalRoute(new Request(`${BASE}/api/calendar/personal/${token}`), { params: Promise.resolve({ token }) })).status).toBe(200);
  return token;
}

async function expectFeedEnded(userId: string, token: string) {
  expect(await prisma.personalCalendarFeed.count({ where: { userId } })).toBe(0);
  const response = await personalRoute(new Request(`${BASE}/api/calendar/personal/${token}`), { params: Promise.resolve({ token }) });
  expect(response.status).toBe(404);
  const actions = (await prisma.auditEvent.findMany({ where: { actorUserId: userId, action: { startsWith: "CALENDAR_FEED_" } }, orderBy: { createdAt: "asc" } })).map((row) => row.action);
  expect(actions).toEqual(["CALENDAR_FEED_CREATED", "CALENDAR_FEED_TURNED_OFF"]);
}

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { email: true } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: userIds } } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: users.map((user) => `reset:${user.email}`) } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("account recovery ends the personal calendar feed link", () => {
  it("on a password change", async () => {
    const user = await makeUser("change");
    const token = await makeFeed(user.id);
    identity.id = user.id;
    expect(await updateAccountPassword({ currentPassword: "original-password-1", newPassword: "changed-password-12", confirmPassword: "changed-password-12" }))
      .toEqual({ ok: true, data: { passwordSet: true } });
    await expectFeedEnded(user.id, token);
  });

  it("on a password reset", async () => {
    const user = await makeUser("reset");
    const token = await makeFeed(user.id);
    const resetToken = randomBytes(32).toString("hex");
    await prisma.verificationToken.create({
      data: { identifier: `reset:${user.email}`, token: createHash("sha256").update(resetToken).digest("hex"), expires: new Date(Date.now() + 60_000) },
    });
    expect(await confirmPasswordReset({ email: user.email, token: resetToken, password: "reset-password-123" })).toEqual({ ok: true, data: { reset: true } });
    await expectFeedEnded(user.id, token);
  });

  it("on Sign out everywhere", async () => {
    const user = await makeUser("signout");
    const token = await makeFeed(user.id);
    await revokeAllSessionsForUser(user.id);
    await expectFeedEnded(user.id, token);
  });

  it("does nothing, and audits nothing, when there is no link", async () => {
    const user = await makeUser("none");
    expect(await prisma.$transaction((tx) => revokePersonalCalendarFeed(tx, user.id))).toBe(false);
    await revokeAllSessionsForUser(user.id);
    expect(await prisma.auditEvent.count({ where: { actorUserId: user.id, action: { startsWith: "CALENDAR_FEED_" } } })).toBe(0);
  });
});
