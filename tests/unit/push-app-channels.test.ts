import crypto from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appDeviceLabel, appPushTokenDigestInput, normaliseAppPushToken, APP_DEVICE_LABEL_MAX } from "@/lib/push/appDevice";
import {
  classifyFcmResponse,
  clearFcmTokenCache,
  createFcmTransport,
  fcmErrorCode,
  fcmRequestBody,
  parseFcmServiceAccount,
  FCM_API,
  FCM_TOKEN_URL,
  type FcmIdentity,
} from "@/lib/push/fcm";
import {
  apnsProviderToken,
  apnsReason,
  apnsRequestBody,
  classifyApnsResponse,
  clearApnsProviderTokenCache,
  createApnsTransport,
  parseApnsIdentifiers,
  parseApnsPrivateKey,
  type ApnsIdentity,
} from "@/lib/push/apns";
import type { AppPushMessage } from "@/lib/push/appTransport";
import { platformsOf } from "@/lib/push/appSettings";

/*
 * Push notifications, part 2 (roadmap 5.4, docs/PUSH_NOTIFICATIONS.md): the
 * app device tokens, the FCM HTTP v1 channel (credentials, OAuth token,
 * request, answers) and the APNs token-auth channel (credentials, provider
 * token, HTTP/2 request against a local server, answers).
 */

const rsaKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ecKey = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const p384Key = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const FCM_TOKEN = `dKx7${"a".repeat(60)}:APA91b${"Z".repeat(100)}`;
const APNS_TOKEN = "AB".repeat(32);

function message(overrides: Partial<AppPushMessage> = {}): AppPushMessage {
  return {
    token: FCM_TOKEN,
    title: "Meetup at the library",
    body: "The start moved to 18:30.",
    url: "/riverside/meetup",
    kind: "event-moved",
    tag: "psm123",
    ttlSeconds: 3600,
    expiresAt: new Date("2027-03-01T12:00:00.000Z"),
    urgency: "high",
    ...overrides,
  };
}

function serviceAccount(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "service_account",
    project_id: "example-events",
    private_key_id: "abc",
    private_key: rsaKey,
    client_email: "push-sender@example-events.iam.gserviceaccount.com",
    token_uri: "https://attacker.example/token",
    ...overrides,
  });
}

describe("app device tokens", () => {
  it("accepts each platform's token shape only, and lower-cases APNs tokens", () => {
    expect(normaliseAppPushToken("android", FCM_TOKEN)).toBe(FCM_TOKEN);
    expect(normaliseAppPushToken("android", "short")).toBeNull();
    expect(normaliseAppPushToken("android", `${FCM_TOKEN}/../x`)).toBeNull();
    expect(normaliseAppPushToken("ios", APNS_TOKEN)).toBe(APNS_TOKEN.toLowerCase());
    expect(normaliseAppPushToken("ios", FCM_TOKEN)).toBeNull();
    expect(normaliseAppPushToken("ios", `${APNS_TOKEN}/x`)).toBeNull();
  });

  it("keeps an Android and an iOS token apart in the digest", () => {
    expect(appPushTokenDigestInput("android", "ab".repeat(32))).not.toBe(appPushTokenDigestInput("ios", "ab".repeat(32)));
  });

  it("describes the phone from the app's device name, clipped, without control characters", () => {
    expect(appDeviceLabel("android", "Pixel 8")).toBe("Pixel 8 (Android app)");
    expect(appDeviceLabel("ios", null)).toBe("iOS app");
    expect(appDeviceLabel("ios", " \u0000 ")).toBe("iOS app");
    const long = appDeviceLabel("android", "x".repeat(200));
    expect(Array.from(long).length).toBeLessThanOrEqual(APP_DEVICE_LABEL_MAX);
    expect(long.endsWith("… (Android app)")).toBe(true);
  });
});

