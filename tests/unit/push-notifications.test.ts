import crypto from "crypto";
import { readFileSync } from "fs";
import vm from "vm";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  base64UrlDecode,
  base64UrlEncode,
  encryptWebPushPayload,
  generateVapidKeys,
  isP256PublicKey,
  isVapidKeyPair,
  vapidAuthorizationHeader,
  VAPID_TOKEN_SECONDS,
} from "@/lib/push/webPushCrypto";
import { describeBrowser, isAllowedWebPushEndpoint, webPushSubscriptionSchema } from "@/lib/push/endpoint";
import { clipPushText, isSitePath, PUSH_KINDS } from "@/lib/push/kinds";
import { isPushCategory, normaliseMutedCategories, PUSH_CATEGORIES, TICKET_PUSH_CATEGORIES } from "@/lib/push/categories";
import { EMAIL_CATEGORIES } from "@/lib/email/categories";
import { classifyPushResponse } from "@/lib/push/send";
import { isVapidSubject, resolveVapidSubject } from "@/lib/push/settings";
import { queuePush, type PushClient } from "@/lib/push/queue";
import { effectiveStarts, eventChangeFor } from "@/lib/push/notify";
import { pushRetryDelayMs, PUSH_RETRY_DELAYS_MS } from "@/lib/push/worker";

/** The receiving side of RFC 8291, to prove what we send can be read with the browser's keys. */
function decryptWebPush(body: Buffer, userAgent: crypto.ECDH, authSecret: Buffer): string {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const senderPublicKey = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const shared = userAgent.computeSecret(senderPublicKey);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), userAgent.getPublicKey(undefined, "uncompressed"), senderPublicKey]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const key = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = crypto.createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

