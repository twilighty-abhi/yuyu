import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { importSPKI, jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { crc32, createZip } from "@/lib/wallet/zip";
import { derChildren, readDerElement, signDetached, signedAttributes } from "@/lib/wallet/cms";
import { cleanCoordinates, passColors, passVersion, rgbColor, type WalletPassContent } from "@/lib/wallet/content";
import { applePassSerial, buildApplePass, buildApplePassJson, buildManifest } from "@/lib/wallet/apple";
import { buildGoogleClass, buildGoogleObject, buildGoogleSaveJwt, googleClassId, googleObjectId, googleSaveUrl } from "@/lib/wallet/google";
import { isGoogleIssuerId, parseAppleWalletCredentials, parseGoogleWalletCredentials, readAppleKeyBundle, readGoogleKeyBundle } from "@/lib/wallet/credentials";
import { isWalletImageKey, storageKeyFromUploadUrl, walletImageKeyFromSegments, walletImagePath } from "@/lib/wallet/images";
import { makeServiceAccountJson, makeWalletTestCertificates } from "@/tests/helpers/walletTestCertificates";

const QR = "qrSecretTicketValue_0123456789abcdef";
const certs = makeWalletTestCertificates();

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
    pageUrl: "https://events.example.org/riverside-makers/community-tech-meetup",
    crew: false,
    events: [],
    ...overrides,
  };
}

/** A tiny ZIP reader for the tests: central directory, inflate, CRC check. */
function readZip(zip: Buffer): Map<string, Buffer> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let index = 0; index < count; index += 1) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressed = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const localNameLength = zip.readUInt16LE(local + 26);
    const data = zip.subarray(local + 30 + localNameLength, local + 30 + localNameLength + compressed);
    const body = method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    expect(crc32(body)).toBe(crc);
    files.set(name, body);
    offset += 46 + nameLength;
  }
  return files;
}

function opensslAvailable(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("ZIP writer", () => {
  it("round-trips stored and deflated entries with correct CRCs", () => {
    const random = crypto.randomBytes(64);
    const text = Buffer.from("hello ".repeat(200));
    const files = readZip(createZip([{ name: "random.bin", data: random }, { name: "folder/text.txt", data: text }]));
    expect(files.get("random.bin")).toEqual(random);
    expect(files.get("folder/text.txt")).toEqual(text);
  });

  it("matches the standard CRC-32", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });

  it("refuses unsafe and duplicate names", () => {
    expect(() => createZip([{ name: "../escape", data: Buffer.alloc(1) }])).toThrow();
    expect(() => createZip([{ name: "/abs", data: Buffer.alloc(1) }])).toThrow();
    expect(() => createZip([{ name: "a", data: Buffer.alloc(1) }, { name: "a", data: Buffer.alloc(1) }])).toThrow();
  });
});

