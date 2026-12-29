import { beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey } from "jose";

vi.mock("@/lib/db", () => ({ prisma: {} }));
const counts = vi.hoisted(() => new Map<string, number>());
// A deterministic stand-in for the Redis counter, so the test never depends on REDIS_URL.
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  recordRateLimitHit: async (bucket: string, id: string) => {
    const key = `${bucket}:${id}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return { count, max: 1 };
  },
  releaseRateLimitHit: async (bucket: string, id: string) => {
    const key = `${bucket}:${id}`;
    counts.set(key, Math.max(0, (counts.get(key) ?? 0) - 1));
  },
}));
vi.mock("@/lib/instanceSettings", () => ({ getGoogleSsoSettings: vi.fn(), isNewUserRegistrationEnabled: vi.fn() }));

import { claimGoogleIdToken, mobileGoogleClientIds, releaseGoogleIdToken, verifyGoogleIdToken } from "@/lib/googleSignIn";

const AUDIENCE = "web-client.apps.googleusercontent.com";
const ANDROID = "android-client.apps.googleusercontent.com";
const webOnly = { webClientId: AUDIENCE, mobileClientIds: [] };
const withMobile = { webClientId: AUDIENCE, mobileClientIds: [ANDROID] };
let keySet: JWTVerifyGetKey;
let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;

// Like the apps' "server client id" flow: issued for the web client id on behalf of the Android app.
async function token(claims: Record<string, unknown>, options: { key?: CryptoKey; issuer?: string; audience?: string; expiresIn?: string | number; alg?: string } = {}) {
  const jwt = new SignJWT({ email: "ada@example.test", email_verified: true, name: "Ada", azp: ANDROID, ...claims })
    .setProtectedHeader({ alg: options.alg ?? "RS256", kid: "test-key" })
    .setIssuer(options.issuer ?? "https://accounts.google.com")
    .setAudience(options.audience ?? AUDIENCE)
    .setSubject("google-sub-1")
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "5m");
  return jwt.sign(options.key ?? privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  otherPrivateKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  keySet = createLocalJWKSet({ keys: [jwk] });
});

describe("Google ID-token verification", () => {
  it("accepts a valid token for a configured audience", async () => {
    await expect(verifyGoogleIdToken(await token({}), withMobile, keySet)).resolves.toEqual({ sub: "google-sub-1", email: "ada@example.test", emailAuthoritative: false, name: "Ada", picture: null, tokenId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(verifyGoogleIdToken(await token({}, { issuer: "accounts.google.com" }), withMobile, keySet)).resolves.not.toBeNull();
  });

  it("rejects a bad signature, issuer, audience, expiry or unverified email", async () => {
    await expect(verifyGoogleIdToken(await token({}, { key: otherPrivateKey }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({}, { issuer: "https://evil.example" }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({}, { audience: "someone-else" }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({}, { expiresIn: Math.floor(Date.now() / 1000) - 3600 }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ email_verified: false }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ email_verified: "true" }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ email: undefined }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken("not.a.jwt", withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({}), { webClientId: "", mobileClientIds: [] }, keySet)).resolves.toBeNull();
  });

  it("requires a configured mobile azp when the token was issued for the web client id", async () => {
    await expect(verifyGoogleIdToken(await token({ azp: ANDROID }), withMobile, keySet)).resolves.not.toBeNull();
    await expect(verifyGoogleIdToken(await token({ azp: "someone-else.apps.googleusercontent.com" }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ azp: undefined }), withMobile, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ azp: AUDIENCE }), withMobile, keySet)).resolves.toBeNull();
    // A token minted directly for a mobile client id is accepted on its own audience.
    await expect(verifyGoogleIdToken(await token({ azp: undefined }, { audience: ANDROID }), withMobile, keySet)).resolves.not.toBeNull();
  });

  it("fails closed when no mobile client ids are configured", async () => {
    // Without the list a web-audience token cannot be tied to one of the apps, so nothing is accepted.
    await expect(verifyGoogleIdToken(await token({ azp: ANDROID }), webOnly, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ azp: "anything" }), webOnly, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ azp: undefined }), webOnly, keySet)).resolves.toBeNull();
    await expect(verifyGoogleIdToken(await token({ azp: AUDIENCE }), webOnly, keySet)).resolves.toBeNull();
  });

  it("marks the identity authoritative only for Gmail or a hosted domain equal to the email's domain", async () => {
    const authoritative = async (claims: Record<string, unknown>) => (await verifyGoogleIdToken(await token(claims), withMobile, keySet))?.emailAuthoritative;
    await expect(authoritative({ email: "Ada@Gmail.com" })).resolves.toBe(true);
    await expect(authoritative({ hd: "example.test" })).resolves.toBe(true);
    await expect(authoritative({ hd: "other.test" })).resolves.toBe(false);
    await expect(authoritative({})).resolves.toBe(false);
  });

  it("accepts each ID token once, recognising a reused token by its jti", async () => {
    const jti = `jti-${Date.now()}-${Math.random()}`;
    const first = await verifyGoogleIdToken(await token({ jti }), withMobile, keySet);
    expect(first).not.toBeNull();
    await expect(claimGoogleIdToken(first!)).resolves.toBe(true);
    await expect(claimGoogleIdToken(first!)).resolves.toBe(false);
    // Signed again with the same jti (a copy): the same id, refused.
    const copy = await verifyGoogleIdToken(await token({ jti }), withMobile, keySet);
    expect(copy!.tokenId).toBe(first!.tokenId);
    await expect(claimGoogleIdToken(copy!)).resolves.toBe(false);
    // A new token from Google is a new id.
    const fresh = await verifyGoogleIdToken(await token({ jti: `${jti}-next` }), withMobile, keySet);
    await expect(claimGoogleIdToken(fresh!)).resolves.toBe(true);
    // Without a jti the token itself is the id: the same string twice is refused.
    const raw = await token({ jti: undefined, nonce_free: Math.random() });
    const noJti = await verifyGoogleIdToken(raw, withMobile, keySet);
    await expect(claimGoogleIdToken(noJti!)).resolves.toBe(true);
    await expect(claimGoogleIdToken((await verifyGoogleIdToken(raw, withMobile, keySet))!)).resolves.toBe(false);
  });

  it("frees a token whose attempt issued no session, while a refused replay never frees the holder's claim", async () => {
    const identity = (await verifyGoogleIdToken(await token({ jti: `jti-release-${Math.random()}` }), withMobile, keySet))!;
    await expect(claimGoogleIdToken(identity)).resolves.toBe(true);
    // A second attempt while the first holds the token is refused, and leaves the first's claim in place.
    await expect(claimGoogleIdToken(identity)).resolves.toBe(false);
    await expect(claimGoogleIdToken(identity)).resolves.toBe(false);
    // The first attempt issued no session and gives the token back: the app can present it again, once.
    await releaseGoogleIdToken(identity);
    await expect(claimGoogleIdToken(identity)).resolves.toBe(true);
    await expect(claimGoogleIdToken(identity)).resolves.toBe(false);
  });

  it("parses the extra mobile client ids", () => {
    expect(mobileGoogleClientIds(" a.apps , ,b.apps ")).toEqual(["a.apps", "b.apps"]);
    expect(mobileGoogleClientIds(undefined)).toEqual([]);
  });
});