describe("web push encryption (RFC 8291)", () => {
  it("matches the example in RFC 8291 appendix A byte for byte", () => {
    const body = encryptWebPushPayload({
      plaintext: Buffer.from("When I grow up, I want to be a watermelon"),
      userAgentPublicKey: base64UrlDecode("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
      authSecret: base64UrlDecode("BTBZMqHH6r4Tts7J_aSIgg"),
      salt: base64UrlDecode("DGv6ra1nlYgDCS1FRnbzlw"),
      senderPrivateKey: base64UrlDecode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    });
    expect(base64UrlEncode(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("uses a fresh key and salt for every message, which the browser can decrypt", () => {
    const browser = crypto.createECDH("prime256v1");
    browser.generateKeys();
    const auth = crypto.randomBytes(16);
    const input = { plaintext: Buffer.from(JSON.stringify({ title: "You're in", body: "Ticket ready", url: "/account/registrations" })), userAgentPublicKey: browser.getPublicKey(undefined, "uncompressed"), authSecret: auth };
    const first = encryptWebPushPayload(input);
    const second = encryptWebPushPayload(input);
    expect(first.equals(second)).toBe(false);
    expect(JSON.parse(decryptWebPush(first, browser, auth))).toEqual({ title: "You're in", body: "Ticket ready", url: "/account/registrations" });
    expect(first.readUInt32BE(16)).toBe(4096);
  });

  it("refuses bad keys and oversized messages", () => {
    const browser = crypto.createECDH("prime256v1");
    browser.generateKeys();
    const key = browser.getPublicKey(undefined, "uncompressed");
    expect(() => encryptWebPushPayload({ plaintext: Buffer.from("x"), userAgentPublicKey: Buffer.alloc(65, 4), authSecret: crypto.randomBytes(16) })).toThrow();
    expect(() => encryptWebPushPayload({ plaintext: Buffer.from("x"), userAgentPublicKey: key, authSecret: crypto.randomBytes(8) })).toThrow();
    expect(() => encryptWebPushPayload({ plaintext: Buffer.alloc(3001), userAgentPublicKey: key, authSecret: crypto.randomBytes(16) })).toThrow();
    expect(isP256PublicKey(key)).toBe(true);
    expect(isP256PublicKey(Buffer.alloc(65, 4))).toBe(false);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("generates key pairs that belong together", () => {
    const keys = generateVapidKeys();
    expect(base64UrlDecode(keys.publicKey)).toHaveLength(65);
    expect(base64UrlDecode(keys.privateKey)).toHaveLength(32);
    expect(isVapidKeyPair(keys)).toBe(true);
    expect(isVapidKeyPair({ publicKey: generateVapidKeys().publicKey, privateKey: keys.privateKey })).toBe(false);
    expect(isVapidKeyPair({ publicKey: "nope", privateKey: keys.privateKey })).toBe(false);
  });

  it("signs a token for the push service's origin that verifies with the public key", () => {
    const keys = generateVapidKeys();
    const now = new Date("2027-01-01T00:00:00Z");
    const header = vapidAuthorizationHeader({ endpoint: "https://fcm.googleapis.com/fcm/send/abc?x=1", subject: "mailto:ops@example.org", keys, now });
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head, claims, signature, publicKey] = match!;
    expect(publicKey).toBe(keys.publicKey);
    expect(JSON.parse(base64UrlDecode(head!).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    const body = JSON.parse(base64UrlDecode(claims!).toString());
    expect(body).toEqual({ aud: "https://fcm.googleapis.com", exp: now.getTime() / 1000 + VAPID_TOKEN_SECONDS, sub: "mailto:ops@example.org" });
    expect(VAPID_TOKEN_SECONDS).toBeLessThanOrEqual(24 * 60 * 60);
    const raw = base64UrlDecode(keys.publicKey);
    const verifier = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: base64UrlEncode(raw.subarray(1, 33)), y: base64UrlEncode(raw.subarray(33)) } });
    expect(crypto.verify("sha256", Buffer.from(`${head}.${claims}`), { key: verifier, dsaEncoding: "ieee-p1363" }, base64UrlDecode(signature!))).toBe(true);
  });

  it("accepts mailto: and https: subjects only", () => {
    expect(isVapidSubject("mailto:ops@example.org")).toBe(true);
    expect(isVapidSubject("https://events.example.org")).toBe(true);
    expect(isVapidSubject("http://events.example.org")).toBe(false);
    expect(isVapidSubject("mailto:nobody")).toBe(false);
    expect(isVapidSubject("javascript:alert(1)")).toBe(false);
  });

  it("falls back to the public address only when it is https:", () => {
    try {
      vi.stubEnv("AUTH_URL", "");
      vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.org/path");
      expect(resolveVapidSubject(null)).toBe("https://events.example.org");
      expect(resolveVapidSubject("mailto:ops@example.org")).toBe("mailto:ops@example.org");
      // Push services such as Apple's refuse an http: subject: no subject, so nothing is sent.
      vi.stubEnv("NEXT_PUBLIC_BASE_URL", "http://events.example.org");
      expect(resolveVapidSubject(null)).toBeNull();
      expect(resolveVapidSubject("http://events.example.org")).toBeNull();
      vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
      expect(resolveVapidSubject(null)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("push endpoints", () => {
  it("accepts only the browsers' push services over HTTPS", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
      "https://web.push.apple.com/QGuQyavXutnMH",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
    ]) expect(isAllowedWebPushEndpoint(endpoint), endpoint).toBe(true);
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://fcm.googleapis.com.evil.example/fcm/send/abc",
      "https://evilfcm.googleapis.com/x",
      "https://user:pass@fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://localhost/x",
      "https://169.254.169.254/latest/meta-data",
      "https://notify.windows.com/x",
      "https://evil.example/notify.windows.com",
      "ftp://fcm.googleapis.com/x",
      `https://fcm.googleapis.com/${"a".repeat(1100)}`,
      "not a url",
    ]) expect(isAllowedWebPushEndpoint(endpoint), endpoint).toBe(false);
  });

  it("validates the subscription the browser hands over", () => {
    const browser = crypto.createECDH("prime256v1");
    browser.generateKeys();
    const good = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: base64UrlEncode(browser.getPublicKey(undefined, "uncompressed")), auth: base64UrlEncode(crypto.randomBytes(16)) } };
    expect(webPushSubscriptionSchema.safeParse(good).success).toBe(true);
    expect(webPushSubscriptionSchema.safeParse({ ...good, endpoint: "https://internal.example/hook" }).success).toBe(false);
    expect(webPushSubscriptionSchema.safeParse({ ...good, keys: { ...good.keys, p256dh: base64UrlEncode(Buffer.alloc(65, 4)) } }).success).toBe(false);
    expect(webPushSubscriptionSchema.safeParse({ ...good, keys: { ...good.keys, auth: "short" } }).success).toBe(false);
  });

  it("describes a browser by family and system only", () => {
    expect(describeBrowser("Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0")).toBe("Firefox on Android");
    expect(describeBrowser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0")).toBe("Edge on Windows");
    expect(describeBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1")).toBe("Safari on iOS");
    expect(describeBrowser(null)).toBeNull();
  });

  it("maps push service answers to what happens next", () => {
    expect(classifyPushResponse(201)).toEqual({ result: "sent" });
    expect(classifyPushResponse(410)).toMatchObject({ result: "gone" });
    expect(classifyPushResponse(404)).toMatchObject({ result: "gone" });
    // A 401/403 is a signing problem on our side (a replaced key pair already
    // deletes every device): it fails the message and never deletes the device.
    expect(classifyPushResponse(403)).toEqual({ result: "failed", reason: "HTTP 403" });
    expect(classifyPushResponse(401)).toEqual({ result: "failed", reason: "HTTP 401" });
    expect(classifyPushResponse(429, "120")).toEqual({ result: "retry", reason: "HTTP 429", retryAfterMs: 120_000 });
    expect(classifyPushResponse(503)).toMatchObject({ result: "retry" });
    expect(classifyPushResponse(413)).toEqual({ result: "failed", reason: "HTTP 413" });
  });
});

describe("push kinds and categories", () => {
  it("uses the email categories plus one for organisers", () => {
    expect(PUSH_CATEGORIES).toEqual([...EMAIL_CATEGORIES, "organiser"]);
    for (const kind of Object.values(PUSH_KINDS)) expect(isPushCategory(kind.category)).toBe(true);
    expect(TICKET_PUSH_CATEGORIES.every(isPushCategory)).toBe(true);
    expect(normaliseMutedCategories(["organiser", "nope", "essential", "essential"])).toEqual(["essential", "organiser"]);
  });

  it("keeps links on this site", () => {
    expect(isSitePath("/acme/meetup")).toBe(true);
    expect(isSitePath("/dashboard/acme/event/e1?tab=guests")).toBe(true);
    expect(isSitePath("/")).toBe(true);
    for (const value of ["//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)", "acme", "/a b", "/a\nb"]) expect(isSitePath(value), value).toBe(false);
  });

  it("clips long text on a character boundary", () => {
    expect(clipPushText("  short   text ", 20)).toBe("short text");
    expect(clipPushText("abcdefghij", 5)).toBe("abcd…");
    expect(Array.from(clipPushText("😀".repeat(10), 4))).toHaveLength(4);
  });
});

describe("service worker notifications", () => {
  function loadWorker() {
    const listeners = new Map<string, (event: unknown) => void>();
    const shown: Array<{ title: string; options: { body: string; data: { url: string } } }> = [];
    const opened: string[] = [];
    const self = {
      location: { origin: "https://events.example.org" },
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      skipWaiting: () => undefined,
      registration: { showNotification: (title: string, options: { body: string; data: { url: string } }) => { shown.push({ title, options }); return Promise.resolve(); } },
      clients: { matchAll: async () => [], openWindow: async (url: string) => { opened.push(url); }, claim: async () => undefined },
    };
    vm.runInNewContext(readFileSync("public/sw.js", "utf8"), { self, caches: {}, fetch: () => undefined, URL, Response, console });
    return { listeners, shown, opened };
  }

  it("shows the text it gets and opens only pages of this site", async () => {
    const { listeners, shown, opened } = loadWorker();
    const waits: Array<Promise<unknown>> = [];
    const push = (data: unknown) => listeners.get("push")!({ data: { json: () => data }, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
    push({ title: "You're in: Meetup", body: "Ticket ready", url: "/account/registrations", tag: "t1" });
    push({ title: "Bad", body: "x", url: "//evil.example/steal" });
    push({ title: "Bad", body: "x", url: "https://evil.example/" });
    await Promise.all(waits);
    expect(shown.map((item) => item.options.data.url)).toEqual(["/account/registrations", "/", "/"]);
    expect(shown[0]!.title).toBe("You're in: Meetup");
    const click = (url: string) => listeners.get("notificationclick")!({ notification: { close: () => undefined, data: { url } }, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
    click("/account/registrations");
    click("//evil.example");
    await Promise.all(waits);
    expect(opened).toEqual(["https://events.example.org/account/registrations", "https://events.example.org/"]);
  });
});

describe("what is pushed", () => {
  const now = new Date("2027-03-01T10:00:00Z");
  const live = { status: "PUBLISHED" as const, startDateTime: new Date("2027-03-10T09:00:00Z"), endDateTime: new Date("2027-03-10T17:00:00Z"), location: "Hall A", isOnline: false };

  it("tells guests about a cancelled or moved live event only", () => {
    expect(eventChangeFor(live, { ...live, status: "CANCELLED" }, now)).toBe("cancelled");
    expect(eventChangeFor(live, { ...live, startDateTime: new Date("2027-03-11T09:00:00Z") }, now)).toBe("moved");
    expect(eventChangeFor(live, { ...live, location: "Hall B" }, now)).toBe("moved");
    expect(eventChangeFor(live, { ...live, location: " Hall A " }, now)).toBeNull();
    expect(eventChangeFor(live, { ...live, isOnline: true }, now)).toBe("moved");
    expect(eventChangeFor(live, { ...live }, now)).toBeNull();
    // Drafts and offline events have no guests to tell; taking an event offline is not a cancellation.
    expect(eventChangeFor({ ...live, status: "DRAFT" }, { ...live, status: "CANCELLED" }, now)).toBeNull();
    expect(eventChangeFor(live, { ...live, status: "HIDDEN" }, now)).toBeNull();
    // An event that ended long ago is not news.
    const past = { ...live, startDateTime: new Date("2027-02-01T09:00:00Z"), endDateTime: new Date("2027-02-01T17:00:00Z") };
    expect(eventChangeFor(past, { ...past, location: "Elsewhere" }, now)).toBeNull();
  });

  it("finds every session a delay moves, through the track", () => {
    const at = (hour: number, minute = 0) => new Date(Date.UTC(2027, 2, 10, hour, minute));
    const sessions = [
      { id: "a", trackId: "t1", startDateTime: at(9), endDateTime: at(10), sortOrder: 0, delayMinutes: 0 },
      { id: "b", trackId: "t1", startDateTime: at(10), endDateTime: at(11), sortOrder: 0, delayMinutes: 0 },
      { id: "c", trackId: "t2", startDateTime: at(10), endDateTime: at(11), sortOrder: 0, delayMinutes: 0 },
    ];
    const before = effectiveStarts(sessions);
    const after = effectiveStarts(sessions.map((session) => (session.id === "a" ? { ...session, delayMinutes: 20 } : session)));
    expect(after.get("a")).toBe(before.get("a"));
    expect(after.get("b")! - before.get("b")!).toBe(20 * 60_000);
    expect(after.get("c")).toBe(before.get("c"));
  });

  it("backs off between attempts and honours Retry-After", () => {
    expect(pushRetryDelayMs(1)).toBe(PUSH_RETRY_DELAYS_MS[0]);
    expect(pushRetryDelayMs(9)).toBe(PUSH_RETRY_DELAYS_MS.at(-1));
    expect(pushRetryDelayMs(1, 10 * 60_000)).toBe(10 * 60_000);
  });
});

describe("queueing inside a caller's transaction", () => {
  it("reads the push setting through the caller's client, not a second connection", async () => {
    const findUnique = vi.fn(async () => ({ webPushEnabled: true, webPushPublicKey: "public", webPushPrivateKeyEncrypted: "sealed", webPushSubject: null }));
    const executeRaw = vi.fn(async () => 2);
    const client = { instanceSetting: { findUnique }, $executeRaw: executeRaw } as unknown as PushClient;
    // The global client is mocked as an empty object: touching it would throw.
    await expect(queuePush(client, { userIds: ["user-1"] }, { kind: "event-message", organisationId: "org-1", title: "Meetup", body: "Doors open", url: "/org/meetup" })).resolves.toBe(2);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    findUnique.mockResolvedValueOnce({ webPushEnabled: false, webPushPublicKey: "public", webPushPrivateKeyEncrypted: "sealed", webPushSubject: null });
    await expect(queuePush(client, { userIds: ["user-1"] }, { kind: "event-message", organisationId: "org-1", title: "Meetup", body: "Doors open", url: "/org/meetup" })).resolves.toBe(0);
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });
});
