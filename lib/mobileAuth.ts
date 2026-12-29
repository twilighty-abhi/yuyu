import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import {
  generateMobileTokenPair,
  hashMobileToken,
  isAccessUsable,
  isRefreshTokenShape,
  isRefreshUsable,
  mobileSessionEndsAt,
  parseMobileBearer,
} from "@/lib/mobile/tokens";

/*
 * Mobile app sessions (Android and iOS). These are individual Yuyu users, not
 * machine clients: every request resolves the user and then applies the same
 * permission helpers as the website. Tokens are never logged or audited.
 */

export type MobilePlatform = "android" | "ios";

export type IssuedMobileSession = {
  sessionId: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  /** The user's `sessionVersion` this session is bound to (the device token is minted for it). */
  sessionVersion: number;
};

export type MobileAuthContext = {
  userId: string;
  sessionId: string;
};

const LAST_USED_THROTTLE_MS = 5 * 60_000;
/**
 * A refresh whose response was lost (common on venue Wi-Fi) is retried with
 * the token that rotation replaced. Inside this window that one retry is
 * refused without revoking; afterwards, and for every older token at any
 * time, a replay is treated as theft.
 */
export const REFRESH_REUSE_GRACE_MS = 30_000;

const rotatedSessionSelect = { id: true, userId: true, revokedAt: true, rotatedAt: true, previousRefreshTokenHash: true } as const;

/** The session that once issued a refresh token it has since rotated away, if any. */
async function findSessionByRotatedToken(tokenHash: string) {
  const known = await prisma.mobileRefreshTokenHistory.findUnique({
    where: { tokenHash },
    select: { session: { select: rotatedSessionSelect } },
  });
  if (known) return known.session;
  // A session last rotated by a release that did not keep the history yet.
  return prisma.mobileSession.findUnique({ where: { previousRefreshTokenHash: tokenHash }, select: rotatedSessionSelect });
}

/**
 * Create a session bound to the `sessionVersion` that was current when the
 * credential was verified. A password reset or "sign out everywhere" racing
 * the sign-in must not mint a session from the old proof, exactly like the
 * web JWT callback.
 */
export async function issueMobileSession(params: {
  userId: string;
  verifiedSessionVersion: number;
  deviceName?: string | null;
  platform?: MobilePlatform | null;
  method: "password" | "google";
}): Promise<IssuedMobileSession | null> {
  const tokens = generateMobileTokenPair();
  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: params.userId }, select: { sessionVersion: true, deleteScheduledAt: true } });
    // An account waiting to be deleted gets no app session (docs/ACCOUNT_DELETION.md).
    if (!user || user.sessionVersion !== params.verifiedSessionVersion || user.deleteScheduledAt) return null;
    const session = await tx.mobileSession.create({
      data: {
        userId: params.userId,
        accessTokenHash: tokens.accessTokenHash,
        refreshTokenHash: tokens.refreshTokenHash,
        sessionVersion: user.sessionVersion,
        deviceName: params.deviceName?.trim() || null,
        platform: params.platform ?? null,
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
      },
      select: { id: true, sessionVersion: true },
    });
    await recordAuditEvent({
      action: "MOBILE_SIGNED_IN",
      actorUserId: params.userId,
      targetType: "MobileSession",
      targetId: session.id,
      metadata: { method: params.method, platform: params.platform ?? null },
      client: tx,
    });
    return session;
  });
  if (!created) return null;
  return {
    sessionId: created.id,
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: tokens.accessExpiresAt,
    refreshToken: tokens.refreshToken,
    refreshTokenExpiresAt: tokens.refreshExpiresAt,
    sessionVersion: created.sessionVersion,
  };
}

export type RefreshOutcome =
  | { ok: true; userId: string; session: IssuedMobileSession }
  | { ok: false; reason: "invalid" | "reused" };

/**
 * Rotate a refresh token. Presenting any refresh token the session has
 * rotated away revokes the whole session (the token was copied). The one
 * exception is the token replaced by the latest rotation, within
 * REFRESH_REUSE_GRACE_MS of it: that is a likely retry after a lost response
 * and is refused without revoking. A session also ends
 * MOBILE_SESSION_MAX_LIFETIME_MS after sign-in. Every failure is reported to
 * the client the same way.
 */
