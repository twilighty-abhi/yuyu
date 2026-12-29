import { createHash } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { importSPKI, decodeJwt, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { passStateVersion, passVersion, type WalletPassContent } from "@/lib/wallet/content";
import { buildApplePassJson } from "@/lib/wallet/apple";
import { buildGoogleObject, buildGoogleObjectPatch, googleClassId, googleObjectId, googleObjectState } from "@/lib/wallet/google";
import { classifyApnsReply, isApnsPushTokenShape, sendWalletPushes } from "@/lib/wallet/apns";
import { classifyGoogleStatus, clearGoogleTokenCache, GOOGLE_TOKEN_URL, GOOGLE_WALLET_API, patchGoogleWalletResource } from "@/lib/wallet/googleApi";
import { appleWebServiceUrl, isWalletPassTokenShape, newWalletPassToken, nextChangedAt, snapshotContent, walletPassTokenHash } from "@/lib/wallet/live";
import { decryptWalletPushToken, encryptWalletPushToken } from "@/lib/wallet/pushTokens";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { applePassAuthorization } from "@/lib/wallet/webService";
import { walletRetryDelayMs } from "@/lib/wallet/updates";
import { makeServiceAccountJson, makeWalletTestCertificates } from "@/tests/helpers/walletTestCertificates";

/*
 * Wallet pass live updates (docs/WALLET_PASSES.md, "Live updates"): the
 * live and voided pass formats, stable Google ids and states, the change
 * digest, token helpers, push-token encryption, the APNs client against a
 * local HTTP/2 server, and the Google REST client against a fake fetch.
 */

const QR = "qrSecretTicketValue_0123456789abcdef";
const identity = { passTypeId: "pass.org.example.events", teamId: "A1B2C3D4E5" };

function content(overrides: Partial<WalletPassContent> = {}): WalletPassContent {
  return {
    kind: "ticket",
    sourceId: "rsvp_123",
    organisationId: "org_1",
    classKey: "e-event_1",
    qrValue: QR,
    title: "Community Tech Meetup",
    organisationName: "Riverside Makers",
    holderName: "Ada Lovelace",
    startsAt: new Date("2030-03-14T10:00:00Z"),
    endsAt: new Date("2030-03-14T16:00:00Z"),
    timeZone: "Europe/London",
    location: "Riverside Library, Hall B",
    isOnline: false,
    accentColor: "#0F766E",
    coverKey: null,
    logoKey: null,
    coordinates: [{ latitude: 51.5072, longitude: -0.1276 }],
    pageUrl: null,
    crew: false,
    events: [],
    ...overrides,
  };
}

const savedEnv = { key: process.env.MFA_ENCRYPTION_KEY, base: process.env.NEXT_PUBLIC_BASE_URL };
beforeEach(() => {
  process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString("base64");
});
afterEach(() => {
  process.env.MFA_ENCRYPTION_KEY = savedEnv.key;
  process.env.NEXT_PUBLIC_BASE_URL = savedEnv.base;
});

describe("Apple live passes", () => {
  const webService = { url: "https://events.example.org/api/wallet/apple", authenticationToken: "t".repeat(43) };

  it("adds the web service, change messages and self-updating wording only when live", () => {
    const live = buildApplePassJson(content(), identity, undefined, { webService });
    expect(live).toMatchObject({ webServiceURL: webService.url, authenticationToken: webService.authenticationToken, barcodes: [{ message: QR }] });
    expect(live.eventTicket.secondaryFields.map((field) => field.changeMessage)).toEqual(["The date changed to %@.", "The time changed to %@."]);
    expect(JSON.stringify(live.eventTicket.backFields)).toContain("updates itself");
    expect(live).not.toHaveProperty("voided");
    const still = buildApplePassJson(content(), identity);
    expect(still).not.toHaveProperty("webServiceURL");
    expect(still).not.toHaveProperty("authenticationToken");
    expect(JSON.stringify(still)).not.toContain("changeMessage");
  });

  it("voids a cancelled or used ticket: no QR, no lock-screen locations, a status field", () => {
    for (const [status, label] of [["cancelled", "Cancelled"], ["checkedIn", "Checked in"]] as const) {
      const json = buildApplePassJson(content(), identity, undefined, { webService, status });
      expect(json).toMatchObject({ voided: true, eventTicket: { headerFields: [{ key: "status", value: label }] } });
      expect(json).not.toHaveProperty("barcodes");
      expect(json).not.toHaveProperty("barcode");
      expect(json).not.toHaveProperty("locations");
      expect(JSON.stringify(json)).not.toContain(QR);
    }
  });

  it("words a pass whose registration is gone from the stored snapshot only", () => {
    const snapshot = snapshotContent({ serialNumber: "ticket-rsvp_9", organisationId: "org_1", classKey: "e-event_1", title: "Community Tech Meetup", startsAt: new Date("2030-03-14T10:00:00Z"), endsAt: new Date("2030-03-14T16:00:00Z"), timeZone: "Europe/London" }, "Riverside Makers");
    expect(snapshot).toMatchObject({ kind: "ticket", sourceId: "rsvp_9", qrValue: "", holderName: "" });
    const json = buildApplePassJson(snapshot, identity, undefined, { webService, status: "cancelled" });
    expect(json.serialNumber).toBe("ticket-rsvp_9");
    expect(json).not.toHaveProperty("barcodes");
    expect(JSON.stringify(json.eventTicket.auxiliaryFields)).not.toContain("GUEST");
    expect(snapshotContent({ serialNumber: "pass-p_1", organisationId: "o", classKey: "g-g_1", title: "Fest", startsAt: new Date(0), endsAt: new Date(0), timeZone: "UTC" }, "O").kind).toBe("groupPass");
  });
});

describe("Google live passes", () => {
  it("uses stable live ids that never carry the QR value, and keeps v1 ids unchanged", () => {
    const c = content();
    expect(googleObjectId("3388", c, true)).toBe("3388.yuyu-live-ticket-rsvp_123");
    expect(googleClassId("3388", c, true)).toBe("3388.yuyu-live-e-event_1");
    expect(googleObjectId("3388", content({ kind: "groupPass", sourceId: "pass_1", classKey: "g-group_1" }), true)).toBe("3388.yuyu-live-pass-pass_1");
    expect(googleObjectId("3388", c)).toMatch(/^3388\.yuyu-ticket-rsvp_123-[0-9a-f]{12}$/);
    // The organisation id is not shown, so it never changes a v1 id.
    expect(passVersion(c)).toBe(passVersion(content({ organisationId: "org_2" })));
    expect(googleObjectId("3388", c, true)).not.toContain(QR);
  });

  it("maps a pass status to Google's object state", () => {
    expect(googleObjectState("active")).toBe("ACTIVE");
    expect(googleObjectState("cancelled")).toBe("INACTIVE");
    expect(googleObjectState("checkedIn")).toBe("COMPLETED");
    const object = buildGoogleObject(content(), "3388", { logoUrl: null, heroUrl: null }, { live: true, status: "cancelled" });
    expect(object).toMatchObject({ id: "3388.yuyu-live-ticket-rsvp_123", classId: "3388.yuyu-live-e-event_1", state: "INACTIVE" });
    expect(JSON.stringify(object.textModulesData)).toContain("no longer valid");
  });

  it("puts the QR value only on a usable ticket, and never an empty one", () => {
    const images = { logoUrl: null, heroUrl: null };
    expect(buildGoogleObject(content(), "3388", images, { live: true, status: "active" }).barcode).toEqual({ type: "QR_CODE", value: QR });
    for (const status of ["cancelled", "checkedIn"] as const) {
      const object = buildGoogleObject(content(), "3388", images, { live: true, status });
      expect(object).not.toHaveProperty("barcode");
      expect(JSON.stringify(object)).not.toContain(QR);
    }
    // Built from a deleted registration's snapshot: no QR value at all.
    const snapshot = snapshotContent(
      { serialNumber: "ticket-rsvp_123", organisationId: "org_1", classKey: "e-event_1", title: "Community Tech Meetup", startsAt: new Date("2030-03-14T10:00:00Z"), endsAt: new Date("2030-03-14T16:00:00Z"), timeZone: "UTC" },
      "Riverside Makers",
    );
    expect(buildGoogleObject(snapshot, "3388", images, { live: true, status: "active" })).not.toHaveProperty("barcode");
  });

  it("patches a voided object with its state alone and clears its stored QR value", () => {
    const images = { logoUrl: null, heroUrl: "https://events.example.test/hero.png" };
    expect(buildGoogleObjectPatch(content(), "3388", images, "active")).toMatchObject({ state: "ACTIVE", ticketHolderName: "Ada Lovelace", barcode: { value: QR } });
    for (const status of ["cancelled", "checkedIn"] as const) {
      const patch = buildGoogleObjectPatch(content(), "3388", images, status);
      expect(Object.keys(patch).sort()).toEqual(["barcode", "state", "textModulesData"]);
      expect(patch.barcode).toBeNull();
      expect(JSON.stringify(patch)).not.toContain(QR);
      const fallback = buildGoogleObjectPatch(content(), "3388", images, status, { clearBarcode: false });
      expect(Object.keys(fallback).sort()).toEqual(["state", "textModulesData"]);
    }
    expect(buildGoogleObjectPatch(content(), "3388", images, "checkedIn").state).toBe("COMPLETED");
  });
});

describe("change digest", () => {
  it("changes with what the pass shows and its status, never with the QR value alone", () => {
    const base = passStateVersion(content(), "active");
    expect(passStateVersion(content(), "active")).toBe(base);
    expect(passStateVersion(content({ qrValue: "another" }), "active")).toBe(base);
    expect(passStateVersion(content({ location: "Harbour Hall" }), "active")).not.toBe(base);
    expect(passStateVersion(content({ startsAt: new Date("2030-03-15T10:00:00Z") }), "active")).not.toBe(base);
    expect(passStateVersion(content(), "cancelled")).not.toBe(base);
    expect(passStateVersion(content(), "checkedIn")).not.toBe(passStateVersion(content(), "cancelled"));
  });

  it("differs from the digests of a ticket pass issued while its QR held the ticket token", () => {
    // What the digests were before the QR generation marker (lib/wallet/content.ts).
    const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const legacyState = (c: WalletPassContent, status: string) => {
      const { qrValue: _qr, ...shown } = c;
      void _qr;
      return sha({ status, shown }).slice(0, 32);
    };
    const legacyVersion = (c: WalletPassContent) => {
      const { qrValue: _qr, organisationId: _organisation, ...shown } = c;
      void _qr;
      void _organisation;
      return sha(shown).slice(0, 12);
    };
    const ticket = content();
    // An active ticket is delivered again, and a Google pass saved again gets a new object id.
    expect(passStateVersion(ticket, "active")).not.toBe(legacyState(ticket, "active"));
    expect(passVersion(ticket)).not.toBe(legacyVersion(ticket));
    expect(googleObjectId("3388", ticket)).not.toBe(`3388.yuyu-ticket-rsvp_123-${legacyVersion(ticket)}`);
    // Passes that show no QR are left alone: voided ones, and a deleted registration's snapshot.
    expect(passStateVersion(ticket, "cancelled")).toBe(legacyState(ticket, "cancelled"));
    expect(passStateVersion(ticket, "checkedIn")).toBe(legacyState(ticket, "checkedIn"));
    expect(passStateVersion(content({ qrValue: "" }), "active")).toBe(legacyState(content({ qrValue: "" }), "active"));
    // Group passes always held a scan code, and the event's shared Google class shows no QR: both unchanged.
    const groupPass = content({ kind: "groupPass", sourceId: "pass_1", classKey: "g-group_1" });
    expect(passStateVersion(groupPass, "active")).toBe(legacyState(groupPass, "active"));
    expect(passVersion(groupPass)).toBe(legacyVersion(groupPass));
    expect(googleClassId("3388", ticket)).toBe(`3388.yuyu-e-event_1-${legacyVersion({ ...ticket, holderName: "", sourceId: "", qrValue: "", crew: false, events: [] })}`);
    // The marker is a constant: it never carries the QR value.
    expect(passVersion(content({ qrValue: "another" }))).toBe(passVersion(ticket));
  });
});

describe("live pass helpers", () => {
  it("makes 256-bit url-safe tokens and stores their SHA-256", () => {
    const token = newWalletPassToken();
    expect(isWalletPassTokenShape(token)).toBe(true);
    expect(token).not.toBe(newWalletPassToken());
    expect(walletPassTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(isWalletPassTokenShape("short")).toBe(false);
    expect(isWalletPassTokenShape(`${token}=`)).toBe(false);
  });

  it("reads only `ApplePass <token>` authorization headers", () => {
    const token = newWalletPassToken();
    expect(applePassAuthorization(`ApplePass ${token}`)).toBe(token);
    for (const header of [null, "", token, `Bearer ${token}`, `ApplePass ${token} extra`, "ApplePass short", `applepass ${token}`]) {
      expect(applePassAuthorization(header)).toBeNull();
    }
  });

  it("gives the web service address only for a public https base", () => {
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.org/";
    expect(appleWebServiceUrl()).toBe("https://events.example.org/api/wallet/apple");
    for (const base of ["http://events.example.org", "", "not a url", "https://user:pass@events.example.org"]) {
      process.env.NEXT_PUBLIC_BASE_URL = base;
      expect(appleWebServiceUrl()).toBeNull();
    }
  });

  it("moves changedAt forward in whole seconds, always past the previous one", () => {
    const now = new Date("2030-01-01T00:00:00.250Z");
    expect(nextChangedAt(null, now).toISOString()).toBe("2030-01-01T00:00:01.000Z");
    expect(nextChangedAt(new Date("2030-01-01T00:00:01.000Z"), now).toISOString()).toBe("2030-01-01T00:00:02.000Z");
    expect(nextChangedAt(new Date("2029-12-31T00:00:00.000Z"), now).toISOString()).toBe("2030-01-01T00:00:01.000Z");
  });

  it("backs off retries up to three hours", () => {
    expect(walletRetryDelayMs(1)).toBe(60_000);
    expect(walletRetryDelayMs(2)).toBe(300_000);
    expect(walletRetryDelayMs(99)).toBe(3 * 60 * 60_000);
  });

  it("encrypts push tokens and refuses other instance secrets read back as one", () => {
    const token = "ab".repeat(32);
    const encrypted = encryptWalletPushToken(token);
    expect(encrypted).not.toContain(token);
    expect(decryptWalletPushToken(encrypted)).toBe(token);
    expect(decryptWalletPushToken(encryptInstanceConfigSecret(token, "smtpPassword"))).toBeNull();
    expect(decryptWalletPushToken("v1.bad.bad.bad")).toBeNull();
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 4).toString("base64");
    expect(decryptWalletPushToken(encrypted)).toBeNull();
  });
});

describe("APNs client", () => {
  it("classifies Apple's replies", () => {
    expect(classifyApnsReply(200, null)).toBe("sent");
    expect(classifyApnsReply(410, "Unregistered")).toBe("gone");
    expect(classifyApnsReply(400, "BadDeviceToken")).toBe("gone");
    expect(classifyApnsReply(400, "DeviceTokenNotForTopic")).toBe("gone");
    expect(classifyApnsReply(400, "BadTopic")).toBe("rejected");
    expect(classifyApnsReply(403, "BadCertificate")).toBe("rejected");
    expect(classifyApnsReply(429, "TooManyRequests")).toBe("retry");
    expect(classifyApnsReply(503, null)).toBe("retry");
    expect(isApnsPushTokenShape("ab".repeat(32))).toBe(true);
    expect(isApnsPushTokenShape("../../etc")).toBe(false);
  });

  it("sends one empty push per token with the pass type as topic, over a client certificate", async () => {
    const certs = makeWalletTestCertificates();
    const seen: Array<{ path: string; topic: string; body: string; clientCert: boolean }> = [];
    const server = http2.createSecureServer({ cert: certs.certificatePem, key: certs.keyPem, requestCert: true, rejectUnauthorized: false });
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      stream.on("end", () => {
        const path = String(headers[":path"]);
        const socket = stream.session?.socket as { getPeerCertificate?: () => { subject?: unknown } } | undefined;
        seen.push({ path, topic: String(headers["apns-topic"]), body, clientCert: Boolean(socket?.getPeerCertificate?.()?.subject) });
        const token = path.split("/").pop()!;
        if (token.startsWith("aa")) {
          stream.respond({ ":status": 200 });
          stream.end();
        } else if (token.startsWith("bb")) {
          stream.respond({ ":status": 410, "content-type": "application/json" });
          stream.end(JSON.stringify({ reason: "Unregistered" }));
        } else if (token.startsWith("cc")) {
          stream.respond({ ":status": 400, "content-type": "application/json" });
          stream.end(JSON.stringify({ reason: "BadTopic" }));
        } else {
          stream.respond({ ":status": 503 });
          stream.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const tokens = ["aa".repeat(32), "bb".repeat(32), "cc".repeat(32), "dd".repeat(32), "not-a-token"];
      const { outcomes, reasons } = await sendWalletPushes({
        topic: certs.passTypeId,
        certificatePem: `${certs.certificatePem}${certs.caPem}`,
        keyPem: certs.keyPem,
        pushTokens: tokens,
        origin: `https://127.0.0.1:${port}`,
        tls: { ca: certs.caPem, checkServerIdentity: () => undefined },
      });
      expect(Object.fromEntries(outcomes)).toEqual({ [tokens[0]!]: "sent", [tokens[1]!]: "gone", [tokens[2]!]: "rejected", [tokens[3]!]: "retry", "not-a-token": "gone" });
      expect(reasons.has("BadTopic")).toBe(true);
      expect(seen).toHaveLength(4);
      for (const request of seen) {
        expect(request.topic).toBe(certs.passTypeId);
        expect(request.body).toBe("{}");
        expect(request.path).toMatch(/^\/3\/device\/[0-9a-f]{64}$/);
        expect(request.clientCert).toBe(true);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports every token for retry when Apple can't be reached", async () => {
    const certs = makeWalletTestCertificates();
    const { outcomes } = await sendWalletPushes({ topic: certs.passTypeId, certificatePem: certs.certificatePem, keyPem: certs.keyPem, pushTokens: ["aa".repeat(32)], origin: "https://127.0.0.1:1", timeoutMs: 2000 });
    expect(outcomes.get("aa".repeat(32))).toBe("retry");
  });
});

describe("Google Wallet REST client", () => {
  beforeEach(() => clearGoogleTokenCache());

  it("gets a scoped service-account token once, then patches by id", async () => {
    const account = makeServiceAccountJson();
    const parsed = JSON.parse(account.json) as { private_key: string };
    const google = { issuerId: "3388000000012345678", clientEmail: account.clientEmail, privateKey: parsed.private_key };
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === GOOGLE_TOKEN_URL) return Response.json({ access_token: "access-1", expires_in: 3600 });
      return new Response("{}", { status: url.includes("missing") ? 404 : 200 });
    };
    await expect(patchGoogleWalletResource({ identity: google, resource: "eventTicketObject", id: "3388.yuyu-live-ticket-r1", body: { state: "INACTIVE" }, fetchImpl })).resolves.toBe("ok");
    await expect(patchGoogleWalletResource({ identity: google, resource: "eventTicketClass", id: "3388.missing", body: {}, fetchImpl })).resolves.toBe("missing");
    expect(calls.filter((call) => call.url === GOOGLE_TOKEN_URL)).toHaveLength(1);
    const grant = new URLSearchParams(String(calls[0]!.init.body));
    expect(grant.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const assertion = grant.get("assertion")!;
    const publicKey = await importSPKI(account.publicKey.export({ type: "spki", format: "pem" }).toString(), "RS256");
    await expect(jwtVerify(assertion, publicKey, { audience: GOOGLE_TOKEN_URL, issuer: account.clientEmail })).resolves.toBeTruthy();
    expect(decodeJwt(assertion).scope).toBe("https://www.googleapis.com/auth/wallet_object.issuer");
    expect(calls[1]).toMatchObject({ url: `${GOOGLE_WALLET_API}/eventTicketObject/3388.yuyu-live-ticket-r1`, init: { method: "PATCH", redirect: "error" } });
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe("Bearer access-1");
  });

  it("retries on network errors, 401, 429 and 5xx, and reports refusals", async () => {
    const account = makeServiceAccountJson();
    const google = { issuerId: "3388", clientEmail: account.clientEmail, privateKey: (JSON.parse(account.json) as { private_key: string }).private_key };
    const run = (status: number | "throw", tokenStatus = 200) => {
      clearGoogleTokenCache();
      return patchGoogleWalletResource({
        identity: google, resource: "eventTicketObject", id: "x", body: {},
        fetchImpl: async (url) => {
          if (url === GOOGLE_TOKEN_URL) return tokenStatus === 200 ? Response.json({ access_token: "a" }) : new Response("", { status: tokenStatus });
          if (status === "throw") throw new Error("offline");
          return new Response("", { status });
        },
      });
    };
    await expect(run("throw")).resolves.toBe("retry");
    await expect(run(401)).resolves.toBe("retry");
    await expect(run(429)).resolves.toBe("retry");
    await expect(run(500)).resolves.toBe("retry");
    await expect(run(403)).resolves.toBe("rejected");
    await expect(run(200, 400)).resolves.toBe("rejected");
    await expect(run(200, 503)).resolves.toBe("retry");
    expect(classifyGoogleStatus(204)).toBe("ok");
  });

  it("remembers a failed token request for a minute instead of asking again for every pass", async () => {
    const account = makeServiceAccountJson();
    const google = { issuerId: "3388", clientEmail: account.clientEmail, privateKey: (JSON.parse(account.json) as { private_key: string }).private_key };
    let tokenRequests = 0;
    let patches = 0;
    const fetchImpl = async (url: string) => {
      if (url === GOOGLE_TOKEN_URL) {
        tokenRequests += 1;
        return new Response("", { status: 503 });
      }
      patches += 1;
      return new Response("", { status: 200 });
    };
    for (let index = 0; index < 5; index += 1) {
      await expect(patchGoogleWalletResource({ identity: google, resource: "eventTicketObject", id: `x${index}`, body: {}, fetchImpl })).resolves.toBe("retry");
    }
    expect(tokenRequests).toBe(1);
    expect(patches).toBe(0);
    clearGoogleTokenCache();
    await patchGoogleWalletResource({ identity: google, resource: "eventTicketObject", id: "y", body: {}, fetchImpl });
    expect(tokenRequests).toBe(2);
  });
});
