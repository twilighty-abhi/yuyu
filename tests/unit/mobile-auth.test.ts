import { beforeEach, describe, expect, it, vi } from "vitest";
import { MOBILE_SESSION_MAX_LIFETIME_MS, hashMobileToken } from "@/lib/mobile/tokens";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  historyFind: vi.fn(),
  historyCreate: vi.fn(),
  updateMany: vi.fn(),
  audit: vi.fn(),
  transaction: vi.fn(),
  pushDelete: vi.fn(),
}));

vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/db", () => ({
  prisma: {
    mobileSession: { findUnique: mocks.findUnique, updateMany: mocks.updateMany },
    mobileRefreshTokenHistory: { findUnique: mocks.historyFind },
    $transaction: mocks.transaction,
  },
}));

import { REFRESH_REUSE_GRACE_MS, refreshMobileSession, requireMobileUser } from "@/lib/mobileAuth";

const ACCESS = `yma_${"a".repeat(43)}`;
const REFRESH = `ymr_${"b".repeat(43)}`;
const future = () => new Date(Date.now() + 60_000);
const DAY_MS = 24 * 60 * 60_000;
/** What the history lookup returns for a token `ms_1` has rotated away. */
const rotatedAway = (overrides: Record<string, unknown> = {}) => ({
  session: { id: "ms_1", userId: "user_1", revokedAt: null, rotatedAt: new Date(Date.now() - 5_000), previousRefreshTokenHash: hashMobileToken(REFRESH), ...overrides },
});

function liveSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "ms_1", userId: "user_1", revokedAt: null, createdAt: new Date(), accessExpiresAt: future(), refreshExpiresAt: future(),
    sessionVersion: 2, lastUsedAt: new Date(), user: { sessionVersion: 2 }, ...overrides,
  };
}

const request = (token: string) => new Request("https://yuyu.test/api/mobile/v1/me", { headers: { authorization: `Bearer ${token}` } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({
    mobileSession: { updateMany: mocks.updateMany },
    mobileRefreshTokenHistory: { create: mocks.historyCreate },
    pushSubscription: { deleteMany: mocks.pushDelete },
  }));
  mocks.pushDelete.mockResolvedValue({ count: 0 });
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.findUnique.mockReset();
  mocks.historyFind.mockReset();
  mocks.historyFind.mockResolvedValue(null);
});

describe("requireMobileUser", () => {
  it("looks a session up by the access-token digest only", async () => {
    mocks.findUnique.mockResolvedValue(liveSession());
    await expect(requireMobileUser(request(ACCESS))).resolves.toEqual({ userId: "user_1", sessionId: "ms_1" });
    expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { accessTokenHash: hashMobileToken(ACCESS) } }));
  });

  it("rejects a session whose version no longer matches the user (password change, sign out everywhere)", async () => {
    mocks.findUnique.mockResolvedValue(liveSession({ user: { sessionVersion: 3 } }));
    await expect(requireMobileUser(request(ACCESS))).resolves.toBeNull();
  });

  it("rejects revoked, expired, unknown and malformed tokens identically", async () => {
    mocks.findUnique.mockResolvedValueOnce(liveSession({ revokedAt: new Date() }));
    await expect(requireMobileUser(request(ACCESS))).resolves.toBeNull();
    mocks.findUnique.mockResolvedValueOnce(liveSession({ accessExpiresAt: new Date(Date.now() - 1) }));
    await expect(requireMobileUser(request(ACCESS))).resolves.toBeNull();
    mocks.findUnique.mockResolvedValueOnce(null);
    await expect(requireMobileUser(request(ACCESS))).resolves.toBeNull();
    await expect(requireMobileUser(request(REFRESH))).resolves.toBeNull();
    expect(mocks.findUnique).toHaveBeenCalledTimes(3);
  });

  it("throttles last-used updates", async () => {
    mocks.findUnique.mockResolvedValue(liveSession({ lastUsedAt: new Date() }));
    await requireMobileUser(request(ACCESS));
    expect(mocks.updateMany).not.toHaveBeenCalled();
    mocks.findUnique.mockResolvedValue(liveSession({ lastUsedAt: new Date(Date.now() - 10 * 60_000) }));
    await requireMobileUser(request(ACCESS));
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
  });

  it("rejects a session past its absolute lifetime even when its stored expiries are in the future", async () => {
    mocks.findUnique.mockResolvedValue(liveSession({ createdAt: new Date(Date.now() - MOBILE_SESSION_MAX_LIFETIME_MS - 1_000) }));
    await expect(requireMobileUser(request(ACCESS))).resolves.toBeNull();
  });
});

