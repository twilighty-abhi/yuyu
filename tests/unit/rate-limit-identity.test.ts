import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { CHECK_IN_STATION_COOKIE, readSignedStationProof, signStationProofPayload, stationRateLimitKey } from "@/lib/stationProofSignature";
import { verifiedRateLimitIdentity } from "@/lib/rateLimitIdentity";

const SECRET = "s".repeat(40);
const originalSecret = process.env.AUTH_SECRET;
beforeEach(() => {
  process.env.AUTH_SECRET = SECRET;
  // Plain-HTTP deployment: the session cookie has no prefix (lib/sessionCookieName.ts).
  vi.stubEnv("AUTH_URL", "http://localhost:3000");
});
afterEach(() => {
  process.env.AUTH_SECRET = originalSecret;
  vi.unstubAllEnvs();
});


function request(cookies: Record<string, string>) {
  return new NextRequest("https://events.example.test/api/check-in/station", {
    method: "POST",
    headers: { cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ") },
  });
}

async function sessionCookie(sub: string, secret = SECRET, salt = "yuyu.session-token.v2") {
  return encode({ token: { sub, name: "Desk" }, secret, salt });
}

describe("verified rate-limit identity (proxy.ts)", () => {
  it("is null for anonymous requests", async () => {
    expect(await verifiedRateLimitIdentity(request({}))).toBeNull();
  });

  it("gives each unlocked station device its own key", async () => {
    const first = createCheckInStationProof("event_1", 1);
    const second = createCheckInStationProof("event_1", 1);
    const a = await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: first }));
    const b = await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: second }));
    expect(a).toMatch(/^station:event_1:[A-Za-z0-9_-]+$/);
    expect(b).toMatch(/^station:event_1:/);
    expect(a).not.toBe(b);
    // The same device keeps the same key.
    expect(await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: first }))).toBe(a);
  });

  it("never gives a forged, tampered or expired station proof its own bucket", async () => {
    const proof = createCheckInStationProof("event_1", 1);
    const [payload] = proof.split(".");
    expect(await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: `${payload}.forged` }))).toBeNull();
    expect(await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: `${payload}x.${proof.split(".")[1]}` }))).toBeNull();
    expect(await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: "random" }))).toBeNull();
    const expiredPayload = Buffer.from(JSON.stringify({ eventId: "event_1", version: 1, expiresAt: Date.now() - 1, device: "device_12345" })).toString("base64url");
    expect(await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: `${expiredPayload}.${signStationProofPayload(expiredPayload)}` }))).toBeNull();
  });

  it("keys older proofs without a device id by the proof itself", () => {
    const payload = Buffer.from(JSON.stringify({ eventId: "event_1", version: 1, expiresAt: Date.now() + 60_000 })).toString("base64url");
    const signed = readSignedStationProof(`${payload}.${signStationProofPayload(payload)}`);
    expect(signed).not.toBeNull();
    expect(stationRateLimitKey(signed!)).toMatch(/^station:event_1:[a-f0-9]{32}$/);
  });

  it("treats a missing or short AUTH_SECRET as anonymous instead of throwing", async () => {
    const proof = createCheckInStationProof("event_1", 1);
    process.env.AUTH_SECRET = "short";
    expect(await verifiedRateLimitIdentity(request({ [CHECK_IN_STATION_COOKIE]: proof }))).toBeNull();
    delete process.env.AUTH_SECRET;
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": "x" }))).toBeNull();
  });

  it("keys a verified signed-in session by a hash of its user", async () => {
    const token = await sessionCookie("user_1");
    const key = await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": token }));
    expect(key).toMatch(/^user:[a-f0-9]{32}$/);
    expect(key).not.toContain("user_1");
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": await sessionCookie("user_2") }))).not.toBe(key);
  });

  it("on HTTPS verifies only the __Host- prefixed cookie", async () => {
    vi.stubEnv("AUTH_URL", "https://events.example.test");
    const name = "__Host-yuyu.session-token.v2";
    const key = await verifiedRateLimitIdentity(request({ [name]: await sessionCookie("user_1", SECRET, name) }));
    expect(key).toMatch(/^user:[a-f0-9]{32}$/);
    // The salt is the cookie name, so a token minted for the unprefixed name does not verify under the prefixed one.
    expect(await verifiedRateLimitIdentity(request({ [name]: await sessionCookie("user_1") }))).toBeNull();
    // A leftover (or planted) unprefixed cookie is not an identity on HTTPS.
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": await sessionCookie("user_1") }))).toBeNull();
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": await sessionCookie("user_1") }))).toBe(key);
    expect(await verifiedRateLimitIdentity(request({ [name]: await sessionCookie("user_1", SECRET, name) }))).toBeNull();
  });

  it("reassembles a chunked session cookie", async () => {
    const token = await sessionCookie("user_1");
    const middle = Math.floor(token.length / 2);
    const chunked = await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2.0": token.slice(0, middle), "yuyu.session-token.v2.1": token.slice(middle) }));
    expect(chunked).toBe(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": token })));
  });

  it("never trusts a session cookie it cannot decrypt", async () => {
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": "not-a-jwt" }))).toBeNull();
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": await sessionCookie("user_1", "w".repeat(40)) }))).toBeNull();
    expect(await verifiedRateLimitIdentity(request({ "yuyu.session-token.v2": await sessionCookie("user_1", SECRET, "other-cookie") }))).toBeNull();
  });

});

describe("mobile API bearer identity (proxy.ts)", () => {
  const bearer = (token: string, path = "/api/mobile/v1/orgs/acme/events") =>
    new NextRequest(`https://events.example.test${path}`, { headers: { authorization: `Bearer ${token}` } });
  const token = `yma_${"a".repeat(43)}`;

  it("keys a well-formed access token by its digest, so phones on one venue network don't share a bucket", async () => {
    const key = await verifiedRateLimitIdentity(bearer(token));
    expect(key).toMatch(/^mobile:[a-f0-9]{32}$/);
    expect(key).not.toContain("a".repeat(8));
    expect(await verifiedRateLimitIdentity(bearer(token, "/api/mobile/v1/me"))).toBe(key);
    expect(await verifiedRateLimitIdentity(bearer(`yma_${"b".repeat(43)}`))).not.toBe(key);
  });

  it("ignores malformed tokens, refresh tokens and paths outside the mobile API", async () => {
    for (const value of [`yma_${"a".repeat(42)}`, `ymr_${"a".repeat(43)}`, "not-a-token", `yma_${"a".repeat(43)}x`]) {
      expect(await verifiedRateLimitIdentity(bearer(value)), value).toBeNull();
    }
    for (const path of ["/api/v1/events", "/api/rsvp", "/api/mobile/v1x/me", "/acme/launch"]) {
      expect(await verifiedRateLimitIdentity(bearer(token, path)), path).toBeNull();
    }
  });
});