describe("detached CMS signature", () => {
  const manifest = Buffer.from(JSON.stringify({ "pass.json": "0".repeat(40) }));
  const signer = {
    certificate: Buffer.from(new crypto.X509Certificate(certs.certificatePem).raw),
    chain: [Buffer.from(new crypto.X509Certificate(certs.caPem).raw)],
    privateKey: crypto.createPrivateKey(certs.keyPem),
  };

  it("signs the DER signed attributes with the certificate's key", () => {
    const when = new Date("2030-01-02T03:04:05Z");
    const signature = signDetached(manifest, signer, when);
    // ContentInfo → [0] → SignedData → signerInfos SET → SignerInfo.
    const root = readDerElement(signature, 0);
    const [, explicit] = derChildren(signature, root);
    const [signedData] = derChildren(signature, explicit!);
    const parts = derChildren(signature, signedData!);
    const certificates = parts.find((part) => part.tag === 0xa0)!;
    expect(derChildren(signature, certificates)).toHaveLength(2);
    // Detached: the encapsulated content info has only the content type.
    expect(derChildren(signature, parts[2]!)).toHaveLength(1);
    const signerInfos = parts[parts.length - 1]!;
    const [signerInfo] = derChildren(signature, signerInfos);
    const fields = derChildren(signature, signerInfo!);
    const sig = fields[fields.length - 1]!;
    const signatureBytes = signature.subarray(sig.contentStart, sig.end);
    const publicKey = new crypto.X509Certificate(certs.certificatePem).publicKey;
    expect(crypto.verify("sha256", signedAttributes(manifest, when), publicKey, signatureBytes)).toBe(true);
    expect(crypto.verify("sha256", signedAttributes(Buffer.from("tampered"), when), publicKey, signatureBytes)).toBe(false);
  });

  it.runIf(opensslAvailable())("verifies with OpenSSL against the issuing certificate", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuyu-wallet-"));
    try {
      writeFileSync(join(dir, "manifest.json"), manifest);
      writeFileSync(join(dir, "signature"), signDetached(manifest, signer));
      writeFileSync(join(dir, "ca.pem"), certs.caPem);
      execFileSync("openssl", ["cms", "-verify", "-binary", "-inform", "DER", "-in", join(dir, "signature"), "-content", join(dir, "manifest.json"), "-CAfile", join(dir, "ca.pem"), "-purpose", "any", "-out", join(dir, "out")], { stdio: "pipe" });
      writeFileSync(join(dir, "manifest.json"), Buffer.from("tampered"));
      expect(() => execFileSync("openssl", ["cms", "-verify", "-binary", "-inform", "DER", "-in", join(dir, "signature"), "-content", join(dir, "manifest.json"), "-CAfile", join(dir, "ca.pem"), "-purpose", "any", "-out", join(dir, "out")], { stdio: "pipe" })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Apple Wallet credentials", () => {
  const base = { passTypeId: certs.passTypeId, teamId: certs.teamId, certificatePem: certs.certificatePem, keyPem: certs.keyPem, wwdrPem: certs.caPem };

  it("accepts a matching set and keeps the key unencrypted for signing", () => {
    const result = parseAppleWalletCredentials(base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.keyPem).toContain("BEGIN PRIVATE KEY");
    expect(result.value.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("reads an encrypted key with its passphrase and refuses a wrong passphrase", () => {
    const ok = parseAppleWalletCredentials({ ...base, keyPem: certs.encryptedKeyPem, keyPassphrase: certs.passphrase });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.keyPem).not.toContain("ENCRYPTED");
    expect(parseAppleWalletCredentials({ ...base, keyPem: certs.encryptedKeyPem, keyPassphrase: "wrong" }).ok).toBe(false);
  });

  it("refuses a key, issuer, pass type or team that doesn't match, without echoing the material", () => {
    const cases = [
      parseAppleWalletCredentials({ ...base, keyPem: certs.otherKeyPem }),
      parseAppleWalletCredentials({ ...base, wwdrPem: certs.otherCaPem }),
      parseAppleWalletCredentials({ ...base, passTypeId: "pass.org.example.other" }),
      parseAppleWalletCredentials({ ...base, teamId: "Z9Y8X7W6V5" }),
      parseAppleWalletCredentials({ ...base, certificatePem: "not a certificate" }),
      parseAppleWalletCredentials({ ...base, passTypeId: "com.example" }),
      parseAppleWalletCredentials({ ...base, teamId: "short" }),
      parseAppleWalletCredentials({ ...base, keyPem: "" }),
    ];
    for (const result of cases) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).not.toContain("-----");
        expect(result.error).not.toContain(certs.keyPem.slice(40, 80));
      }
    }
  });

  it("refuses an expired certificate", () => {
    const expired = makeWalletTestCertificates({ notAfter: new Date(Date.now() - 3600_000) });
    const result = parseAppleWalletCredentials({ passTypeId: expired.passTypeId, teamId: expired.teamId, certificatePem: expired.certificatePem, keyPem: expired.keyPem, wwdrPem: expired.caPem });
    expect(result).toEqual({ ok: false, error: expect.stringContaining("expired") });
  });

  it("reads back only a complete stored bundle", () => {
    expect(readAppleKeyBundle(JSON.stringify({ certificatePem: "a", keyPem: "b", wwdrPem: "c" }))).toEqual({ certificatePem: "a", keyPem: "b", wwdrPem: "c" });
    expect(readAppleKeyBundle(JSON.stringify({ certificatePem: "a" }))).toBeNull();
    expect(readAppleKeyBundle("not json")).toBeNull();
  });
});

describe("Google Wallet credentials", () => {
  it("accepts a service account key file and keeps only the address and key", () => {
    const account = makeServiceAccountJson();
    const result = parseGoogleWalletCredentials({ issuerId: "3388000000012345678", serviceAccountJson: account.json });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.clientEmail).toBe(account.clientEmail);
      expect(Object.keys(result.value).sort()).toEqual(["clientEmail", "issuerId", "privateKey"]);
    }
  });

  it("refuses a bad issuer ID, invalid JSON, other key files and broken keys", () => {
    const account = makeServiceAccountJson();
    expect(parseGoogleWalletCredentials({ issuerId: "abc", serviceAccountJson: account.json }).ok).toBe(false);
    expect(parseGoogleWalletCredentials({ issuerId: "3388000000012345678", serviceAccountJson: "{not json" }).ok).toBe(false);
    expect(parseGoogleWalletCredentials({ issuerId: "3388000000012345678", serviceAccountJson: JSON.stringify({ type: "authorized_user" }) }).ok).toBe(false);
    const broken = JSON.stringify({ type: "service_account", client_email: "a@example.org", private_key: "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----" });
    const result = parseGoogleWalletCredentials({ issuerId: "3388000000012345678", serviceAccountJson: broken });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain("nope");
    expect(isGoogleIssuerId(" 3388000000012345678 ")).toBe(true);
    expect(isGoogleIssuerId("12")).toBe(false);
    expect(readGoogleKeyBundle(JSON.stringify({ clientEmail: "a", privateKey: "b" }))).toEqual({ clientEmail: "a", privateKey: "b" });
    expect(readGoogleKeyBundle("[]")).toBeNull();
  });
});

