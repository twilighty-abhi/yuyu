import { describe, expect, it } from "vitest";
import {
  ACCESS_TOKEN_TTL_MS,
  MOBILE_SESSION_MAX_LIFETIME_MS,
  REFRESH_TOKEN_TTL_MS,
  generateMobileTokenPair,
  hashMobileToken,
  isAccessTokenShape,
  isAccessUsable,
  isRefreshTokenShape,
  isRefreshUsable,
  parseMobileBearer,
} from "@/lib/mobile/tokens";

describe("mobile session tokens", () => {
  it("issues 32-byte base64url tokens with distinct prefixes and stores only SHA-256 digests", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const pair = generateMobileTokenPair(now);
    expect(pair.accessToken).toMatch(/^yma_[A-Za-z0-9_-]{43}$/);
    expect(pair.refreshToken).toMatch(/^ymr_[A-Za-z0-9_-]{43}$/);
    expect(pair.accessTokenHash).toBe(hashMobileToken(pair.accessToken));
    expect(pair.accessTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.accessTokenHash).not.toContain(pair.accessToken.slice(4));
    expect(pair.accessExpiresAt.getTime() - now.getTime()).toBe(ACCESS_TOKEN_TTL_MS);
    expect(pair.refreshExpiresAt.getTime() - now.getTime()).toBe(REFRESH_TOKEN_TTL_MS);
    expect(generateMobileTokenPair(now).accessToken).not.toBe(pair.accessToken);
  });

  it("never accepts a refresh token as an access token or vice versa", () => {
    const pair = generateMobileTokenPair();
    expect(isAccessTokenShape(pair.accessToken)).toBe(true);
    expect(isAccessTokenShape(pair.refreshToken)).toBe(false);
    expect(isRefreshTokenShape(pair.refreshToken)).toBe(true);
    expect(isRefreshTokenShape(pair.accessToken)).toBe(false);
    expect(parseMobileBearer(`Bearer ${pair.refreshToken}`)).toBeNull();
    expect(parseMobileBearer(`Bearer ${pair.accessToken}`)).toBe(pair.accessToken);
    expect(parseMobileBearer(`bearer   ${pair.accessToken}`)).toBe(pair.accessToken);
    expect(parseMobileBearer(`Basic ${pair.accessToken}`)).toBeNull();
    expect(parseMobileBearer("Bearer yuyu_v1_abc.def")).toBeNull();
    expect(parseMobileBearer(null)).toBeNull();
  });

  it("rejects revoked, expired and version-stale sessions", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const live = {
      revokedAt: null,
      createdAt: new Date(now.getTime() - 3_600_000),
      accessExpiresAt: new Date(now.getTime() + 60_000),
      refreshExpiresAt: new Date(now.getTime() + 3_600_000),
      sessionVersion: 3,
    };
    expect(isAccessUsable(live, 3, now)).toBe(true);
    expect(isAccessUsable(live, 4, now)).toBe(false);
    expect(isAccessUsable({ ...live, revokedAt: now }, 3, now)).toBe(false);
    expect(isAccessUsable({ ...live, accessExpiresAt: now }, 3, now)).toBe(false);
    expect(isRefreshUsable({ ...live, accessExpiresAt: new Date(0) }, 3, now)).toBe(true);
    expect(isRefreshUsable(live, 4, now)).toBe(false);
    expect(isRefreshUsable({ ...live, refreshExpiresAt: now }, 3, now)).toBe(false);
  });

  it("ends a session at its absolute lifetime whatever expiry is stored", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const far = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
    const session = (ageMs: number) => ({ revokedAt: null, createdAt: new Date(now.getTime() - ageMs), accessExpiresAt: far, refreshExpiresAt: far, sessionVersion: 1 });
    expect(isRefreshUsable(session(MOBILE_SESSION_MAX_LIFETIME_MS - 1), 1, now)).toBe(true);
    expect(isAccessUsable(session(MOBILE_SESSION_MAX_LIFETIME_MS - 1), 1, now)).toBe(true);
    expect(isRefreshUsable(session(MOBILE_SESSION_MAX_LIFETIME_MS), 1, now)).toBe(false);
    expect(isAccessUsable(session(MOBILE_SESSION_MAX_LIFETIME_MS), 1, now)).toBe(false);
  });

  it("caps both expiries of a rotated pair at the end of the session", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const soon = new Date(now.getTime() + 5 * 60_000);
    const last = generateMobileTokenPair(now, soon);
    expect(last.accessExpiresAt).toEqual(soon);
    expect(last.refreshExpiresAt).toEqual(soon);
    const early = generateMobileTokenPair(now, new Date(now.getTime() + MOBILE_SESSION_MAX_LIFETIME_MS));
    expect(early.accessExpiresAt.getTime() - now.getTime()).toBe(ACCESS_TOKEN_TTL_MS);
    expect(early.refreshExpiresAt.getTime() - now.getTime()).toBe(REFRESH_TOKEN_TTL_MS);
  });
});
