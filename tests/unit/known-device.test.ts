import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { knownDeviceCookieName, knownDeviceCookieOptions, knownDeviceCookieValue, knownDeviceEntry, KNOWN_DEVICE_MAX_AGE_SECONDS, mobileDeviceToken, readMobileDeviceToken } from "@/lib/knownDevice";

const original = process.env.AUTH_SECRET;
beforeEach(() => { process.env.AUTH_SECRET = "k".repeat(40); });
afterEach(() => { process.env.AUTH_SECRET = original; });

describe("known-device proof", () => {
  it("remembers the account it was issued for, by normalised email", () => {
    const value = knownDeviceCookieValue(undefined, "user_1", "Owner@Example.test", 2);
    expect(knownDeviceEntry(value, " owner@example.test ")).toEqual({ userId: "user_1", sessionVersion: 2 });
    expect(knownDeviceEntry(value, "someone-else@example.test")).toBeNull();
    // The cookie carries no email.
    expect(Buffer.from(value.split(".")[0]!, "base64url").toString("utf8")).not.toContain("example.test");
  });

  it("keeps up to five accounts, newest first", () => {
    let value: string | undefined;
    for (let i = 1; i <= 6; i += 1) value = knownDeviceCookieValue(value, `user_${i}`, `person-${i}@example.test`, 2);
    expect(knownDeviceEntry(value, "person-6@example.test")?.userId).toBe("user_6");
    expect(knownDeviceEntry(value, "person-2@example.test")?.userId).toBe("user_2");
    expect(knownDeviceEntry(value, "person-1@example.test")).toBeNull();
  });

  it("refuses forged, tampered, foreign-key and expired proofs", () => {
    const now = Date.now();
    const value = knownDeviceCookieValue(undefined, "user_1", "owner@example.test", 2, now);
    const [payload, signature] = value.split(".");
    const forged = Buffer.from(JSON.stringify({ d: [{ a: "x", u: "user_1" }], e: now + 1000 })).toString("base64url");
    expect(knownDeviceEntry(`${forged}.${signature}`, "owner@example.test")).toBeNull();
    expect(knownDeviceEntry(`${payload}.${signature}x`, "owner@example.test")).toBeNull();
    expect(knownDeviceEntry(`${payload}`, "owner@example.test")).toBeNull();
    expect(knownDeviceEntry(undefined, "owner@example.test")).toBeNull();
    expect(knownDeviceEntry(value, "owner@example.test", now + KNOWN_DEVICE_MAX_AGE_SECONDS * 1000 + 1)).toBeNull();
    process.env.AUTH_SECRET = "o".repeat(40);
    expect(knownDeviceEntry(value, "owner@example.test")).toBeNull();
  });

  it("names the session version it was issued for, and ignores entries written before it carried one", () => {
    const now = Date.now();
    expect(knownDeviceEntry(knownDeviceCookieValue(undefined, "user_1", "owner@example.test", 7, now), "owner@example.test")).toEqual({ userId: "user_1", sessionVersion: 7 });
    // A correctly signed cookie in the earlier shape (account and user id only) no longer counts.
    const legacy = Buffer.from(JSON.stringify({ d: [{ a: crypto.createHash("sha256").update("owner@example.test").digest("hex").slice(0, 32), u: "user_1" }], e: now + 60_000 })).toString("base64url");
    const signed = `${legacy}.${crypto.createHmac("sha256", process.env.AUTH_SECRET!).update(`known-device:${legacy}`).digest("base64url")}`;
    expect(knownDeviceEntry(signed, "owner@example.test")).toBeNull();
    // A new sign-in replaces it with a versioned entry.
    expect(knownDeviceEntry(knownDeviceCookieValue(signed, "user_1", "owner@example.test", 8, now), "owner@example.test")).toEqual({ userId: "user_1", sessionVersion: 8 });
  });

  it("uses the __Host- prefix and Secure together on HTTPS", () => {
    expect(knownDeviceCookieName("https://events.example.test")).toBe("__Host-yuyu.known-device.v1");
    expect(knownDeviceCookieOptions("https://events.example.test")).toMatchObject({ httpOnly: true, secure: true, path: "/" });
    expect(knownDeviceCookieName("http://localhost:3000")).toBe("yuyu.known-device.v1");
    expect(knownDeviceCookieOptions("http://localhost:3000")).toMatchObject({ httpOnly: true, secure: false });
  });
});

describe("mobile device token", () => {
  it("names the account, user id and session version it was issued for", () => {
    const token = mobileDeviceToken("user_1", "Owner@Example.test", 3);
    expect(token.startsWith("ykd_")).toBe(true);
    expect(readMobileDeviceToken(token, " owner@example.test ")).toEqual({ userId: "user_1", sessionVersion: 3 });
    expect(readMobileDeviceToken(token, "someone-else@example.test")).toBeNull();
    // The token carries no email.
    expect(Buffer.from(token.slice(4).split(".")[0]!, "base64url").toString("utf8")).not.toContain("example.test");
  });

  it("refuses forged, tampered, expired, oversized and foreign-key tokens", () => {
    const now = Date.now();
    const token = mobileDeviceToken("user_1", "owner@example.test", 0, now);
    const [payload, signature] = token.slice(4).split(".");
    const forged = Buffer.from(JSON.stringify({ a: "x", u: "user_2", v: 0, e: now + 1000 })).toString("base64url");
    expect(readMobileDeviceToken(`ykd_${forged}.${signature}`, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(`${token}x`, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(`ykd_${payload}`, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(`${payload}.${signature}`, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(`${token}.${signature}`, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(`${token}${"a".repeat(600)}`, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(null, "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken("", "owner@example.test")).toBeNull();
    expect(readMobileDeviceToken(token, "owner@example.test", now + KNOWN_DEVICE_MAX_AGE_SECONDS * 1000 + 1)).toBeNull();
    process.env.AUTH_SECRET = "o".repeat(40);
    expect(readMobileDeviceToken(token, "owner@example.test")).toBeNull();
  });

  it("is not interchangeable with the browser cookie", () => {
    const cookie = knownDeviceCookieValue(undefined, "user_1", "owner@example.test", 2);
    expect(readMobileDeviceToken(`ykd_${cookie}`, "owner@example.test")).toBeNull();
    const token = mobileDeviceToken("user_1", "owner@example.test", 0);
    expect(knownDeviceEntry(token.slice(4), "owner@example.test")).toBeNull();
  });
});