describe("which channels are on", () => {
  const off = { webPushEnabled: false, webPushPublicKey: null, webPushPrivateKeyEncrypted: null, fcmEnabled: false, fcmProjectId: null, fcmServiceAccountEncrypted: null, apnsEnabled: false, apnsTeamId: null, apnsKeyId: null, apnsBundleId: null, apnsPrivateKeyEncrypted: null };

  it("needs both the switch and the credentials for each channel", () => {
    expect(platformsOf(null)).toEqual([]);
    expect(platformsOf(off)).toEqual([]);
    expect(platformsOf({ ...off, fcmEnabled: true })).toEqual([]);
    expect(platformsOf({ ...off, fcmEnabled: true, fcmProjectId: "example-events", fcmServiceAccountEncrypted: "c" })).toEqual(["android"]);
    expect(platformsOf({ ...off, apnsEnabled: true, apnsTeamId: "A", apnsKeyId: "B", apnsBundleId: "org.example.app" })).toEqual([]);
    expect(platformsOf({ ...off, apnsEnabled: true, apnsTeamId: "A", apnsKeyId: "B", apnsBundleId: "org.example.app", apnsPrivateKeyEncrypted: "c", webPushEnabled: true, webPushPublicKey: "p", webPushPrivateKeyEncrypted: "k" })).toEqual(["web", "ios"]);
  });
});

describe("FCM credentials", () => {
  it("keeps the project, the address and the key from a service account file", () => {
    const parsed = parseFcmServiceAccount(serviceAccount());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.projectId).toBe("example-events");
    expect(parsed.value.clientEmail).toBe("push-sender@example-events.iam.gserviceaccount.com");
    expect(parsed.value.privateKey).toContain("BEGIN PRIVATE KEY");
    // The token_uri of the file is never kept or used.
    expect(JSON.stringify(parsed.value)).not.toContain("attacker.example");
  });

  it("refuses other files without repeating them", () => {
    const cases = [
      "",
      "not json",
      serviceAccount({ type: "authorized_user" }),
      serviceAccount({ project_id: "Bad Project" }),
      serviceAccount({ client_email: "nobody" }),
      serviceAccount({ private_key: "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----" }),
      serviceAccount({ private_key: ecKey }),
      "x".repeat(20_001),
    ];
    for (const input of cases) {
      const parsed = parseFcmServiceAccount(input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).not.toContain("BEGIN");
        expect(parsed.error).not.toContain("nope");
      }
    }
  });
});

