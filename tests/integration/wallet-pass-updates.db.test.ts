import crypto, { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { decodeJwt } from "jose";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus, type Event } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Wallet pass live updates (docs/WALLET_PASSES.md, "Live updates") against a
 * real database: the super admin's switch; recording live passes and their
 * token digests; the PassKit web service (registration, the serials list,
 * the latest pass, 304s, wrong tokens, other passes' tokens, other
 * organisations, wrong pass types); the change triggers on registrations,
 * events, groups and deletions; the update worker with fake Apple and
 * Google senders (pushes, patches, gone devices, retries, cancelled and
 * checked-in passes, an organisation that turned passes off); the personal
 * data handler and retention.
 */

const env = vi.hoisted(() => ({ superAdmin: { id: "", email: "" }, superAdminAllowed: true, rateOk: true }));
vi.mock("@/lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/permissions")>()),
  requireSuperAdminMfa: async () => {
    if (!env.superAdminAllowed) throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
    return { user: env.superAdmin };
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => env.rateOk,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), updateTag: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { saveAppleWalletSettings, saveGoogleWalletSettings } from "@/lib/core/walletSettings";
import { setWalletLiveUpdatesAction } from "@/app/actions/wallet-settings";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { deleteWalletPasses } from "@/lib/personalData/anonymise";
import { purgeExpiredOperationalData } from "@/lib/retention";
import { runWalletUpdates, type ApplePusher, type GooglePatcher } from "@/lib/wallet/updates";
import { decryptWalletPushToken } from "@/lib/wallet/pushTokens";
import type { ApnsOutcome } from "@/lib/wallet/apns";
import { GET as ticketWallet } from "@/app/api/ticket/[token]/wallet/[provider]/route";
import { GET as passWallet } from "@/app/api/pass/[viewToken]/wallet/[provider]/route";
import { POST as registerRoute, DELETE as unregisterRoute } from "@/app/api/wallet/apple/v1/devices/[deviceId]/registrations/[passTypeId]/[serial]/route";
import { GET as serialsRoute } from "@/app/api/wallet/apple/v1/devices/[deviceId]/registrations/[passTypeId]/route";
import { GET as latestRoute } from "@/app/api/wallet/apple/v1/passes/[passTypeId]/[serial]/route";
import { POST as logRoute } from "@/app/api/wallet/apple/v1/log/route";
import { makeServiceAccountJson, makeWalletTestCertificates } from "@/tests/helpers/walletTestCertificates";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `walletlive-${suffix}`;
const otherOrgSlug = `walletlive-other-${suffix}`;
const certs = makeWalletTestCertificates();
const account = makeServiceAccountJson();
const ISSUER = "3388000000012345678";
const BASE = "https://events.example.test";
const savedEnv = { key: process.env.MFA_ENCRYPTION_KEY, base: process.env.NEXT_PUBLIC_BASE_URL };
const startedAt = new Date();
const PUSH_TOKEN = "a1".repeat(32);
const DEVICE = "device0123456789abcdef";
let organisationId = "";
let otherOrganisationId = "";
let sequence = 0;

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const request = (url = `${BASE}/api/x`, init: RequestInit = {}) => new Request(url, { ...init, headers: { "x-forwarded-for": "203.0.113.9", ...(init.headers ?? {}) } });
const ticket = (token: string, provider: string) => ticketWallet(request(), { params: Promise.resolve({ token, provider }) } as never);
const groupPass = (viewToken: string, provider: string) => passWallet(request(), { params: Promise.resolve({ viewToken, provider }) } as never);
const auth = (token: string) => ({ authorization: `ApplePass ${token}` });
const register = (serial: string, token: string, body: unknown = { pushToken: PUSH_TOKEN }, device = DEVICE, passTypeId = certs.passTypeId) =>
  registerRoute(request(`${BASE}/api/wallet/apple/v1/devices/${device}/registrations/${passTypeId}/${serial}`, { method: "POST", headers: { ...auth(token), "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ deviceId: device, passTypeId, serial }) } as never);
const unregister = (serial: string, token: string, device = DEVICE) =>
  unregisterRoute(request(`${BASE}/api/wallet/apple/v1/devices/${device}/registrations/${certs.passTypeId}/${serial}`, { method: "DELETE", headers: auth(token) }), { params: Promise.resolve({ deviceId: device, passTypeId: certs.passTypeId, serial }) } as never);
const serials = (since?: string, device = DEVICE, passTypeId = certs.passTypeId) =>
  serialsRoute(request(`${BASE}/api/wallet/apple/v1/devices/${device}/registrations/${passTypeId}${since ? `?passesUpdatedSince=${since}` : ""}`), { params: Promise.resolve({ deviceId: device, passTypeId }) } as never);
const latest = (serial: string, token: string | null, headers: Record<string, string> = {}, passTypeId = certs.passTypeId) =>
  latestRoute(request(`${BASE}/api/wallet/apple/v1/passes/${passTypeId}/${serial}`, { headers: { ...(token ? auth(token) : {}), ...headers } }), { params: Promise.resolve({ passTypeId, serial }) } as never);

function unzip(zip: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < zip.readUInt16LE(end + 10); index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const size = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString();
    const start = local + 30 + zip.readUInt16LE(local + 26);
    const data = zip.subarray(start, start + size);
    files.set(name, method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data));
    offset += 46 + nameLength;
  }
  return files;
}

async function passJson(response: Response) {
  return JSON.parse(unzip(Buffer.from(await response.arrayBuffer())).get("pass.json")!.toString()) as Record<string, unknown> & {
    webServiceURL?: string;
    authenticationToken?: string;
    serialNumber: string;
    voided?: boolean;
    barcodes?: Array<{ message: string }>;
    eventTicket: { headerFields?: Array<{ value: string }>; secondaryFields: Array<{ key: string; value: string }> };
  };
}

async function makeEvent(overrides: Record<string, unknown> = {}, org = organisationId): Promise<Event> {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId: org,
      title: `Live meetup ${sequence}`,
      slug: `live-meetup-${suffix}-${sequence}`,
      startDateTime: new Date("2035-05-01T09:00:00.000Z"),
      endDateTime: new Date("2035-05-01T17:00:00.000Z"),
      timezone: "Europe/London",
      location: "Riverside Library",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true, accentColor: "#0F766E" } },
      ...overrides,
    } as Parameters<typeof prisma.event.create>[0]["data"],
  });
}

