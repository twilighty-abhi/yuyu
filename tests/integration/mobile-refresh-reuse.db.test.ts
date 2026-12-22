import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.REDIS_URL = "";
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

import { prisma } from "@/lib/db";
import { MOBILE_SESSION_MAX_LIFETIME_MS, hashMobileToken } from "@/lib/mobile/tokens";
import { issueMobileSession, refreshMobileSession, requireMobileUser, REFRESH_REUSE_GRACE_MS, type RefreshOutcome } from "@/lib/mobileAuth";
import { purgeExpiredOperationalData } from "@/lib/retention";

/*
 * Refresh-token reuse detection against PostgreSQL. A session remembers every
 * refresh token it has rotated away (as a digest), so a copied token is
 * recognised however many rotations have happened since, and a session ends
 * at a fixed age instead of sliding its expiry for ever.
 */

const DAY_MS = 24 * 60 * 60_000;
const suffix = randomUUID();
let userId = "";

const issue = async () => (await issueMobileSession({ userId, verifiedSessionVersion: 0, method: "password", platform: "android" }))!;
function tokenOf(outcome: RefreshOutcome) {
  if (!outcome.ok) throw new Error(`refresh failed: ${outcome.reason}`);
  return outcome.session.refreshToken;
}
const sessionRow = (id: string) => prisma.mobileSession.findUniqueOrThrow({ where: { id } });
const reuseEvents = (sessionId: string) => prisma.auditEvent.count({ where: { action: "MOBILE_REFRESH_TOKEN_REUSED", targetId: sessionId } });
const bearer = (token: string) => new Request("https://yuyu.test/api/mobile/v1/me", { headers: { authorization: `Bearer ${token}` } });
/** Move the last rotation into the past, beyond the lost-response window. */
const ageLastRotation = (id: string) => prisma.mobileSession.update({ where: { id }, data: { rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 60_000) } });

beforeAll(async () => {
  const user = await prisma.user.create({ data: { email: `mobile-reuse-${suffix}@example.test`, emailVerified: new Date() } });
  userId = user.id;
});

afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { actorUserId: userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe.sequential("mobile refresh-token reuse detection", () => {
  it("revokes the session when a copied token is replayed after two further rotations", async () => {
    const issued = await issue();
    const deviceToken = issued.refreshToken; // what the real phone holds, and what was copied

    // Whoever holds the copy uses it, then rotates once more straight away.
    const second = tokenOf(await refreshMobileSession(deviceToken));
    const third = await refreshMobileSession(second);
    const copyToken = tokenOf(third);

    // Only digests of the two replaced tokens are remembered.
    const history = await prisma.mobileRefreshTokenHistory.findMany({ where: { sessionId: issued.sessionId }, orderBy: { rotatedAt: "asc" } });
    expect(history.map((row) => row.tokenHash).sort()).toEqual([hashMobileToken(deviceToken), hashMobileToken(second)].sort());
    expect(JSON.stringify(history)).not.toContain(deviceToken);

    // Later the real phone refreshes with its stale token.
    await ageLastRotation(issued.sessionId);
    await expect(refreshMobileSession(deviceToken)).resolves.toEqual({ ok: false, reason: "reused" });
    expect((await sessionRow(issued.sessionId)).revokedAt).not.toBeNull();
    await expect(reuseEvents(issued.sessionId)).resolves.toBe(1);

    // The copy is dead too: refresh and access.
    await expect(refreshMobileSession(copyToken)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(requireMobileUser(bearer((third as Extract<RefreshOutcome, { ok: true }>).session.accessToken))).resolves.toBeNull();
    // Replaying again does not write a second event.
    await expect(refreshMobileSession(deviceToken)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(reuseEvents(issued.sessionId)).resolves.toBe(1);
  });

  it("revokes at once for a token older than the last replaced one, even seconds after the rotations", async () => {
    const issued = await issue();
    const second = tokenOf(await refreshMobileSession(issued.refreshToken));
    tokenOf(await refreshMobileSession(second));
    // No waiting: both rotations happened within the 30 second window.
    await expect(refreshMobileSession(issued.refreshToken)).resolves.toEqual({ ok: false, reason: "reused" });
    expect((await sessionRow(issued.sessionId)).revokedAt).not.toBeNull();
    await expect(reuseEvents(issued.sessionId)).resolves.toBe(1);
  });

  it("keeps the lost-response retry: the last replaced token inside the window is refused without revoking", async () => {
    const issued = await issue();
    const second = await refreshMobileSession(issued.refreshToken);
    await expect(refreshMobileSession(issued.refreshToken)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect((await sessionRow(issued.sessionId)).revokedAt).toBeNull();
    await expect(reuseEvents(issued.sessionId)).resolves.toBe(0);
    // The newest token still works afterwards.
    expect((await refreshMobileSession(tokenOf(second))).ok).toBe(true);
  });

  it("lets exactly one of several concurrent refreshes win and records the replaced digest once", async () => {
    const issued = await issue();
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => refreshMobileSession(issued.refreshToken)));
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    await expect(prisma.mobileRefreshTokenHistory.count({ where: { sessionId: issued.sessionId } })).resolves.toBe(1);
    expect((await sessionRow(issued.sessionId)).revokedAt).toBeNull();
  });

  it("still recognises the previous token of a session rotated by a release without the history", async () => {
    const issued = await issue();
    tokenOf(await refreshMobileSession(issued.refreshToken));
    await prisma.mobileRefreshTokenHistory.deleteMany({ where: { sessionId: issued.sessionId } });
    await ageLastRotation(issued.sessionId);
    await expect(refreshMobileSession(issued.refreshToken)).resolves.toEqual({ ok: false, reason: "reused" });
    expect((await sessionRow(issued.sessionId)).revokedAt).not.toBeNull();
  });

  it("keeps the token an older release replaced when the first rotation after the upgrade moves it out of the previous slot", async () => {
    const issued = await issue();
    const second = tokenOf(await refreshMobileSession(issued.refreshToken));
    // As if the older release had rotated: the replaced token is only in previousRefreshTokenHash.
    await prisma.mobileRefreshTokenHistory.deleteMany({ where: { sessionId: issued.sessionId } });
    await ageLastRotation(issued.sessionId);
    tokenOf(await refreshMobileSession(second));
    await ageLastRotation(issued.sessionId);
    await expect(refreshMobileSession(issued.refreshToken)).resolves.toEqual({ ok: false, reason: "reused" });
    expect((await sessionRow(issued.sessionId)).revokedAt).not.toBeNull();
    await expect(reuseEvents(issued.sessionId)).resolves.toBe(1);
  });

  it("ends a session a fixed time after sign-in instead of sliding the expiry", async () => {
    const issued = await issue();
    // Ten days before the end of its life: a rotation gets ten days, not sixty.
    const createdAt = new Date(Date.now() - MOBILE_SESSION_MAX_LIFETIME_MS + 10 * DAY_MS);
    await prisma.mobileSession.update({ where: { id: issued.sessionId }, data: { createdAt } });
    const rotated = await refreshMobileSession(issued.refreshToken);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;
    const endsAt = createdAt.getTime() + MOBILE_SESSION_MAX_LIFETIME_MS;
    expect(rotated.session.refreshTokenExpiresAt.getTime()).toBe(endsAt);
    expect((await sessionRow(issued.sessionId)).refreshExpiresAt.getTime()).toBe(endsAt);
    await expect(requireMobileUser(bearer(rotated.session.accessToken))).resolves.toMatchObject({ userId });

    // Past the end nothing works, even if a stored expiry says otherwise.
    await prisma.mobileSession.update({
      where: { id: issued.sessionId },
      data: { createdAt: new Date(Date.now() - MOBILE_SESSION_MAX_LIFETIME_MS - 60_000), refreshExpiresAt: new Date(Date.now() + 30 * DAY_MS) },
    });
    await expect(refreshMobileSession(rotated.session.refreshToken)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(requireMobileUser(bearer(rotated.session.accessToken))).resolves.toBeNull();
  });

  it("purges rotated digests of revoked and expired sessions, and the rest with their session", async () => {
    const live = await issue();
    const revoked = await issue();
    const expired = await issue();
    for (const session of [live, revoked, expired]) tokenOf(await refreshMobileSession(session.refreshToken));
    await prisma.mobileSession.update({ where: { id: revoked.sessionId }, data: { revokedAt: new Date() } });
    await prisma.mobileSession.update({ where: { id: expired.sessionId }, data: { refreshExpiresAt: new Date(Date.now() - 1_000) } });

    // A live session also loses digests rotated away longer ago than a refresh token lives.
    await prisma.mobileRefreshTokenHistory.create({ data: { tokenHash: `aged-${randomUUID()}`, sessionId: live.sessionId, rotatedAt: new Date(Date.now() - 61 * DAY_MS) } });
    const purged = await purgeExpiredOperationalData();
    expect(purged.mobileRefreshTokens).toBeGreaterThanOrEqual(2);
    const left = (sessionId: string) => prisma.mobileRefreshTokenHistory.count({ where: { sessionId } });
    await expect(left(live.sessionId)).resolves.toBe(1);
    await expect(left(revoked.sessionId)).resolves.toBe(0);
    await expect(left(expired.sessionId)).resolves.toBe(0);
    // A recently revoked session row is kept for support; the expired one is gone.
    await expect(prisma.mobileSession.count({ where: { id: { in: [revoked.sessionId, expired.sessionId] } } })).resolves.toBe(1);

    // Deleting a session takes its history along.
    await prisma.mobileSession.delete({ where: { id: live.sessionId } });
    await expect(left(live.sessionId)).resolves.toBe(0);
  });
});