describe("pass content helpers", () => {
  it("keeps valid, distinct coordinates, at most ten", () => {
    expect(cleanCoordinates([
      { latitude: 10, longitude: 20 },
      { latitude: 10, longitude: 20 },
      { latitude: null, longitude: 20 },
      { latitude: 91, longitude: 0 },
      { latitude: 0, longitude: 181 },
      { latitude: Number.NaN, longitude: 0 },
    ])).toEqual([{ latitude: 10, longitude: 20 }]);
    expect(cleanCoordinates(Array.from({ length: 15 }, (_, index) => ({ latitude: index, longitude: index })))).toHaveLength(10);
  });

  it("derives readable colours from the event accent", () => {
    expect(rgbColor("#0F766E")).toBe("rgb(15, 118, 110)");
    expect(passColors("#FFFF00").foreground).not.toBe("#FFFFFF");
    expect(passColors("not a colour").background).toMatch(/^#[0-9A-F]{6}$/);
  });

  it("versions what a pass shows, never the QR value", () => {
    expect(passVersion(content())).toBe(passVersion(content({ qrValue: "another" })));
    expect(passVersion(content())).not.toBe(passVersion(content({ title: "Renamed" })));
  });
});

describe("Apple pass", () => {
  const identity = { passTypeId: certs.passTypeId, teamId: certs.teamId };

  it("is a static event ticket with the ticket's QR value", () => {
    const json = buildApplePassJson(content(), identity, new Date("2030-01-01T00:00:00Z"));
    expect(json).toMatchObject({
      formatVersion: 1,
      passTypeIdentifier: certs.passTypeId,
      teamIdentifier: certs.teamId,
      serialNumber: "ticket-rsvp_123",
      organizationName: "Riverside Makers",
      sharingProhibited: true,
      backgroundColor: "rgb(15, 118, 110)",
      barcodes: [{ format: "PKBarcodeFormatQR", message: QR, messageEncoding: "iso-8859-1" }],
      locations: [{ latitude: 51.5072, longitude: -0.1276, relevantText: "Community Tech Meetup" }],
      relevantDate: "2030-03-14T10:00:00.000Z",
    });
    // v1 never calls back: no web service, no per-pass token.
    expect(json).not.toHaveProperty("webServiceURL");
    expect(json).not.toHaveProperty("authenticationToken");
    const fields = JSON.stringify(json.eventTicket);
    expect(fields).toContain("Ada Lovelace");
    expect(fields).toContain("Thu 14 Mar");
    expect(fields).toContain("10:00 AM GMT");
    expect(fields).toContain("Riverside Library, Hall B");
    // The QR value appears only in the barcode, never in fields or the serial.
    expect(fields).not.toContain(QR);
    expect(json.serialNumber).not.toContain(QR);
  });

  it("names crew tickets, online events and group passes", () => {
    expect(JSON.stringify(buildApplePassJson(content({ crew: true }), identity).eventTicket)).toContain("CREW");
    const online = buildApplePassJson(content({ isOnline: true, coordinates: [] }), identity);
    expect(JSON.stringify(online.eventTicket)).toContain("Online");
    expect(online).not.toHaveProperty("locations");
    const group = buildApplePassJson(content({ kind: "groupPass", sourceId: "pass_9", events: [{ title: "Main entry", when: "Thu 14 Mar, 10:00 AM" }] }), identity);
    expect(group.serialNumber).toBe("pass-pass_9");
    expect(applePassSerial({ kind: "groupPass", sourceId: "pass_9" })).toBe("pass-pass_9");
    expect(JSON.stringify(group.eventTicket.backFields)).toContain("Main entry: Thu 14 Mar, 10:00 AM");
  });

  it("packages pass.json, images, a SHA-1 manifest and a verifiable signature", () => {
    const icon = Buffer.from("fake-png-icon");
    const pkpass = buildApplePass({
      content: content(),
      identity,
      images: { "icon.png": icon, "icon@2x.png": icon },
      signer: {
        certificate: Buffer.from(new crypto.X509Certificate(certs.certificatePem).raw),
        chain: [Buffer.from(new crypto.X509Certificate(certs.caPem).raw)],
        privateKey: crypto.createPrivateKey(certs.keyPem),
      },
    });
    const files = readZip(pkpass);
    expect([...files.keys()].sort()).toEqual(["icon.png", "icon@2x.png", "manifest.json", "pass.json", "signature"]);
    const manifest = JSON.parse(files.get("manifest.json")!.toString("utf8")) as Record<string, string>;
    expect(manifest["pass.json"]).toBe(crypto.createHash("sha1").update(files.get("pass.json")!).digest("hex"));
    expect(manifest["icon.png"]).toBe(crypto.createHash("sha1").update(icon).digest("hex"));
    expect(Object.keys(manifest)).not.toContain("signature");
    expect(files.get("manifest.json")).toEqual(buildManifest({ "pass.json": files.get("pass.json")!, "icon.png": icon, "icon@2x.png": icon }));
  });

  it("needs an icon", () => {
    expect(() => buildApplePass({ content: content(), identity, images: {}, signer: { certificate: Buffer.alloc(0), chain: [], privateKey: crypto.createPrivateKey(certs.keyPem) } })).toThrow(/icon/);
  });
});

describe("Google pass", () => {
  const issuerId = "3388000000012345678";
  const images = { logoUrl: "https://events.example.org/api/wallet/images/logo/x.png", heroUrl: null };

  it("builds a class per event and an object per ticket, ids without the QR value", () => {
    const cls = buildGoogleClass(content(), issuerId, images);
    const object = buildGoogleObject(content(), issuerId, images);
    expect(cls).toMatchObject({ issuerName: "Riverside Makers", reviewStatus: "UNDER_REVIEW", hexBackgroundColor: "#0F766E", eventName: { defaultValue: { value: "Community Tech Meetup" } } });
    expect(cls.logo?.sourceUri.uri).toBe(images.logoUrl);
    expect(object).toMatchObject({ classId: cls.id, state: "ACTIVE", ticketHolderName: "Ada Lovelace", barcode: { type: "QR_CODE", value: QR } });
    expect(object.id.startsWith(`${issuerId}.yuyu-ticket-rsvp_123-`)).toBe(true);
    for (const id of [cls.id, object.id]) {
      expect(id).not.toContain(QR);
      expect(id).toMatch(/^[0-9]+\.[A-Za-z0-9._-]+$/);
    }
  });

  it("sends the start and end as the venue's local time with its offset", () => {
    // 10:00 to 16:00 in Kolkata (UTC+05:30) is 04:30 to 10:30 UTC.
    const kolkata = content({ startsAt: new Date("2030-03-14T04:30:00Z"), endsAt: new Date("2030-03-14T10:30:00Z"), timeZone: "Asia/Kolkata" });
    expect(buildGoogleClass(kolkata, issuerId, images).dateTime).toEqual({ start: "2030-03-14T10:00:00+05:30", end: "2030-03-14T16:00:00+05:30" });
    // London in summer is UTC+01:00; the instant is unchanged.
    const london = buildGoogleClass(content({ startsAt: new Date("2030-07-01T09:00:00Z"), endsAt: new Date("2030-07-01T11:00:00Z") }), issuerId, images);
    expect(london.dateTime.start).toBe("2030-07-01T10:00:00+01:00");
    expect(new Date(london.dateTime.start).toISOString()).toBe("2030-07-01T09:00:00.000Z");
  });

  it("saves a changed event as a new pass, and shares a class between guests", () => {
    expect(googleObjectId(issuerId, content())).not.toBe(googleObjectId(issuerId, content({ location: "Another hall" })));
    expect(googleClassId(issuerId, content())).toBe(googleClassId(issuerId, content({ holderName: "Grace Hopper", sourceId: "rsvp_456", qrValue: "other" })));
    expect(googleClassId(issuerId, content())).not.toBe(googleClassId(issuerId, content({ title: "Renamed" })));
  });

  it("signs a save JWT for Google with the service account key", async () => {
    const account = makeServiceAccountJson();
    const parsed = parseGoogleWalletCredentials({ issuerId, serviceAccountJson: account.json });
    if (!parsed.ok) throw new Error(parsed.error);
    const jwt = await buildGoogleSaveJwt({ content: content(), identity: parsed.value, images, origin: "https://events.example.org" });
    const key = await importSPKI(account.publicKey.export({ type: "spki", format: "pem" }).toString(), "RS256");
    const { payload, protectedHeader } = await jwtVerify(jwt, key, { audience: "google", issuer: account.clientEmail });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload.typ).toBe("savetowallet");
    expect(payload.origins).toEqual(["https://events.example.org"]);
    const inner = payload.payload as { eventTicketClasses: Array<{ id: string }>; eventTicketObjects: Array<{ classId: string }> };
    expect(inner.eventTicketObjects[0]!.classId).toBe(inner.eventTicketClasses[0]!.id);
    expect(googleSaveUrl(jwt)).toBe(`https://pay.google.com/gp/v/save/${jwt}`);
  });
});