async function makeTicket(event: Event, extra: Record<string, unknown> = {}) {
  sequence += 1;
  return prisma.rSVP.create({
    data: { eventId: event.id, guestEmail: `live-${sequence}-${suffix}@example.test`, guestName: `Live guest ${sequence}`, attendeeKey: `live-${sequence}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED, ...extra },
  });
}

/** A live Apple download: the pass JSON and its authentication token. */
async function appleDownload(token: string) {
  const response = await ticket(token, "apple");
  expect(response.status).toBe(200);
  const json = await passJson(response);
  return { json, token: json.authenticationToken! };
}

const walletRow = (serialNumber: string) => prisma.walletPass.findUnique({ where: { serialNumber } });

/** The statement in 20270212070000_ticket_scan_code that marks live ticket passes due, read from the migration itself. */
const MARK_LIVE_TICKET_PASSES_DUE = (() => {
  const sql = readFileSync(join(import.meta.dirname, "../../prisma/migrations/20270212070000_ticket_scan_code/migration.sql"), "utf8");
  const statement = sql.slice(sql.indexOf('UPDATE "WalletPass"'));
  if (!statement.startsWith('UPDATE "WalletPass"')) throw new Error("The migration no longer marks live ticket passes due.");
  return statement;
})();

type Pushed = { tokens: string[] };
function fakeSenders(outcome: ApnsOutcome = "sent", google: "ok" | "missing" | "retry" | "rejected" = "ok") {
  const pushes: Pushed[] = [];
  const patches: Array<{ resource: string; id: string; body: Record<string, unknown> }> = [];
  const applePusher: ApplePusher = async ({ pushTokens }) => {
    pushes.push({ tokens: [...pushTokens] });
    return { outcomes: new Map(pushTokens.map((token) => [token, outcome])), reasons: new Set() };
  };
  const googlePatcher: GooglePatcher = async ({ resource, id, body }) => {
    patches.push({ resource, id, body });
    return google;
  };
  return { pushes, patches, applePusher, googlePatcher };
}

/** Run the worker until nothing is due (rows of other tests may be due too). */
async function runWorker(senders: ReturnType<typeof fakeSenders>) {
  return runWalletUpdates({ applePusher: senders.applePusher, googlePatcher: senders.googlePatcher, batchSize: 200 });
}

describe.sequential("wallet pass live updates", () => {
  beforeAll(async () => {
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.NEXT_PUBLIC_BASE_URL = BASE;
    const admin = await prisma.user.create({ data: { email: `walletlive-admin-${suffix}@example.test`, name: "Wallet admin" } });
    env.superAdmin = { id: admin.id, email: admin.email! };
    const [org, other] = await Promise.all([
      prisma.organisation.create({ data: { name: "Riverside Makers", slug: orgSlug, walletPassesEnabled: true } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: otherOrgSlug, walletPassesEnabled: true } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = other.id;
    await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
    const apple = await saveAppleWalletSettings({ passTypeId: certs.passTypeId, teamId: certs.teamId, certificatePem: certs.certificatePem, keyPem: certs.keyPem, wwdrPem: certs.caPem });
    const google = await saveGoogleWalletSettings({ issuerId: ISSUER, serviceAccountJson: account.json });
    expect(apple.ok && google.ok).toBe(true);
  });

  beforeEach(() => {
    env.superAdminAllowed = true;
    env.rateOk = true;
  });

  afterAll(async () => {
    await prisma.walletPass.deleteMany({ where: { organisationId: { in: [organisationId, otherOrganisationId] } } });
    await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
    await prisma.organisation.deleteMany({ where: { id: { in: [organisationId, otherOrganisationId] } } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: env.superAdmin.id } });
    await prisma.user.deleteMany({ where: { id: env.superAdmin.id } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    process.env.MFA_ENCRYPTION_KEY = savedEnv.key;
    process.env.NEXT_PUBLIC_BASE_URL = savedEnv.base;
    await prisma.$disconnect();
  });

  describe("the switch", () => {
    it("is off by default: passes stay static and nothing is recorded or served", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const { json } = await appleDownload(rsvp.checkInToken);
      expect(json.webServiceURL).toBeUndefined();
      expect(json.authenticationToken).toBeUndefined();
      const google = await ticket(rsvp.checkInToken, "google");
      const object = (decodeJwt(google.headers.get("location")!.split("/save/")[1]!).payload as { eventTicketObjects: Array<{ id: string }> }).eventTicketObjects[0]!;
      expect(object.id).not.toContain("yuyu-live-");
      expect(await walletRow(`ticket-${rsvp.id}`)).toBeNull();
      expect((await serials()).status).toBe(204);
      expect((await logRoute(request(`${BASE}/api/wallet/apple/v1/log`, { method: "POST", body: "{}" }))).status).toBe(200);
      await expect(runWalletUpdates()).resolves.toEqual({ checked: 0, changed: 0, pushed: 0, patched: 0, failed: 0 });
    });

    it("lets only a super admin turn it on, and audits the change", async () => {
      env.superAdminAllowed = false;
      await expect(setWalletLiveUpdatesAction({ enabled: true })).rejects.toThrow(/404/);
      env.superAdminAllowed = true;
      await expect(setWalletLiveUpdatesAction({ enabled: "yes" })).resolves.toMatchObject({ ok: false });
      await expect(setWalletLiveUpdatesAction({ enabled: true })).resolves.toEqual({ ok: true });
      expect((await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID } })).walletLiveUpdatesEnabled).toBe(true);
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "WALLET_LIVE_UPDATES_UPDATED", actorUserId: env.superAdmin.id } });
      expect(audit.metadata).toEqual({ enabled: true });
    });
  });

  describe("recording live passes", () => {
    it("gives an Apple download the web service and a fresh token stored only as a digest", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const first = await appleDownload(rsvp.checkInToken);
      expect(first.json.webServiceURL).toBe(`${BASE}/api/wallet/apple`);
      expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const second = await appleDownload(rsvp.checkInToken);
      expect(second.token).not.toBe(first.token);
      const row = await prisma.walletPass.findUniqueOrThrow({ where: { serialNumber: `ticket-${rsvp.id}` }, include: { tokens: true } });
      expect(row).toMatchObject({ organisationId, rsvpId: rsvp.id, passId: null, classKey: `e-${rsvp.eventId}`, googleIssued: false, refreshAt: null });
      expect(row.tokens.map((token) => token.tokenHash).sort()).toEqual([sha256(first.token), sha256(second.token)].sort());
      expect(row.changedAt.getMilliseconds()).toBe(0);
      const stored = JSON.stringify(row);
      for (const secret of [first.token, second.token, rsvp.checkInToken]) expect(stored).not.toContain(secret);
    });

    it("keeps only the newest ten tokens of a pass", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const tokens: string[] = [];
      for (let index = 0; index < 11; index += 1) tokens.push((await appleDownload(rsvp.checkInToken)).token);
      const kept = await prisma.walletPassToken.findMany({ where: { walletPass: { serialNumber: `ticket-${rsvp.id}` } } });
      expect(kept).toHaveLength(10);
      expect(kept.map((row) => row.tokenHash)).not.toContain(sha256(tokens[0]!));
      expect((await latest(`ticket-${rsvp.id}`, tokens[0]!)).status).toBe(401);
      expect((await latest(`ticket-${rsvp.id}`, tokens[10]!)).status).toBe(200);
    });

    it("gives a Google save link stable ids and marks the pass for patching", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const response = await ticket(rsvp.checkInToken, "google");
      const claims = decodeJwt(response.headers.get("location")!.split("/save/")[1]!);
      const payload = claims.payload as { eventTicketObjects: Array<{ id: string; classId: string; barcode: { value: string } }> };
      const object = payload.eventTicketObjects[0]!;
      expect(object.id).toBe(`${ISSUER}.yuyu-live-ticket-${rsvp.id}`);
      expect(object.classId).toBe(`${ISSUER}.yuyu-live-e-${rsvp.eventId}`);
      expect(object.barcode.value).toBe(rsvp.scanCode);
      expect(await walletRow(`ticket-${rsvp.id}`)).toMatchObject({ googleIssued: true });
      expect(await prisma.walletPassToken.count({ where: { walletPass: { serialNumber: `ticket-${rsvp.id}` } } })).toBe(0);
    });

    it("keeps Apple passes static without a public https address", async () => {
      const rsvp = await makeTicket(await makeEvent());
      process.env.NEXT_PUBLIC_BASE_URL = "http://localhost:3000";
      try {
        const { json } = await appleDownload(rsvp.checkInToken);
        expect(json.webServiceURL).toBeUndefined();
        expect(await walletRow(`ticket-${rsvp.id}`)).toBeNull();
      } finally {
        process.env.NEXT_PUBLIC_BASE_URL = BASE;
      }
    });
  });

  describe("PassKit web service", () => {
    it("registers a device once, and refuses wrong, foreign and malformed requests alike", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      const other = await makeTicket(await makeEvent({}, otherOrganisationId));
      const { token: otherToken } = await appleDownload(other.checkInToken);

      expect((await register(serial, token)).status).toBe(201);
      expect((await register(serial, token)).status).toBe(200);
      const registration = await prisma.walletDeviceRegistration.findFirstOrThrow({ where: { walletPass: { serialNumber: serial } } });
      expect(registration.pushTokenEncrypted).not.toContain(PUSH_TOKEN);
      expect(decryptWalletPushToken(registration.pushTokenEncrypted)).toBe(PUSH_TOKEN);

      // Another organisation's pass token, another pass's token, an altered
      // token, no token, the ticket token, a wrong pass type and a bad device
      // id are all one 401.
      for (const attempt of [
        () => register(serial, otherToken),
        () => register(`ticket-${other.id}`, token),
        () => register(serial, `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`),
        () => register(serial, rsvp.checkInToken),
        () => register(serial, token, undefined, DEVICE, "pass.org.example.other"),
        () => register(serial, token, undefined, "bad device!"),
      ]) {
        expect((await attempt()).status).toBe(401);
      }
      expect((await registerRoute(request(`${BASE}/x`, { method: "POST", body: JSON.stringify({ pushToken: PUSH_TOKEN }) }), { params: Promise.resolve({ deviceId: DEVICE, passTypeId: certs.passTypeId, serial }) } as never)).status).toBe(401);
      expect((await register(serial, token, { pushToken: "not hex" })).status).toBe(400);
      expect((await register(serial, token, "x".repeat(5000))).status).toBe(400);
      expect(await prisma.walletDeviceRegistration.count({ where: { walletPass: { serialNumber: serial } } })).toBe(1);

      expect((await unregister(serial, otherToken)).status).toBe(401);
      expect((await unregister(serial, token)).status).toBe(200);
      expect(await prisma.walletDeviceRegistration.count({ where: { walletPass: { serialNumber: serial } } })).toBe(0);
    });

    it("lists a device's changed serials by tag, and nothing for unknown devices or pass types", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      const device = `serials${sequence}device`;
      expect((await register(serial, token, { pushToken: PUSH_TOKEN }, device)).status).toBe(201);
      const listed = await serials(undefined, device);
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as { serialNumbers: string[]; lastUpdated: string };
      expect(body.serialNumbers).toEqual([serial]);
      expect(body.lastUpdated).toMatch(/^\d+$/);
      expect((await serials(String(Number(body.lastUpdated) + 3600), device)).status).toBe(204);
      expect((await serials(undefined, "unknowndevice")).status).toBe(204);
      expect((await serials(undefined, device, "pass.org.example.other")).status).toBe(204);
    });

    it("serves the latest pass with the device's own token, and 304 when unchanged", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      const response = await latest(serial, token);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/vnd.apple.pkpass");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const lastModified = response.headers.get("last-modified")!;
      const json = await passJson(response);
      expect(json).toMatchObject({ serialNumber: serial, authenticationToken: token, webServiceURL: `${BASE}/api/wallet/apple`, barcodes: [{ message: rsvp.scanCode }] });
      const unchanged = await latest(serial, token, { "if-modified-since": lastModified });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe("");
      expect((await latest(serial, null)).status).toBe(401);
      expect((await latest(serial, token, {}, "pass.org.example.other")).status).toBe(401);
    });

    it("moves the version on when a pass changed before the worker ran", async () => {
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      const first = await latest(serial, token);
      const lastModified = first.headers.get("last-modified")!;
      await prisma.event.update({ where: { id: event.id }, data: { location: "Harbour Hall" } });
      const changed = await latest(serial, token, { "if-modified-since": lastModified });
      expect(changed.status).toBe(200);
      expect(Date.parse(changed.headers.get("last-modified")!)).toBeGreaterThan(Date.parse(lastModified));
      expect(JSON.stringify(await passJson(changed))).toContain("Harbour Hall");
    });

    it("refuses a rate-limited client before reading anything", async () => {
      env.rateOk = false;
      expect((await serials()).status).toBe(429);
      expect((await latest("ticket-x", null)).status).toBe(429);
    });
  });

  describe("change triggers", () => {
    it("mark a pass due when the event's time, place or status changes, and not for other edits", async () => {
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      await appleDownload(rsvp.checkInToken);
      const serial = `ticket-${rsvp.id}`;
      await prisma.event.update({ where: { id: event.id }, data: { description: "New description" } });
      expect((await walletRow(serial))!.refreshAt).toBeNull();
      await prisma.event.update({ where: { id: event.id }, data: { startDateTime: new Date("2035-05-01T10:00:00.000Z") } });
      expect((await walletRow(serial))!.refreshAt).not.toBeNull();
    });

    it("mark a ticket due on check-in, a status change, and when the registration is deleted", async () => {
      const event = await makeEvent();
      const checkedIn = await makeTicket(event);
      const cancelled = await makeTicket(event);
      for (const rsvp of [checkedIn, cancelled]) await appleDownload(rsvp.checkInToken);
      await prisma.$executeRaw`UPDATE "RSVP" SET "checkedInAt" = now() WHERE "id" = ${checkedIn.id}`;
      expect((await walletRow(`ticket-${checkedIn.id}`))!.refreshAt).not.toBeNull();
      await prisma.rSVP.delete({ where: { id: cancelled.id } });
      const gone = await walletRow(`ticket-${cancelled.id}`);
      expect(gone).toMatchObject({ rsvpId: null, passId: null });
      expect(gone!.refreshAt).not.toBeNull();
    });
  });

  describe("the update worker", () => {
    it("pushes every registered device and patches Google once a pass really changed", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      await ticket(rsvp.checkInToken, "google");
      expect((await register(serial, token, { pushToken: PUSH_TOKEN }, `worker${sequence}a`)).status).toBe(201);
      const before = (await walletRow(serial))!;

      // A marked pass that didn't change is checked and nothing is sent.
      await prisma.walletPass.update({ where: { id: before.id }, data: { refreshAt: new Date() } });
      const idle = fakeSenders();
      const quiet = await runWorker(idle);
      expect(quiet.checked).toBeGreaterThanOrEqual(1);
      expect(idle.pushes.flatMap((push) => push.tokens)).not.toContain(PUSH_TOKEN);

      await prisma.event.update({ where: { id: event.id }, data: { startDateTime: new Date("2035-05-02T09:00:00.000Z"), endDateTime: new Date("2035-05-02T17:00:00.000Z") } });
      const senders = fakeSenders();
      const result = await runWorker(senders);
      expect(result.changed).toBeGreaterThanOrEqual(1);
      expect(senders.pushes.flatMap((push) => push.tokens)).toContain(PUSH_TOKEN);
      const classPatch = senders.patches.find((patch) => patch.resource === "eventTicketClass" && patch.id === `${ISSUER}.yuyu-live-e-${event.id}`);
      expect(classPatch?.body).toMatchObject({ dateTime: { start: expect.stringContaining("2035-05-02") } });
      const objectPatch = senders.patches.find((patch) => patch.id === `${ISSUER}.yuyu-live-ticket-${rsvp.id}`);
      expect(objectPatch?.body).toMatchObject({ state: "ACTIVE" });
      const after = (await walletRow(serial))!;
      expect(after.changedAt.getTime()).toBeGreaterThan(before.changedAt.getTime());
      expect(after).toMatchObject({ refreshAt: null, refreshAttempts: 0, deliveredVersion: after.contentVersion });
      expect(after.startsAt.toISOString()).toBe("2035-05-02T09:00:00.000Z");

      const again = fakeSenders();
      await runWorker(again);
      expect(again.pushes.flatMap((push) => push.tokens)).not.toContain(PUSH_TOKEN);
    });

    it("refreshes a pass handed out while its QR held the ticket token, once, with the check-in code", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      await ticket(rsvp.checkInToken, "google");
      expect((await register(serial, token, { pushToken: PUSH_TOKEN }, `worker${sequence}q`)).status).toBe(201);
      await runWorker(fakeSenders());
      // As the previous release left it: a version computed without the QR generation marker, already delivered.
      const legacyVersion = "0".repeat(32);
      const issuedAt = new Date(Date.now() - 60 * 60_000);
      await prisma.walletPass.update({ where: { serialNumber: serial }, data: { contentVersion: legacyVersion, deliveredVersion: legacyVersion, changedAt: issuedAt, refreshAt: null } });
      // Nothing about the ticket changes, so nothing marks the pass: the migration does.
      const idle = fakeSenders();
      await runWorker(idle);
      expect(idle.pushes.flatMap((push) => push.tokens)).not.toContain(PUSH_TOKEN);
      await prisma.$executeRawUnsafe(MARK_LIVE_TICKET_PASSES_DUE);
      expect((await walletRow(serial))!.refreshAt).not.toBeNull();

      const senders = fakeSenders();
      const result = await runWorker(senders);
      expect(result.changed).toBeGreaterThanOrEqual(1);
      expect(senders.pushes.flatMap((push) => push.tokens)).toContain(PUSH_TOKEN);
      const objectPatch = senders.patches.find((patch) => patch.id === `${ISSUER}.yuyu-live-ticket-${rsvp.id}`);
      expect(objectPatch?.body).toMatchObject({ state: "ACTIVE", barcode: { value: rsvp.scanCode } });
      expect(JSON.stringify(senders.patches)).not.toContain(rsvp.checkInToken);
      const after = (await walletRow(serial))!;
      expect(after.contentVersion).not.toBe(legacyVersion);
      expect(after).toMatchObject({ refreshAt: null, deliveredVersion: after.contentVersion });
      expect(after.changedAt.getTime()).toBeGreaterThan(issuedAt.getTime());
      // The phone that was pushed downloads the pass with the check-in code.
      const fresh = await latest(serial, token);
      expect(fresh.status).toBe(200);
      const json = await passJson(fresh);
      expect(json).toMatchObject({ barcodes: [{ message: rsvp.scanCode }] });
      expect(JSON.stringify(json)).not.toContain(rsvp.checkInToken);

      // Once only: marking it again finds nothing changed.
      await prisma.$executeRawUnsafe(MARK_LIVE_TICKET_PASSES_DUE);
      const again = fakeSenders();
      await runWorker(again);
      expect(again.pushes.flatMap((push) => push.tokens)).not.toContain(PUSH_TOKEN);
      expect(again.patches.some((patch) => patch.id === `${ISSUER}.yuyu-live-ticket-${rsvp.id}`)).toBe(false);
    });

    it("marks only the live passes of confirmed registrations in the migration", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent();
      const confirmed = await makeTicket(event);
      const waiting = await makeTicket(event);
      await appleDownload(confirmed.checkInToken);
      await appleDownload(waiting.checkInToken);
      await prisma.rSVP.update({ where: { id: waiting.id }, data: { status: RsvpStatus.WAITLISTED } });
      await runWorker(fakeSenders());
      await prisma.$executeRawUnsafe(MARK_LIVE_TICKET_PASSES_DUE);
      expect((await walletRow(`ticket-${confirmed.id}`))!.refreshAt).not.toBeNull();
      expect((await walletRow(`ticket-${waiting.id}`))!.refreshAt).toBeNull();
      await runWorker(fakeSenders());
    });

    it("voids a cancelled ticket and a checked-in one, without a QR code", async () => {
      const event = await makeEvent();
      const cancelled = await makeTicket(event);
      const used = await makeTicket(event);
      const cancelledToken = (await appleDownload(cancelled.checkInToken)).token;
      const usedToken = (await appleDownload(used.checkInToken)).token;
      await ticket(used.checkInToken, "google");
      await prisma.rSVP.delete({ where: { id: cancelled.id } });
      await prisma.rSVP.update({ where: { id: used.id }, data: { checkedInAt: new Date() } });
      const senders = fakeSenders();
      await runWorker(senders);
      expect(senders.patches.find((patch) => patch.id === `${ISSUER}.yuyu-live-ticket-${used.id}`)?.body).toMatchObject({ state: "COMPLETED" });

      const gone = await passJson(await latest(`ticket-${cancelled.id}`, cancelledToken));
      expect(gone).toMatchObject({ voided: true, serialNumber: `ticket-${cancelled.id}` });
      expect(gone.barcodes).toBeUndefined();
      expect(gone.eventTicket.headerFields?.[0]?.value).toBe("Cancelled");
      expect(JSON.stringify(gone)).not.toContain(cancelled.guestName!);
      const checked = await passJson(await latest(`ticket-${used.id}`, usedToken));
      expect(checked).toMatchObject({ voided: true });
      expect(checked.barcodes).toBeUndefined();
      expect(checked.eventTicket.headerFields?.[0]?.value).toBe("Checked in");
      expect(JSON.stringify(checked)).not.toContain(used.checkInToken);
    });

    it("voids a deleted Google ticket without touching the event's shared class", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent({ page: { create: { isPublished: true, accentColor: "#7C3AED" } } });
      const kept = await makeTicket(event);
      const deleted = await makeTicket(event);
      await ticket(kept.checkInToken, "google");
      await ticket(deleted.checkInToken, "google");
      await runWorker(fakeSenders());
      await prisma.rSVP.delete({ where: { id: deleted.id } });
      const senders = fakeSenders();
      await runWorker(senders);
      expect(senders.patches.filter((patch) => patch.id === `${ISSUER}.yuyu-live-e-${event.id}`)).toEqual([]);
      const objectPatch = senders.patches.find((patch) => patch.id === `${ISSUER}.yuyu-live-ticket-${deleted.id}`);
      expect(objectPatch?.body).toEqual({ state: "INACTIVE", barcode: null, textModulesData: [expect.objectContaining({ id: "about" })] });
      expect(JSON.stringify(senders.patches)).not.toContain(deleted.checkInToken);
      expect(senders.patches.some((patch) => patch.id.endsWith(kept.id))).toBe(false);
    });

    it("leaves Google alone for the rest of a run after a temporary failure", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent();
      const first = await makeTicket(event);
      const second = await makeTicket(event);
      await ticket(first.checkInToken, "google");
      await ticket(second.checkInToken, "google");
      await runWorker(fakeSenders());
      await prisma.event.update({ where: { id: event.id }, data: { location: "East Hall" } });
      const senders = fakeSenders("sent", "retry");
      await runWorker(senders);
      const ours = senders.patches.filter((patch) => patch.id.includes(event.id) || patch.id.endsWith(first.id) || patch.id.endsWith(second.id));
      expect(ours).toHaveLength(1);
      for (const rsvp of [first, second]) {
        expect(await walletRow(`ticket-${rsvp.id}`)).toMatchObject({ refreshAttempts: 1, refreshAt: expect.any(Date) });
      }
    });

    it("paces Apple pushes and releases the rest for the next run without a failed attempt", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent();
      const tokens: string[] = [];
      const serialsOf: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const rsvp = await makeTicket(event);
        const serial = `ticket-${rsvp.id}`;
        const { token } = await appleDownload(rsvp.checkInToken);
        const pushToken = `d${index}`.repeat(32);
        expect((await register(serial, token, { pushToken }, `paced${sequence}x${index}`)).status).toBe(201);
        tokens.push(pushToken);
        serialsOf.push(serial);
      }
      await runWorker(fakeSenders());
      await prisma.event.update({ where: { id: event.id }, data: { location: "West Hall" } });
      const first = fakeSenders();
      await runWalletUpdates({ applePusher: first.applePusher, googlePatcher: first.googlePatcher, batchSize: 200, pushDevicesPerRun: 2 });
      const pushedFirst = first.pushes.flatMap((push) => push.tokens).filter((token) => tokens.includes(token));
      expect(pushedFirst).toHaveLength(2);
      const waiting = (await Promise.all(serialsOf.map(walletRow))).filter((row) => row!.deliveredVersion !== row!.contentVersion);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({ refreshAttempts: 0 });
      expect(waiting[0]!.refreshAt!.getTime()).toBeLessThanOrEqual(Date.now());

      const second = fakeSenders();
      await runWalletUpdates({ applePusher: second.applePusher, googlePatcher: second.googlePatcher, batchSize: 200, pushDevicesPerRun: 2 });
      const pushedSecond = second.pushes.flatMap((push) => push.tokens).filter((token) => tokens.includes(token));
      expect(new Set([...pushedFirst, ...pushedSecond])).toEqual(new Set(tokens));
      for (const serial of serialsOf) expect(await walletRow(serial)).toMatchObject({ refreshAt: null, refreshAttempts: 0 });
    });

    it("releases passes it has no time left for, without counting a failed attempt", async () => {
      await runWorker(fakeSenders());
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      await appleDownload(rsvp.checkInToken);
      await runWorker(fakeSenders());
      await prisma.event.update({ where: { id: event.id }, data: { location: "South Hall" } });
      const senders = fakeSenders();
      const result = await runWalletUpdates({ applePusher: senders.applePusher, googlePatcher: senders.googlePatcher, batchSize: 200, budgetMs: 0 });
      expect(result.checked).toBe(0);
      const row = (await walletRow(`ticket-${rsvp.id}`))!;
      expect(row.refreshAttempts).toBe(0);
      expect(row.refreshAt!.getTime()).toBeLessThanOrEqual(Date.now());
      await runWorker(fakeSenders());
      expect(await walletRow(`ticket-${rsvp.id}`)).toMatchObject({ refreshAt: null, refreshAttempts: 0 });
    });

    it("forgets devices Apple reports gone, and retries when Apple is unavailable", async () => {
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      expect((await register(serial, token, { pushToken: "b2".repeat(32) }, `retry${sequence}`)).status).toBe(201);

      await prisma.event.update({ where: { id: event.id }, data: { location: "North Hall" } });
      await runWorker(fakeSenders("retry"));
      const retrying = (await walletRow(serial))!;
      expect(retrying.refreshAttempts).toBe(1);
      expect(retrying.refreshAt!.getTime()).toBeGreaterThan(Date.now());
      expect(retrying.deliveredVersion).not.toBe(retrying.contentVersion);

      await prisma.walletPass.update({ where: { id: retrying.id }, data: { refreshAt: new Date() } });
      await runWorker(fakeSenders("gone"));
      expect(await prisma.walletDeviceRegistration.count({ where: { walletPassId: retrying.id } })).toBe(0);
      expect(await walletRow(serial)).toMatchObject({ refreshAt: null, refreshAttempts: 0, deliveredVersion: retrying.contentVersion });
    });

    it("stops updating, and the web service stops answering, when the organisation turns passes off", async () => {
      const event = await makeEvent({}, otherOrganisationId);
      const rsvp = await makeTicket(event);
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      expect((await register(serial, token, { pushToken: "c3".repeat(32) }, `off${sequence}`)).status).toBe(201);
      await prisma.organisation.update({ where: { id: otherOrganisationId }, data: { walletPassesEnabled: false } });
      try {
        await prisma.event.update({ where: { id: event.id }, data: { location: "Elsewhere" } });
        const senders = fakeSenders();
        await runWorker(senders);
        expect(senders.pushes.flatMap((push) => push.tokens)).not.toContain("c3".repeat(32));
        expect((await latest(serial, token)).status).toBe(401);
        expect((await register(serial, token)).status).toBe(401);
        expect((await serials(undefined, `off${sequence}`)).status).toBe(204);
      } finally {
        await prisma.organisation.update({ where: { id: otherOrganisationId }, data: { walletPassesEnabled: true } });
      }
    });

    it("keeps a group pass up to date as its places change", async () => {
      sequence += 1;
      const group = await prisma.eventGroup.create({
        data: { organisationId, title: `Live fest ${sequence}`, slug: `live-fest-${suffix}-${sequence}`, startDateTime: new Date("2035-06-01T00:00:00.000Z"), endDateTime: new Date("2035-06-03T00:00:00.000Z"), timezone: "UTC", isPublished: true },
      });
      const main = await makeEvent({ eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY, timezone: "UTC" });
      const talk = await makeEvent({ eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY, timezone: "UTC" });
      const booked = await bookGroupPasses(
        { orgSlug, groupSlug: group.slug, contactName: "Asha Contact", contactEmail: `live-contact-${sequence}-${suffix}@example.test`, people: [{ name: "Asha Contact", eventIds: [main.id, talk.id] }] },
        { userId: null, preview: true },
      );
      if (!booked.ok || booked.data.kind !== "created") throw new Error("booking failed");
      const row = await prisma.pass.findUniqueOrThrow({ where: { viewToken: booked.data.viewToken }, include: { rsvps: true } });
      const response = await groupPass(booked.data.viewToken, "apple");
      const json = await passJson(response);
      expect(json.serialNumber).toBe(`pass-${row.id}`);
      expect(await walletRow(`pass-${row.id}`)).toMatchObject({ passId: row.id, classKey: `g-${group.id}` });
      await runWorker(fakeSenders());

      // Losing one place changes the pass; losing every place voids it.
      await prisma.rSVP.updateMany({ where: { passId: row.id, eventId: talk.id }, data: { status: RsvpStatus.WAITLISTED } });
      expect((await walletRow(`pass-${row.id}`))!.refreshAt).not.toBeNull();
      await runWorker(fakeSenders());
      const updated = await passJson(await latest(`pass-${row.id}`, json.authenticationToken!));
      expect(updated.voided).toBeUndefined();
      await prisma.event.update({ where: { id: main.id }, data: { status: EventStatus.CANCELLED } });
      await runWorker(fakeSenders());
      const voided = await passJson(await latest(`pass-${row.id}`, json.authenticationToken!));
      expect(voided.voided).toBe(true);
      expect(voided.barcodes).toBeUndefined();
    });
  });

  describe("personal data and retention", () => {
    it("deletes a registration's live passes, tokens and devices when it is anonymised", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const serial = `ticket-${rsvp.id}`;
      const { token } = await appleDownload(rsvp.checkInToken);
      expect((await register(serial, token, { pushToken: "d4".repeat(32) }, `anon${sequence}`)).status).toBe(201);
      const id = (await walletRow(serial))!.id;
      await expect(deleteWalletPasses(prisma, [rsvp.id], new Date())).resolves.toBe(1);
      expect(await walletRow(serial)).toBeNull();
      expect(await prisma.walletPassToken.count({ where: { walletPassId: id } })).toBe(0);
      expect(await prisma.walletDeviceRegistration.count({ where: { walletPassId: id } })).toBe(0);
      expect((await latest(serial, token)).status).toBe(401);
    });

    it("purges live passes 30 days after their event ends", async () => {
      const ended = await makeEvent({ startDateTime: new Date("2020-01-01T09:00:00.000Z"), endDateTime: new Date("2020-01-01T17:00:00.000Z"), status: EventStatus.PUBLISHED });
      const rsvp = await makeTicket(ended);
      await prisma.walletPass.create({
        data: { organisationId, serialNumber: `ticket-${rsvp.id}`, rsvpId: rsvp.id, classKey: `e-${ended.id}`, title: ended.title, startsAt: ended.startDateTime, endsAt: ended.endDateTime, timeZone: "UTC", contentVersion: "v", changedAt: new Date("2020-01-01T00:00:00.000Z") },
      });
      const upcoming = await makeTicket(await makeEvent());
      await appleDownload(upcoming.checkInToken);
      const purged = await purgeExpiredOperationalData();
      expect(purged.walletPasses).toBeGreaterThanOrEqual(1);
      expect(await walletRow(`ticket-${rsvp.id}`)).toBeNull();
      expect(await walletRow(`ticket-${upcoming.id}`)).not.toBeNull();
    });
  });
});
