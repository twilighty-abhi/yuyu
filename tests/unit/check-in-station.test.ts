import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "crypto";
import { CHECK_IN_STATION_SESSION_MS, createCheckInStationProof, decryptStationPin, encryptStationPin, hasValidCheckInStationProof, stationProofExpiresAt } from "@/lib/checkInStation";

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

  it("uses a domain-separated authenticated-encryption format for recoverable PINs", () => {
    const encrypted = encryptStationPin("12345678");
    expect(encrypted.startsWith("v2.")).toBe(true);
    expect(encrypted).not.toContain("12345678");
    expect(decryptStationPin(encrypted)).toBe("12345678");
  });
});
