import crypto from "crypto";
import type { NextRequest } from "next/server";
import { decode } from "next-auth/jwt";
import { isSessionCookieName, sessionCookieName } from "@/lib/sessionCookieName";
import { CHECK_IN_STATION_COOKIE, readSignedStationProof, stationRateLimitKey } from "@/lib/stationProofSignature";
import { hashMobileToken, parseMobileBearer } from "@/lib/mobile/tokens";

/*
 * Who a request is, for proxy.ts rate limiting only (docs/SECURITY.md, "Rate
 * limits"). At a venue every gate device shares one IP, so a verified
 * signed-in user or unlocked check-in station is limited per user/device
 * instead of per IP. Both are checked cryptographically here (the session
 * JWT's encryption, the station proof's HMAC and expiry) so a forged or
 * random cookie never earns its own bucket: anything that fails to verify,
 * including a misconfigured secret, is treated as anonymous and stays on the
 * strict per-IP limits. This never authorises anything.
 *
 * Mobile API access tokens (`/api/mobile/v1/**` only) are opaque and can't be
 * checked without the database, so a well-formed one earns a bucket keyed by
 * its digest without being verified: a made-up token gains its own bucket
 * but nothing else (the route still authenticates it and applies the
 * per-user `mobileApi` limit), and every bucket stays under proxy.ts's
 * per-IP `verifiedIp` ceiling.
 */

/**
 * The Auth.js session token, reassembling a chunked cookie (`name.0`, `name.1`, ...).
 * Only the configured name counts (lib/sessionCookieName.ts): on HTTPS a
 * leftover unprefixed cookie is not a per-user identity.
 */
function sessionToken(request: NextRequest): { salt: string; token: string } | null {
  const salt = sessionCookieName();
  const parts: Array<{ index: number; value: string }> = [];
  for (const { name, value } of request.cookies.getAll()) {
    if (!isSessionCookieName(name)) continue;
    parts.push({ index: name === salt ? -1 : Number(name.slice(salt.length + 1)), value });
  }
  const whole = parts.find((part) => part.index === -1);
  if (whole) return { salt, token: whole.value };
  const token = parts.sort((a, b) => a.index - b.index).map((part) => part.value).join("");
  return token ? { salt, token } : null;
}

async function verifiedUserKey(request: NextRequest): Promise<string | null> {
  const found = sessionToken(request);
  const secret = process.env.AUTH_SECRET;
  if (!found || !secret || found.token.length > 16_384) return null;
  try {
    const payload = await decode({ token: found.token, secret, salt: found.salt });
    const userId = typeof payload?.sub === "string" ? payload.sub : typeof payload?.id === "string" ? payload.id : null;
    if (!userId) return null;
    return `user:${crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32)}`;
  } catch {
    return null;
  }
}

function isMobileApiPath(pathname: string) {
  return pathname.startsWith("/api/mobile/v1/");
}

/** A per-user, per-station or per-mobile-session rate-limit key, or null for anonymous traffic. */
export async function verifiedRateLimitIdentity(request: NextRequest): Promise<string | null> {
  const station = readSignedStationProof(request.cookies.get(CHECK_IN_STATION_COOKIE)?.value);
  if (station) return stationRateLimitKey(station);
  if (isMobileApiPath(request.nextUrl.pathname)) {
    const bearer = parseMobileBearer(request.headers.get("authorization"));
    if (bearer) return `mobile:${hashMobileToken(bearer).slice(0, 32)}`;
  }
  return verifiedUserKey(request);
}
