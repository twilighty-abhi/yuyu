import crypto from "crypto";
import type { NextRequest } from "next/server";
import { decode } from "next-auth/jwt";
import { CHECK_IN_STATION_COOKIE, readSignedStationProof, stationRateLimitKey } from "@/lib/stationProofSignature";

/*
 * Who a request is, for proxy.ts rate limiting only (docs/SECURITY.md, "Rate
 * limits"). At a venue every gate device shares one IP, so a verified
 * signed-in user or unlocked check-in station is limited per user/device
 * instead of per IP. Both are checked cryptographically here (the session
 * JWT's encryption, the station proof's HMAC and expiry) so a forged or
 * random cookie never earns its own bucket: anything that fails to verify,
 * including a misconfigured secret, is treated as anonymous and stays on the
 * strict per-IP limits. This never authorises anything.
 */

const SESSION_COOKIE = /^((?:__Host-|__Secure-)?yuyu\.session-token\.v2)(?:\.(\d+))?$/;

/** The Auth.js session token, reassembling a chunked cookie (`name.0`, `name.1`, ...). */
function sessionToken(request: NextRequest): { salt: string; token: string } | null {
  const groups = new Map<string, Array<{ index: number; value: string }>>();
  for (const { name, value } of request.cookies.getAll()) {
    const match = SESSION_COOKIE.exec(name);
    if (!match) continue;
    const list = groups.get(match[1]!) ?? [];
    list.push({ index: match[2] === undefined ? -1 : Number(match[2]), value });
    groups.set(match[1]!, list);
  }
  for (const [salt, parts] of groups) {
    const whole = parts.find((part) => part.index === -1);
    if (whole) return { salt, token: whole.value };
    const token = parts.sort((a, b) => a.index - b.index).map((part) => part.value).join("");
    if (token) return { salt, token };
  }
  return null;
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

/** A verified per-user or per-station rate-limit key, or null for anonymous traffic. */
export async function verifiedRateLimitIdentity(request: NextRequest): Promise<string | null> {
  const station = readSignedStationProof(request.cookies.get(CHECK_IN_STATION_COOKIE)?.value);
  if (station) return stationRateLimitKey(station);
  return verifiedUserKey(request);
}