describe("wallet images", () => {
  const cover = "organisations/org_1/event-covers/0b9f7f3e-2c1a-4d5e-8f60-1a2b3c4d5e6f.webp";

  it("allows only event covers and organisation logos", () => {
    expect(isWalletImageKey(cover)).toBe(true);
    expect(isWalletImageKey("organisations/org_1/organisation-logos/0b9f7f3e-2c1a-4d5e-8f60-1a2b3c4d5e6f.webp")).toBe(true);
    expect(isWalletImageKey("organisations/org_1/certificate-backgrounds/0b9f7f3e-2c1a-4d5e-8f60-1a2b3c4d5e6f.webp")).toBe(false);
    expect(isWalletImageKey("users/u1/profile-images/0b9f7f3e-2c1a-4d5e-8f60-1a2b3c4d5e6f.webp")).toBe(false);
    expect(isWalletImageKey("exports/account.webp")).toBe(false);
  });

  it("maps upload URLs and PNG paths back to storage keys", () => {
    expect(storageKeyFromUploadUrl(`/api/uploads/${cover}`)).toBe(cover);
    expect(storageKeyFromUploadUrl(`https://old.example.org/api/uploads/${cover}`)).toBe(cover);
    expect(storageKeyFromUploadUrl("https://elsewhere.example.org/image.webp")).toBeNull();
    expect(storageKeyFromUploadUrl(null)).toBeNull();
    const path = walletImagePath(cover, "hero");
    expect(path).toBe("/api/wallet/images/hero/organisations/org_1/event-covers/0b9f7f3e-2c1a-4d5e-8f60-1a2b3c4d5e6f.png");
    expect(walletImageKeyFromSegments(path.replace("/api/wallet/images/hero/", "").split("/"))).toBe(cover);
    expect(walletImageKeyFromSegments(["organisations", "org_1", "event-covers", "..", "x.png"])).toBeNull();
    expect(walletImageKeyFromSegments(cover.split("/"))).toBeNull();
  });
});