describe("FCM requests and answers", () => {
  const identity: FcmIdentity = { projectId: "example-events", clientEmail: "push-sender@example-events.iam.gserviceaccount.com", privateKey: rsaKey };

  beforeEach(() => clearFcmTokenCache());

  it("builds a v1 message with the text, the site path and the platform options", () => {
    expect(fcmRequestBody(message({ urgency: "normal", ttlSeconds: 90.7 }))).toEqual({
      message: {
        token: FCM_TOKEN,
        notification: { title: "Meetup at the library", body: "The start moved to 18:30." },
        data: { url: "/riverside/meetup", kind: "event-moved", tag: "psm123" },
        android: { priority: "NORMAL", ttl: "90s", notification: { tag: "psm123" } },
      },
    });
  });

  it("reads only known error codes", () => {
    expect(fcmErrorCode({ error: { details: [{ "@type": "x", errorCode: "UNREGISTERED" }] } })).toBe("UNREGISTERED");
    expect(fcmErrorCode({ error: { details: [{ errorCode: "SOMETHING <script>" }] } })).toBeNull();
    expect(fcmErrorCode(null)).toBeNull();
  });

  it("deletes the device only when FCM says it is unregistered, and never blames a device for our credentials", () => {
    expect(classifyFcmResponse(200, null)).toEqual({ result: "sent" });
    expect(classifyFcmResponse(404, "UNREGISTERED")).toMatchObject({ result: "gone" });
    expect(classifyFcmResponse(400, "UNREGISTERED")).toMatchObject({ result: "gone" });
    expect(classifyFcmResponse(400, "INVALID_ARGUMENT")).toEqual({ result: "failed", reason: "HTTP 400 INVALID_ARGUMENT" });
    // A token from another Firebase project (a debug build, say) counts against that phone, not the channel.
    expect(classifyFcmResponse(403, "SENDER_ID_MISMATCH")).toEqual({ result: "failed", reason: "HTTP 403 SENDER_ID_MISMATCH" });
    expect(classifyFcmResponse(403, null)).toMatchObject({ result: "failed", channelFault: true });
    expect(classifyFcmResponse(403, "THIRD_PARTY_AUTH_ERROR")).toMatchObject({ result: "failed", channelFault: true });
    expect(classifyFcmResponse(401, "THIRD_PARTY_AUTH_ERROR")).toMatchObject({ result: "failed", channelFault: true });
    expect(classifyFcmResponse(429, "QUOTA_EXCEEDED", "120")).toEqual({ result: "retry", reason: "HTTP 429 QUOTA_EXCEEDED", retryAfterMs: 120_000 });
    expect(classifyFcmResponse(503, null)).toMatchObject({ result: "retry", reason: "HTTP 503" });
  });

  it("signs in once with the service account, caches the token and sends to the project's endpoint", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === FCM_TOKEN_URL) return Response.json({ access_token: "ya29.test-token", expires_in: 3599 });
      return Response.json({ name: "projects/example-events/messages/1" });
    });
    const transport = createFcmTransport(identity, { fetchImpl });
    await expect(transport.send(message())).resolves.toEqual({ result: "sent" });
    await expect(transport.send(message({ tag: "psm124" }))).resolves.toEqual({ result: "sent" });
    expect(calls.filter((call) => call.url === FCM_TOKEN_URL)).toHaveLength(1);
    const grant = new URLSearchParams(String(calls[0]!.init.body));
    expect(grant.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const claims = decodeJwt(grant.get("assertion")!);
    expect(claims).toMatchObject({ iss: identity.clientEmail, aud: FCM_TOKEN_URL, scope: "https://www.googleapis.com/auth/firebase.messaging" });
    const send = calls[1]!;
    expect(send.url).toBe(`${FCM_API}/example-events/messages:send`);
    expect((send.init.headers as Record<string, string>).authorization).toBe("Bearer ya29.test-token");
    expect(send.init.redirect).toBe("error");
    expect(JSON.parse(String(send.init.body)).message.token).toBe(FCM_TOKEN);
    // Only Google's fixed hosts are called.
    expect(calls.every((call) => call.url.startsWith("https://oauth2.googleapis.com/") || call.url.startsWith("https://fcm.googleapis.com/"))).toBe(true);
  });

  it("shares one access token request between concurrent sends with a cold cache", async () => {
    let tokens = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === FCM_TOKEN_URL) {
        tokens++;
        await gate;
        return Response.json({ access_token: "ya29.shared", expires_in: 3600 });
      }
      return Response.json({ name: "projects/example-events/messages/1" });
    });
    const transport = createFcmTransport(identity, { fetchImpl });
    const sends = Array.from({ length: 10 }, (_, index) => transport.send(message({ tag: `psm${index}` })));
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    expect(await Promise.all(sends)).toEqual(Array.from({ length: 10 }, () => ({ result: "sent" })));
    expect(tokens).toBe(1);
  });

  it("shares a failed token request too, and every waiting send gets the failure", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetchImpl = vi.fn(async () => {
      await gate;
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    });
    const transport = createFcmTransport(identity, { fetchImpl });
    const sends = [transport.send(message()), transport.send(message()), transport.send(message())];
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    for (const outcome of await Promise.all(sends)) expect(outcome).toMatchObject({ result: "failed", channelFault: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("maps an unregistered token to gone and a rejected access token to a retry with a new token", async () => {
    let tokens = 0;
    let sends = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === FCM_TOKEN_URL) return Response.json({ access_token: `token-${++tokens}`, expires_in: 3600 });
      sends++;
      if (sends === 1) return Response.json({ error: { code: 404, status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
      return new Response("{}", { status: 401 });
    });
    const transport = createFcmTransport(identity, { fetchImpl });
    await expect(transport.send(message())).resolves.toMatchObject({ result: "gone" });
    await expect(transport.send(message())).resolves.toMatchObject({ result: "retry", channelFault: true });
    await transport.send(message());
    expect(tokens).toBe(2);
  });

  it("fails as the channel's fault when Google refuses the service account, and asks again only after a minute", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":"invalid_grant"}', { status: 400 }));
    const transport = createFcmTransport(identity, { fetchImpl });
    await expect(transport.send(message())).resolves.toEqual({ result: "failed", reason: "Firebase refused the service account", channelFault: true });
    await expect(transport.send(message())).resolves.toMatchObject({ result: "failed", channelFault: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries when Google can't be reached", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === FCM_TOKEN_URL) return Response.json({ access_token: "t", expires_in: 3600 });
      throw new TypeError("fetch failed");
    });
    await expect(createFcmTransport(identity, { fetchImpl }).send(message())).resolves.toEqual({ result: "retry", reason: "Network error" });
  });
});