describe("refreshMobileSession", () => {
  it("rotates both tokens and remembers the replaced refresh digest", async () => {
    mocks.findUnique.mockResolvedValueOnce(liveSession());
    const outcome = await refreshMobileSession(REFRESH);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.session.refreshToken).not.toBe(REFRESH);
    const update = mocks.updateMany.mock.calls[0]![0];
    expect(update.where).toMatchObject({ id: "ms_1", refreshTokenHash: hashMobileToken(REFRESH), revokedAt: null });
    expect(update.data.previousRefreshTokenHash).toBe(hashMobileToken(REFRESH));
    expect(update.data.rotatedAt).toBeInstanceOf(Date);
    expect(update.data.refreshTokenHash).toBe(hashMobileToken(outcome.session.refreshToken));
    expect(JSON.stringify(update)).not.toContain(outcome.session.refreshToken);
    // The replaced digest (never the token) joins the session's history in the same transaction.
    expect(mocks.historyCreate).toHaveBeenCalledWith({ data: { tokenHash: hashMobileToken(REFRESH), sessionId: "ms_1", rotatedAt: update.data.rotatedAt } });
    expect(JSON.stringify(mocks.historyCreate.mock.calls)).not.toContain(REFRESH);
  });

  it("records nothing when another request won the rotation", async () => {
    mocks.findUnique.mockResolvedValueOnce(liveSession());
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.historyCreate).not.toHaveBeenCalled();
  });

  it("refuses, without revoking, a retry of the previous token inside the grace window", async () => {
    mocks.findUnique.mockResolvedValueOnce(null);
    mocks.historyFind.mockResolvedValueOnce(rotatedAway());
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.historyFind).toHaveBeenCalledWith(expect.objectContaining({ where: { tokenHash: hashMobileToken(REFRESH) } }));
    expect(mocks.updateMany).not.toHaveBeenCalled();
    // Not revoked, but recorded: no token value, only the session.
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({ action: "MOBILE_REFRESH_TOKEN_RETRY_REFUSED", actorUserId: "user_1", targetType: "MobileSession", targetId: "ms_1" });
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(REFRESH);
  });

  it("revokes the whole session when an already-rotated refresh token is replayed", async () => {
    mocks.findUnique.mockResolvedValueOnce(null);
    mocks.historyFind.mockResolvedValueOnce(rotatedAway({ rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 1_000) }));
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "reused" });
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "ms_1", revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "MOBILE_REFRESH_TOKEN_REUSED" }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(REFRESH);
    // The phone that session registered for push notifications gets nothing more.
    expect(mocks.pushDelete).toHaveBeenCalledWith({ where: { mobileSessionId: "ms_1" } });
  });

  it("revokes at once when a token older than the last replaced one is replayed, also inside the grace window", async () => {
    // The session has rotated again since this token was replaced: whoever holds it is not the one refreshing.
    mocks.findUnique.mockResolvedValueOnce(null);
    mocks.historyFind.mockResolvedValueOnce(rotatedAway({ previousRefreshTokenHash: "f".repeat(64), rotatedAt: new Date(Date.now() - 1_000) }));
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "reused" });
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "ms_1", revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "MOBILE_REFRESH_TOKEN_REUSED", actorUserId: "user_1", targetId: "ms_1" }));
  });

  it("still recognises the previous token of a session rotated before the history was kept", async () => {
    mocks.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(rotatedAway({ rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 1_000) }).session);
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "reused" });
    expect(mocks.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ where: { previousRefreshTokenHash: hashMobileToken(REFRESH) } }));
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });

  it("answers a stale token of an already revoked session, and an unknown token, without another audit event", async () => {
    mocks.findUnique.mockResolvedValueOnce(null);
    mocks.historyFind.mockResolvedValueOnce(rotatedAway({ revokedAt: new Date(), rotatedAt: new Date(0) }));
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "invalid" });
    mocks.findUnique.mockResolvedValue(null);
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("ends a session at its absolute lifetime instead of sliding the expiry on every rotation", async () => {
    const createdAt = new Date(Date.now() - MOBILE_SESSION_MAX_LIFETIME_MS + 10 * DAY_MS);
    mocks.findUnique.mockResolvedValueOnce(liveSession({ createdAt }));
    const late = await refreshMobileSession(REFRESH);
    expect(late.ok).toBe(true);
    if (!late.ok) return;
    // Ten days are left, not another sixty.
    expect(late.session.refreshTokenExpiresAt.getTime()).toBe(createdAt.getTime() + MOBILE_SESSION_MAX_LIFETIME_MS);
    expect(mocks.updateMany.mock.calls[0]![0].data.refreshExpiresAt).toEqual(late.session.refreshTokenExpiresAt);

    mocks.updateMany.mockClear();
    mocks.findUnique.mockResolvedValueOnce(liveSession({ createdAt: new Date(Date.now() - MOBILE_SESSION_MAX_LIFETIME_MS - 1_000) }));
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("refuses version-stale and malformed refresh tokens", async () => {
    mocks.findUnique.mockResolvedValueOnce(liveSession({ user: { sessionVersion: 9 } }));
    await expect(refreshMobileSession(REFRESH)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(refreshMobileSession(ACCESS)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