describe("wallet migration", () => {
  it("is additive, checks coordinates as a pair, and is required by the production schema check", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(join(process.cwd(), "prisma/migrations/20270201140000_wallet_passes/migration.sql"), "utf8");
    // The one NOT NULL column carries a constant default (no table rewrite).
    expect(sql).toContain('ADD COLUMN     "walletPassesEnabled" BOOLEAN NOT NULL DEFAULT false;');
    const rest = sql.replace('"walletPassesEnabled" BOOLEAN NOT NULL DEFAULT false', "");
    expect(rest).not.toMatch(/\bDROP\b|ALTER TYPE|SET NOT NULL|NOT NULL DEFAULT|ADD COLUMN[^;]*\bDEFAULT\b/);
    // A CHECK that evaluates to NULL passes, so each side must test for NULL explicitly.
    expect(sql).toContain('"latitude" IS NOT NULL AND "longitude" IS NOT NULL');
    expect(sql).toContain('VALIDATE CONSTRAINT "Event_venue_coordinates"');
    const verify = readFileSync(join(process.cwd(), "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["'Event_venue_coordinates'", '"walletPassesEnabled"', '"appleWalletKeysEncrypted"', '"googleWalletKeyEncrypted"', '"latitude"', '"longitude"']) expect(verify).toContain(name);
  });
});

describe("venue coordinates pasted as one pair", () => {
  it("splits a map app's 'latitude, longitude' into the two fields", async () => {
    const { coordinateFormValues, splitCoordinatePair } = await import("@/lib/venueCoordinates");
    expect(splitCoordinatePair("51.5072, -0.1276")).toEqual({ latitude: "51.5072", longitude: "-0.1276" });
    expect(splitCoordinatePair(" (-33.8568,151.2153) ")).toEqual({ latitude: "-33.8568", longitude: "151.2153" });
    expect(splitCoordinatePair("12.97 77.59")).toEqual({ latitude: "12.97", longitude: "77.59" });
    for (const text of ["51.5072", "", "51.5° N, 0.1° W", "1, 2, 3", "abc, def"]) expect(splitCoordinatePair(text)).toBeNull();
    expect(coordinateFormValues("51.5072, -0.1276", "")).toEqual({ latitude: "51.5072", longitude: "-0.1276" });
    // A longitude already typed is never overwritten, so the server reports the bad latitude.
    expect(coordinateFormValues("51.5072, -0.1276", "2")).toEqual({ latitude: "51.5072, -0.1276", longitude: "2" });
    expect(coordinateFormValues("", "")).toEqual({ latitude: "", longitude: "" });
  });
});
