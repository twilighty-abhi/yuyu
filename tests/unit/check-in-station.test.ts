import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "crypto";
import { CHECK_IN_STATION_SESSION_MS, createCheckInStationProof, decryptStationPin, earlierStationUnlockKey, STATION_DEVICE_REMEMBERED_MS, stationProofCookieExpiresAt, encryptStationPin, hasValidCheckInStationProof, isStationExpired, STATION_AUTO_OFF_AFTER_END_MS, stationAutoOffAt, stationProofExpiresAt } from "@/lib/checkInStation";

const originalSecret = process.env.AUTH_SECRET;
const originalEncryptionKey = process.env.MFA_ENCRYPTION_KEY;
beforeEach(() => {
  process.env.AUTH_SECRET = "a".repeat(32);
  process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
});

afterEach(() => {
  process.env.AUTH_SECRET = originalSecret;
  process.env.MFA_ENCRYPTION_KEY = originalEncryptionKey;
});

describe("check-in station proof", () => {
  const now = new Date("2026-08-30T09:00:00.000Z").getTime();

  it("is valid only for its event and current PIN version", () => {
    const proof = createCheckInStationProof("event_1", 4, now);
    expect(hasValidCheckInStationProof(proof, "event_1", 4, now + 1)).toBe(true);
    expect(hasValidCheckInStationProof(proof, "event_2", 4, now + 1)).toBe(false);
    expect(hasValidCheckInStationProof(proof, "event_1", 5, now + 1)).toBe(false);
    expect(hasValidCheckInStationProof(undefined, "event_1", 4, now + 1)).toBe(false);
  });

  it("has no opening hours: it can be created years from any event date", () => {
    const later = new Date("2040-01-01T00:00:00.000Z").getTime();
    expect(hasValidCheckInStationProof(createCheckInStationProof("event_1", 1, later), "event_1", 1, later + 1)).toBe(true);
  });

  it("keeps a device unlocked for one session, then asks for the PIN again", () => {
    const proof = createCheckInStationProof("event_1", 1, now);
    const expiry = stationProofExpiresAt(now).getTime();
    expect(expiry - now).toBe(CHECK_IN_STATION_SESSION_MS);
    expect(hasValidCheckInStationProof(proof, "event_1", 1, expiry - 1)).toBe(true);
    expect(hasValidCheckInStationProof(proof, "event_1", 1, expiry)).toBe(false);
  });

  it("recognises a device that unlocked this event with this PIN before, also after its proof expired, for the PIN limits only", () => {
    const proof = createCheckInStationProof("event_1", 4, now);
    const expiry = stationProofExpiresAt(now).getTime();
    const key = earlierStationUnlockKey(proof, "event_1", 4, expiry + 1);
    expect(key).toMatch(/^station:event_1:[A-Za-z0-9_-]+$/);
    // The same device key in date and expired; no access either way once expired.
    expect(earlierStationUnlockKey(proof, "event_1", 4, now + 1)).toBe(key);
    expect(hasValidCheckInStationProof(proof, "event_1", 4, expiry + 1)).toBe(false);
    // Another event, a new PIN, a forged proof or one forgotten long ago is a stranger.
    expect(earlierStationUnlockKey(proof, "event_2", 4, expiry + 1)).toBeNull();
    expect(earlierStationUnlockKey(proof, "event_1", 5, expiry + 1)).toBeNull();
    expect(earlierStationUnlockKey(`${proof}x`, "event_1", 4, expiry + 1)).toBeNull();
    expect(earlierStationUnlockKey(undefined, "event_1", 4, now)).toBeNull();
    expect(earlierStationUnlockKey(proof, "event_1", 4, expiry + STATION_DEVICE_REMEMBERED_MS)).toBeNull();
    // The cookie outlives the proof by that much, so the browser still sends it.
    expect(stationProofCookieExpiresAt(now).getTime()).toBe(expiry + STATION_DEVICE_REMEMBERED_MS);
  });

  it("refuses tampered proofs and proofs that claim a longer session", () => {
    const proof = createCheckInStationProof("event_1", 1, now);
    const [payload] = proof.split(".");
    const forged = Buffer.from(JSON.stringify({ eventId: "event_1", version: 1, expiresAt: now + 10 * CHECK_IN_STATION_SESSION_MS })).toString("base64url");
    expect(hasValidCheckInStationProof(`${forged}.${proof.split(".")[1]}`, "event_1", 1, now + 1)).toBe(false);
    expect(hasValidCheckInStationProof(`${payload}.${proof.split(".")[1]}.extra`, "event_1", 1, now + 1)).toBe(false);
    // Even correctly signed, a proof longer than one session is refused.
    const signed = crypto.createHmac("sha256", process.env.AUTH_SECRET!).update(`check-in-station:${forged}`).digest("base64url");
    expect(hasValidCheckInStationProof(`${forged}.${signed}`, "event_1", 1, now + 1)).toBe(false);
  });

  it("uses a domain-separated authenticated-encryption format for recoverable PINs, bound to the event", () => {
    const encrypted = encryptStationPin("12345678", "event_1");
    expect(encrypted.startsWith("v3.")).toBe(true);
    expect(encrypted).not.toContain("12345678");
    expect(decryptStationPin(encrypted, "event_1")).toBe("12345678");
    // Copied onto another event, it does not decrypt.
    expect(() => decryptStationPin(encrypted, "event_2")).toThrow();
    // A cut-short tag is refused, never checked against fewer bits.
    const [version, iv, tag, body] = encrypted.split(".");
    const shortTag = Buffer.from(tag!, "base64url").subarray(0, 12).toString("base64url");
    expect(() => decryptStationPin([version, iv, shortTag, body].join("."), "event_1")).toThrow();
  });

  it("still reads PINs saved before the event binding (v2, the subkey without associated data)", () => {
    const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(process.env.MFA_ENCRYPTION_KEY!, "base64"), Buffer.alloc(0), "yuyu-check-in-station-pin-v2", 32));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    const body = Buffer.concat([cipher.update("87654321", "utf8"), cipher.final()]);
    const legacy = ["v2", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
    expect(decryptStationPin(legacy, "any_event")).toBe("87654321");
  });
});

describe("door station auto-off", () => {
  const event = { endDateTime: new Date("2026-08-30T18:00:00.000Z") };
  const end = event.endDateTime.getTime();

  it("turns off 7 days after the event ends", () => {
    expect(STATION_AUTO_OFF_AFTER_END_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(stationAutoOffAt(event).toISOString()).toBe("2026-09-06T18:00:00.000Z");
  });

  it("works any time before, during and up to the cutoff, and is off after it", () => {
    expect(isStationExpired(event, new Date("2020-01-01T00:00:00.000Z"))).toBe(false);
    expect(isStationExpired(event, end - 1)).toBe(false);
    expect(isStationExpired(event, end + 6 * 24 * 60 * 60 * 1000)).toBe(false);
    expect(isStationExpired(event, end + STATION_AUTO_OFF_AFTER_END_MS)).toBe(false);
    expect(isStationExpired(event, end + STATION_AUTO_OFF_AFTER_END_MS + 1)).toBe(true);
    expect(isStationExpired(event, new Date("2027-01-01T00:00:00.000Z"))).toBe(true);
  });

  it("comes back when the end date moves later", () => {
    const now = end + 30 * 24 * 60 * 60 * 1000;
    expect(isStationExpired(event, now)).toBe(true);
    expect(isStationExpired({ endDateTime: new Date(now) }, now)).toBe(false);
  });
});