export async function refreshMobileSession(refreshToken: string): Promise<RefreshOutcome> {
  if (!isRefreshTokenShape(refreshToken)) return { ok: false, reason: "invalid" };
  const presentedHash = hashMobileToken(refreshToken);
  const now = new Date();

  const session = await prisma.mobileSession.findUnique({
    where: { refreshTokenHash: presentedHash },
    select: {
      id: true, userId: true, revokedAt: true, createdAt: true, accessExpiresAt: true, refreshExpiresAt: true,
      previousRefreshTokenHash: true, rotatedAt: true,
      sessionVersion: true, user: { select: { sessionVersion: true } },
    },
  });

  if (!session) {
    const replayed = await findSessionByRotatedToken(presentedHash);
    if (!replayed || replayed.revokedAt) return { ok: false, reason: "invalid" };
    const lostResponseRetry = replayed.previousRefreshTokenHash === presentedHash
      && replayed.rotatedAt !== null
      && now.getTime() - replayed.rotatedAt.getTime() <= REFRESH_REUSE_GRACE_MS;
    if (lostResponseRetry) {
      // Refused without revoking (a lost response is the usual cause), but
      // recorded: the same answer also covers a copied token used quickly.
      await recordAuditEvent({
        action: "MOBILE_REFRESH_TOKEN_RETRY_REFUSED",
        actorUserId: replayed.userId,
        targetType: "MobileSession",
        targetId: replayed.id,
      });
      return { ok: false, reason: "invalid" };
    }
    await prisma.$transaction(async (tx) => {
      const revoked = await tx.mobileSession.updateMany({
        where: { id: replayed.id, revokedAt: null },
        data: { revokedAt: now },
      });
      // Its push devices (docs/PUSH_NOTIFICATIONS.md) stop with it.
      await tx.pushSubscription.deleteMany({ where: { mobileSessionId: replayed.id } });
      if (revoked.count === 1) {
        await recordAuditEvent({
          action: "MOBILE_REFRESH_TOKEN_REUSED",
          actorUserId: replayed.userId,
          targetType: "MobileSession",
          targetId: replayed.id,
          client: tx,
        });
      }
    });
    return { ok: false, reason: "reused" };
  }

  if (!isRefreshUsable(session, session.user.sessionVersion, now)) return { ok: false, reason: "invalid" };

  const tokens = generateMobileTokenPair(now, mobileSessionEndsAt(session.createdAt));
  const rotated = await prisma.$transaction(async (tx) => {
    // The refresh-token hash in the predicate makes rotation single-winner when
    // two requests race with the same token.
    const updated = await tx.mobileSession.updateMany({
      where: { id: session.id, refreshTokenHash: presentedHash, revokedAt: null, sessionVersion: session.user.sessionVersion },
      data: {
        accessTokenHash: tokens.accessTokenHash,
        refreshTokenHash: tokens.refreshTokenHash,
        previousRefreshTokenHash: presentedHash,
        rotatedAt: now,
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        lastUsedAt: now,
      },
    });
    if (updated.count !== 1) return false;
    // Remember the replaced digest for the life of the session, in the same
    // transaction, so a later replay of any stale token is recognised.
    await tx.mobileRefreshTokenHistory.create({ data: { tokenHash: presentedHash, sessionId: session.id, rotatedAt: now } });
    // The token the previous rotation replaced is about to leave the single
    // `previousRefreshTokenHash` slot. A release without the history (or the
    // first rotation after upgrading) never recorded it, so keep it too.
    if (session.previousRefreshTokenHash) {
      await tx.mobileRefreshTokenHistory.createMany({
        data: [{ tokenHash: session.previousRefreshTokenHash, sessionId: session.id, rotatedAt: session.rotatedAt ?? now }],
        skipDuplicates: true,
      });
    }
    return true;
  });
  if (!rotated) return { ok: false, reason: "invalid" };

  return {
    ok: true,
    userId: session.userId,
    session: {
      sessionId: session.id,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessExpiresAt,
      refreshToken: tokens.refreshToken,
      refreshTokenExpiresAt: tokens.refreshExpiresAt,
      // The rotation above only matched a session still at this version.
      sessionVersion: session.user.sessionVersion,
    },
  };
}

/**
 * Authenticate a mobile request from its bearer access token. Expired,
 * revoked, unknown and version-stale tokens all return null so callers send
 * one generic 401.
 */
export async function requireMobileUser(request: Request): Promise<MobileAuthContext | null> {
  const token = parseMobileBearer(request.headers.get("authorization"));
  if (!token) return null;
  const session = await prisma.mobileSession.findUnique({
    where: { accessTokenHash: hashMobileToken(token) },
    select: {
      id: true, userId: true, revokedAt: true, createdAt: true, accessExpiresAt: true, refreshExpiresAt: true,
      sessionVersion: true, lastUsedAt: true, user: { select: { sessionVersion: true } },
    },
  });
  const now = new Date();
  if (!session || !isAccessUsable(session, session.user.sessionVersion, now)) return null;

  if (now.getTime() - session.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
    try {
      await prisma.mobileSession.updateMany({
        where: { id: session.id, lastUsedAt: { lt: new Date(now.getTime() - LAST_USED_THROTTLE_MS) } },
        data: { lastUsedAt: now },
      });
    } catch {
      // Usage tracking is best effort and never changes authentication.
    }
  }
  return { userId: session.userId, sessionId: session.id };
}

/** Optional identity for public routes: a bearer, if sent and valid, identifies the attendee. */
export async function optionalMobileUser(request: Request): Promise<MobileAuthContext | null> {
  if (!request.headers.get("authorization")) return null;
  return requireMobileUser(request);
}

export async function revokeMobileSession(context: MobileAuthContext) {
  await prisma.$transaction(async (tx) => {
    const revoked = await tx.mobileSession.updateMany({
      where: { id: context.sessionId, userId: context.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    // The phone this session registered for push gets nothing more (docs/PUSH_NOTIFICATIONS.md).
    await tx.pushSubscription.deleteMany({ where: { mobileSessionId: context.sessionId, userId: context.userId } });
    if (revoked.count === 1) {
      await recordAuditEvent({
        action: "MOBILE_SIGNED_OUT",
        actorUserId: context.userId,
        targetType: "MobileSession",
        targetId: context.sessionId,
        client: tx,
      });
    }
  });
}

/**
 * Mark every live mobile session of a user revoked. Bumping `sessionVersion`
 * already invalidates them; this keeps the rows truthful for support and
 * retention, and deletes the phones those sessions registered for push
 * (docs/PUSH_NOTIFICATIONS.md). Call inside the transaction that bumps the version.
 */
export async function revokeUserMobileSessions(client: Prisma.TransactionClient, userId: string) {
  const revoked = await client.mobileSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await client.pushSubscription.deleteMany({ where: { userId, mobileSessionId: { not: null } } });
  return revoked;
}