describe("APNs credentials", () => {
  it("checks the identifiers", () => {
    expect(parseApnsIdentifiers({ teamId: " a1b2c3d4e5 ", keyId: "K1L2M3N4O5", bundleId: "org.example.events" })).toEqual({ ok: true, value: { teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5", bundleId: "org.example.events" } });
    expect(parseApnsIdentifiers({ teamId: "short", keyId: "K1L2M3N4O5", bundleId: "org.example.events" }).ok).toBe(false);
    expect(parseApnsIdentifiers({ teamId: "A1B2C3D4E5", keyId: "K1", bundleId: "org.example.events" }).ok).toBe(false);
    expect(parseApnsIdentifiers({ teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5", bundleId: "events" }).ok).toBe(false);
    expect(parseApnsIdentifiers({ teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5", bundleId: "org.example/../x" }).ok).toBe(false);
  });

  it("takes a P-256 .p8 key only, without repeating it", () => {
    expect(parseApnsPrivateKey(ecKey)).toMatchObject({ ok: true });
    for (const input of ["", rsaKey, p384Key, "-----BEGIN PRIVATE KEY-----\nsecretish\n-----END PRIVATE KEY-----", "MIGTAgEAMBMG"]) {
      const parsed = parseApnsPrivateKey(input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).not.toContain("secretish");
    }
  });
});

describe("APNs requests and answers", () => {
  const identity: ApnsIdentity = { teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5", bundleId: "org.example.events", privateKey: ecKey, sandbox: false };
  let server: http2.Http2Server | null = null;

  beforeEach(() => clearApnsProviderTokenCache());
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  async function listen(handler: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders, body: string) => void) {
    const sessions = { count: 0 };
    server = http2.createServer();
    server.on("session", () => sessions.count++);
    server.on("stream", (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => handler(stream, headers, Buffer.concat(chunks).toString("utf8")));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return { origin: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, sessions };
  }

  it("signs an ES256 provider token with the key id and team, and reuses it", async () => {
    const first = await apnsProviderToken(identity, 1_000_000);
    expect(decodeProtectedHeader(first)).toMatchObject({ alg: "ES256", kid: "K1L2M3N4O5" });
    expect(decodeJwt(first)).toMatchObject({ iss: "A1B2C3D4E5", iat: 1000 });
    expect(await apnsProviderToken(identity, 1_000_000 + 49 * 60_000)).toBe(first);
    expect(await apnsProviderToken(identity, 1_000_000 + 51 * 60_000)).not.toBe(first);
  });

  it("puts the text in aps.alert and the site path beside it", () => {
    expect(apnsRequestBody(message({ token: APNS_TOKEN }))).toEqual({
      aps: { alert: { title: "Meetup at the library", body: "The start moved to 18:30." }, sound: "default" },
      url: "/riverside/meetup",
      kind: "event-moved",
      tag: "psm123",
    });
  });

  it("deletes the device only when Apple says it is gone, and never blames a device for our key", () => {
    expect(classifyApnsResponse(200, null)).toEqual({ result: "sent" });
    expect(classifyApnsResponse(410, "Unregistered")).toMatchObject({ result: "gone" });
    expect(classifyApnsResponse(400, "BadDeviceToken")).toEqual({ result: "failed", reason: "HTTP 400 BadDeviceToken" });
    expect(classifyApnsResponse(400, "DeviceTokenNotForTopic")).toEqual({ result: "failed", reason: "HTTP 400 DeviceTokenNotForTopic" });
    expect(classifyApnsResponse(400, "TopicDisallowed")).toMatchObject({ result: "failed", channelFault: true });
    expect(classifyApnsResponse(403, "InvalidProviderToken")).toMatchObject({ result: "failed", channelFault: true });
    expect(classifyApnsResponse(403, "ExpiredProviderToken")).toMatchObject({ result: "retry", channelFault: true });
    expect(classifyApnsResponse(429, "TooManyRequests")).toMatchObject({ result: "retry" });
    expect(classifyApnsResponse(503, null)).toMatchObject({ result: "retry", reason: "HTTP 503" });
    expect(apnsReason('{"reason":"BadDeviceToken"}')).toBe("BadDeviceToken");
    expect(apnsReason('{"reason":"<b>x</b>"}')).toBeNull();
  });

  it("sends over one HTTP/2 connection with Apple's headers", async () => {
    const seen: Array<{ headers: http2.IncomingHttpHeaders; body: string }> = [];
    const { origin, sessions } = await listen((stream, headers, body) => {
      seen.push({ headers, body });
      stream.respond({ ":status": 200, "apns-id": "x" });
      stream.end();
    });
    const transport = createApnsTransport(identity, { origin });
    await expect(transport.send(message({ token: APNS_TOKEN.toLowerCase() }))).resolves.toEqual({ result: "sent" });
    await expect(transport.send(message({ token: APNS_TOKEN.toLowerCase(), urgency: "normal" }))).resolves.toEqual({ result: "sent" });
    await transport.close();
    expect(sessions.count).toBe(1);
    const first = seen[0]!;
    expect(first.headers[":method"]).toBe("POST");
    expect(first.headers[":path"]).toBe(`/3/device/${APNS_TOKEN.toLowerCase()}`);
    expect(first.headers["apns-topic"]).toBe("org.example.events");
    expect(first.headers["apns-push-type"]).toBe("alert");
    expect(first.headers["apns-priority"]).toBe("10");
    expect(seen[1]!.headers["apns-priority"]).toBe("5");
    expect(first.headers["apns-expiration"]).toBe(String(Date.parse("2027-03-01T12:00:00.000Z") / 1000));
    const token = String(first.headers.authorization).replace(/^bearer /, "");
    expect(decodeProtectedHeader(token).kid).toBe("K1L2M3N4O5");
    expect(JSON.parse(first.body).aps.alert.title).toBe("Meetup at the library");
  });

  it("maps Apple's answers, and signs a new provider token after ExpiredProviderToken", async () => {
    const answers: Array<[number, string]> = [[410, '{"reason":"Unregistered"}'], [400, '{"reason":"BadDeviceToken"}'], [403, '{"reason":"ExpiredProviderToken"}'], [200, ""]];
    const authorizations: string[] = [];
    const { origin } = await listen((stream, headers) => {
      authorizations.push(String(headers.authorization));
      const [status, body] = answers.shift()!;
      stream.respond({ ":status": status, "content-type": "application/json" });
      stream.end(body);
    });
    const transport = createApnsTransport(identity, { origin });
    const send = () => transport.send(message({ token: APNS_TOKEN.toLowerCase() }));
    await expect(send()).resolves.toMatchObject({ result: "gone" });
    await expect(send()).resolves.toEqual({ result: "failed", reason: "HTTP 400 BadDeviceToken" });
    // Signed in the same second the provider token would be byte-identical; move the clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await expect(send()).resolves.toMatchObject({ result: "retry", channelFault: true });
      vi.setSystemTime(Date.now() + 2_000);
      await expect(send()).resolves.toEqual({ result: "sent" });
    } finally {
      vi.useRealTimers();
    }
    await transport.close();
    expect(authorizations[0]).toBe(authorizations[2]);
    expect(authorizations[3]).not.toBe(authorizations[2]);
  });

  it("retries when Apple can't be reached", async () => {
    const transport = createApnsTransport(identity, { origin: "http://127.0.0.1:1", timeoutMs: 2_000 });
    await expect(transport.send(message({ token: APNS_TOKEN.toLowerCase() }))).resolves.toMatchObject({ result: "retry" });
    await transport.close();
  });
});
