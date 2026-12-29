import { randomUUID } from "node:crypto";
import zlib from "node:zlib";
import { decodeJwt } from "jose";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus, type Event } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Wallet passes v1 (docs/WALLET_PASSES.md) against a real database: the
 * write-only, encrypted super-admin settings; the ticket and group-pass
 * wallet routes (confirmed places only, one 404 for every refusal, wrong
 * token kinds, unreadable credentials); each organisation's opt-in; and
 * venue coordinates on events.
 */

const env = vi.hoisted(() => ({ superAdmin: { id: "", email: "" }, superAdminAllowed: true, userId: "", rateOk: true }));
vi.mock("@/lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/permissions")>()),
  requireSuperAdminMfa: async () => {
    if (!env.superAdminAllowed) throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
    return { user: env.superAdmin };
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => (env.userId ? { user: { id: env.userId } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => env.rateOk,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), updateTag: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { getOrganisationWalletAvailability, getWalletAvailability, getWalletSettingsStatus } from "@/lib/wallet/settings";
import { setOrganisationWalletPassesAction } from "@/app/actions/organisation-wallet";
import { removeWalletSettingsAction, saveAppleWalletSettingsAction, saveGoogleWalletSettingsAction } from "@/app/actions/wallet-settings";
import { cloneEvent, updateEvent } from "@/app/actions/event";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { GET as ticketWallet } from "@/app/api/ticket/[token]/wallet/[provider]/route";
import { GET as passWallet } from "@/app/api/pass/[viewToken]/wallet/[provider]/route";
import { makeServiceAccountJson, makeWalletTestCertificates } from "@/tests/helpers/walletTestCertificates";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `wallet-${suffix}`;
const otherOrgSlug = `wallet-other-${suffix}`;
const certs = makeWalletTestCertificates();
const account = makeServiceAccountJson();
const ISSUER = "3388000000012345678";
const NOT_FOUND = /NEXT_HTTP_ERROR_FALLBACK;404/;
const savedEnv = { key: process.env.MFA_ENCRYPTION_KEY, base: process.env.NEXT_PUBLIC_BASE_URL };
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let ownerId = "";
let sequence = 0;

const appleInput = { passTypeId: certs.passTypeId, teamId: certs.teamId, certificatePem: certs.certificatePem, keyPem: certs.keyPem, wwdrPem: certs.caPem };
const settingsRow = () => prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID } });
const request = () => new Request("https://events.example.test/api/x", { headers: { "x-forwarded-for": "203.0.113.7" } });
const ticket = (token: string, provider: string) => ticketWallet(request(), { params: Promise.resolve({ token, provider }) } as never);
const pass = (viewToken: string, provider: string) => passWallet(request(), { params: Promise.resolve({ viewToken, provider }) } as never);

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

async function makeEvent(overrides: Partial<Parameters<typeof prisma.event.create>[0]["data"]> = {}, org = organisationId): Promise<Event> {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId: org,
      title: `Wallet meetup ${sequence}`,
      slug: `wallet-meetup-${suffix}-${sequence}`,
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

async function makeTicket(event: Event, status: RsvpStatus = RsvpStatus.CONFIRMED, extra: Record<string, unknown> = {}) {
  sequence += 1;
  return prisma.rSVP.create({
    data: { eventId: event.id, guestEmail: `guest-${sequence}-${suffix}@example.test`, guestName: `Guest ${sequence}`, attendeeKey: `guest-${sequence}-${suffix}@example.test`, status, ...extra },
  });
}

describe.sequential("wallet passes", () => {
  beforeAll(async () => {
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
    const admin = await prisma.user.create({ data: { email: `wallet-admin-${suffix}@example.test`, name: "Wallet admin" } });
    env.superAdmin = { id: admin.id, email: admin.email! };
    const owner = await prisma.user.create({ data: { email: `wallet-owner-${suffix}@example.test`, name: "Wallet owner", emailVerified: new Date() } });
    ownerId = owner.id;
    const [org, other] = await Promise.all([
      prisma.organisation.create({ data: { name: "Riverside Makers", slug: orgSlug, walletPassesEnabled: true, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: otherOrgSlug, walletPassesEnabled: true } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = other.id;
    await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  });

  beforeEach(() => {
    env.superAdminAllowed = true;
    env.rateOk = true;
    env.userId = "";
  });

  afterAll(async () => {
    await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
    await prisma.organisation.deleteMany({ where: { id: { in: [organisationId, otherOrganisationId] } } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: [env.superAdmin.id, ownerId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [env.superAdmin.id, ownerId] } } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    process.env.MFA_ENCRYPTION_KEY = savedEnv.key;
    process.env.NEXT_PUBLIC_BASE_URL = savedEnv.base;
    await prisma.$disconnect();
  });

  describe("super-admin settings", () => {
    it("shows no buttons until a provider is set up, and refuses non-super-admins", async () => {
      expect(await getWalletAvailability()).toEqual({ apple: false, google: false });
      env.superAdminAllowed = false;
      await expect(saveAppleWalletSettingsAction(appleInput)).rejects.toThrow(NOT_FOUND);
      await expect(saveGoogleWalletSettingsAction({ issuerId: ISSUER, serviceAccountJson: account.json })).rejects.toThrow(NOT_FOUND);
      await expect(removeWalletSettingsAction({ provider: "apple" })).rejects.toThrow(NOT_FOUND);
      expect(await settingsRow()).toBeNull();
    });

    it("stores Apple material encrypted and audits only identifiers", async () => {
      await expect(saveAppleWalletSettingsAction({ ...appleInput, keyPem: certs.encryptedKeyPem, keyPassphrase: certs.passphrase })).resolves.toEqual({ ok: true });
      const row = await settingsRow();
      expect(row).toMatchObject({ appleWalletPassTypeId: certs.passTypeId, appleWalletTeamId: certs.teamId });
      expect(row!.appleWalletKeysEncrypted).toMatch(/^v2\./);
      for (const secret of [certs.keyPem, certs.encryptedKeyPem, certs.certificatePem]) {
        expect(JSON.stringify(row)).not.toContain(secret.slice(30, 70));
      }
      expect(JSON.stringify(row)).not.toContain(certs.passphrase);
      const [audit] = await prisma.auditEvent.findMany({ where: { action: "WALLET_SETTINGS_UPDATED", actorUserId: env.superAdmin.id } });
      expect(audit!.metadata).toMatchObject({ provider: "apple", passTypeId: certs.passTypeId, teamId: certs.teamId });
      expect(JSON.stringify(audit!.metadata)).not.toMatch(/BEGIN|PRIVATE|passphrase|battery/);
      expect(await getWalletAvailability()).toEqual({ apple: true, google: false });
      const status = await getWalletSettingsStatus();
      expect(status.apple).toMatchObject({ configured: true, expired: false, unreadable: false });
      expect(JSON.stringify(status)).not.toContain("BEGIN");
    });

    it("refuses a mismatched set without changing what is saved", async () => {
      const before = await settingsRow();
      await expect(saveAppleWalletSettingsAction({ ...appleInput, keyPem: certs.otherKeyPem })).resolves.toMatchObject({ ok: false });
      await expect(saveAppleWalletSettingsAction({ ...appleInput, extra: "field" })).resolves.toMatchObject({ ok: false });
      expect((await settingsRow())!.appleWalletKeysEncrypted).toBe(before!.appleWalletKeysEncrypted);
    });

    it("stores the Google key encrypted, and can correct the issuer ID alone", async () => {
      await expect(saveGoogleWalletSettingsAction({ issuerId: ISSUER })).resolves.toMatchObject({ ok: false });
      await expect(saveGoogleWalletSettingsAction({ issuerId: ISSUER, serviceAccountJson: account.json })).resolves.toEqual({ ok: true });
      const row = await settingsRow();
      expect(row).toMatchObject({ googleWalletIssuerId: ISSUER, googleWalletAccountEmail: account.clientEmail });
      expect(row!.googleWalletKeyEncrypted).toMatch(/^v2\./);
      expect(JSON.stringify(row)).not.toContain("PRIVATE KEY");
      const encrypted = row!.googleWalletKeyEncrypted;
      await expect(saveGoogleWalletSettingsAction({ issuerId: "3388000000099999999" })).resolves.toEqual({ ok: true });
      await expect(saveGoogleWalletSettingsAction({ issuerId: "not-a-number" })).resolves.toMatchObject({ ok: false });
      expect(await settingsRow()).toMatchObject({ googleWalletIssuerId: "3388000000099999999", googleWalletKeyEncrypted: encrypted });
      await saveGoogleWalletSettingsAction({ issuerId: ISSUER });
      expect(await getWalletAvailability()).toEqual({ apple: true, google: true });
    });
  });

  describe("ticket wallet route", () => {
    it("gives a confirmed ticket a signed Apple pass with its own QR value", async () => {
      const event = await makeEvent({ latitude: 51.5072, longitude: -0.1276 });
      const rsvp = await makeTicket(event);
      const response = await ticket(rsvp.checkInToken, "apple");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/vnd.apple.pkpass");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      const files = unzip(Buffer.from(await response.arrayBuffer()));
      expect([...files.keys()]).toEqual(expect.arrayContaining(["pass.json", "manifest.json", "signature", "icon.png", "icon@2x.png"]));
      const json = JSON.parse(files.get("pass.json")!.toString());
      expect(json).toMatchObject({
        passTypeIdentifier: certs.passTypeId,
        serialNumber: `ticket-${rsvp.id}`,
        organizationName: "Riverside Makers",
        barcodes: [{ message: rsvp.scanCode }],
        locations: [{ latitude: 51.5072, longitude: -0.1276 }],
        backgroundColor: "rgb(15, 118, 110)",
      });
      expect(JSON.stringify(json)).not.toContain(rsvp.checkInToken);
      expect(JSON.stringify(json.eventTicket)).toContain(rsvp.guestName);
      expect(JSON.stringify(json.eventTicket.backFields)).toContain(`https://events.example.test/${orgSlug}/${event.slug}`);
    });

    it("redirects a confirmed ticket to Google with a signed save link", async () => {
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      const response = await ticket(rsvp.checkInToken, "google");
      expect(response.status).toBe(303);
      const location = response.headers.get("location")!;
      expect(location.startsWith("https://pay.google.com/gp/v/save/")).toBe(true);
      const claims = decodeJwt(location.slice("https://pay.google.com/gp/v/save/".length));
      expect(claims).toMatchObject({ iss: account.clientEmail, aud: "google", typ: "savetowallet", origins: ["https://events.example.test"] });
      const object = (claims.payload as { eventTicketObjects: Array<{ id: string; barcode: { value: string }; ticketHolderName: string }> }).eventTicketObjects[0]!;
      // The barcode holds the check-in code; the ticket token never leaves in a pass.
      expect(object.barcode.value).toBe(rsvp.scanCode);
      expect(JSON.stringify(claims)).not.toContain(rsvp.checkInToken);
      expect(object.id).not.toContain(rsvp.scanCode);
      expect(object.id.startsWith(`${ISSUER}.yuyu-ticket-${rsvp.id}-`)).toBe(true);
    });

    it("gives nothing to waitlisted, pending, declined, used or cancelled-event tickets", async () => {
      const event = await makeEvent();
      const refused = [
        await makeTicket(event, RsvpStatus.WAITLISTED),
        await makeTicket(event, RsvpStatus.PENDING_APPROVAL),
        await makeTicket(event, RsvpStatus.REJECTED),
        await makeTicket(event, RsvpStatus.CONFIRMED, { checkedInAt: new Date() }),
        await makeTicket(await makeEvent({ status: EventStatus.CANCELLED }), RsvpStatus.CONFIRMED),
      ];
      for (const rsvp of refused) {
        for (const provider of ["apple", "google"]) await expect(ticket(rsvp.checkInToken, provider)).rejects.toThrow(NOT_FOUND);
      }
    });

    it("keeps the pass for a checked-in guest when the event checks guests in each day", async () => {
      const event = await makeEvent({ dailyCheckIn: true, endDateTime: new Date("2035-05-03T17:00:00.000Z") });
      const rsvp = await makeTicket(event, RsvpStatus.CONFIRMED, { checkedInAt: new Date() });
      expect((await ticket(rsvp.checkInToken, "apple")).status).toBe(200);
    });

    it("answers unknown, malformed and altered tokens and unknown providers with the same 404", async () => {
      const rsvp = await makeTicket(await makeEvent());
      for (const token of ["unknown-token-value", "x", "bad token!", `${rsvp.checkInToken}x`, rsvp.checkInToken.slice(0, -1)]) {
        await expect(ticket(token, "apple")).rejects.toThrow(NOT_FOUND);
      }
      await expect(ticket(rsvp.checkInToken, "samsung")).rejects.toThrow(NOT_FOUND);
    });

    it("refuses when rate limited, without building a pass", async () => {
      const rsvp = await makeTicket(await makeEvent());
      env.rateOk = false;
      const response = await ticket(rsvp.checkInToken, "apple");
      expect(response.status).toBe(429);
      expect(await response.text()).not.toContain(rsvp.checkInToken);
    });

    it("hides a provider that isn't set up, and fails closed when saved keys can't be read", async () => {
      const rsvp = await makeTicket(await makeEvent());
      const key = process.env.MFA_ENCRYPTION_KEY;
      process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString("base64");
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        for (const provider of ["apple", "google"]) {
          const response = await ticket(rsvp.checkInToken, provider);
          expect(response.status).toBe(503);
          const body = await response.text();
          expect(body).not.toContain(rsvp.checkInToken);
          expect(body).not.toMatch(/key|BEGIN/i);
        }
        expect(JSON.stringify(errors.mock.calls)).not.toContain(rsvp.checkInToken);
      } finally {
        errors.mockRestore();
        process.env.MFA_ENCRYPTION_KEY = key;
      }
      await removeWalletSettingsAction({ provider: "google" });
      await expect(ticket(rsvp.checkInToken, "google")).rejects.toThrow(NOT_FOUND);
      expect((await ticket(rsvp.checkInToken, "apple")).status).toBe(200);
      await saveGoogleWalletSettingsAction({ issuerId: ISSUER, serviceAccountJson: account.json });
    });

    it("never treats another organisation's or another kind of token as a ticket", async () => {
      const other = await makeTicket(await makeEvent({}, otherOrganisationId));
      const response = await ticket(other.checkInToken, "apple");
      // The token is the credential: another organisation's guest gets their own pass, naming only their organisation.
      const json = JSON.parse(unzip(Buffer.from(await response.arrayBuffer())).get("pass.json")!.toString());
      expect(json.organizationName).toBe("Other Makers");
      expect(JSON.stringify(json)).not.toContain("Riverside Makers");
    });
  });

  describe("group pass wallet route", () => {
    async function bookedPass() {
      sequence += 1;
      const group = await prisma.eventGroup.create({
        data: { organisationId, title: `Wallet fest ${sequence}`, slug: `wallet-fest-${sequence}`, startDateTime: new Date("2035-06-01T00:00:00.000Z"), endDateTime: new Date("2035-06-03T00:00:00.000Z"), timezone: "UTC", isPublished: true, accentColor: "#4b3fa8" },
      });
      const main = await makeEvent({ eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY, latitude: 12.9716, longitude: 77.5946, timezone: "UTC" });
      const talk = await makeEvent({ eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY, timezone: "UTC", startDateTime: new Date("2035-05-01T13:00:00.000Z") });
      const result = await bookGroupPasses(
        { orgSlug, groupSlug: group.slug, contactName: "Asha Contact", contactEmail: `contact-${sequence}-${suffix}@example.test`, people: [{ name: "Asha Contact", eventIds: [main.id, talk.id] }] },
        { userId: null, preview: true },
      );
      if (!result.ok || result.data.kind !== "created") throw new Error(`booking failed: ${JSON.stringify(result)}`);
      const row = await prisma.pass.findUniqueOrThrow({ where: { viewToken: result.data.viewToken }, include: { rsvps: true, booking: true } });
      // The manage token is only ever emailed: read it from the queued booking email.
      const mail = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "group-booking", payload: { path: ["bookingId"], equals: row.bookingId } } });
      const manageToken = (mail.payload as { manageToken: string }).manageToken;
      return { group, row, viewToken: result.data.viewToken, manageToken };
    }

    it("gives a pass with a confirmed place a wallet pass holding the scan code", async () => {
      const { row, viewToken } = await bookedPass();
      const response = await pass(viewToken, "apple");
      expect(response.status).toBe(200);
      const json = JSON.parse(unzip(Buffer.from(await response.arrayBuffer())).get("pass.json")!.toString());
      expect(json.barcodes[0].message).toBe(row.scanCode);
      expect(json.serialNumber).toBe(`pass-${row.id}`);
      expect(json.locations).toEqual([{ latitude: 12.9716, longitude: 77.5946, relevantText: expect.any(String) }]);
      const text = JSON.stringify(json);
      expect(text).not.toContain(viewToken);
      expect(text).toContain("Asha Contact");

      const google = await pass(viewToken, "google");
      expect(google.status).toBe(303);
      const claims = decodeJwt(google.headers.get("location")!.split("/save/")[1]!);
      expect(JSON.stringify(claims)).toContain(row.scanCode);
      expect(JSON.stringify(claims)).not.toContain(viewToken);
    });

    it("gives nothing without a confirmed place, and refuses scan codes, ticket tokens and manage tokens", async () => {
      const { row, viewToken, manageToken } = await bookedPass();
      // A pass registration's own ticket token is not a ticket wallet: the pass is.
      await expect(ticket(row.rsvps[0]!.checkInToken, "apple")).rejects.toThrow(NOT_FOUND);
      for (const token of [row.scanCode, row.rsvps[0]!.checkInToken, manageToken, `${viewToken.slice(0, -1)}${viewToken.endsWith("A") ? "B" : "A"}`]) {
        await expect(pass(token, "apple")).rejects.toThrow(NOT_FOUND);
      }
      // An organisation that turned wallet passes off gives no group pass either.
      await prisma.organisation.update({ where: { id: organisationId }, data: { walletPassesEnabled: false } });
      await expect(pass(viewToken, "apple")).rejects.toThrow(NOT_FOUND);
      await prisma.organisation.update({ where: { id: organisationId }, data: { walletPassesEnabled: true } });
      expect((await pass(viewToken, "apple")).status).toBe(200);
      await prisma.rSVP.updateMany({ where: { passId: row.id }, data: { status: RsvpStatus.WAITLISTED } });
      await expect(pass(viewToken, "apple")).rejects.toThrow(NOT_FOUND);
      await expect(pass(viewToken, "google")).rejects.toThrow(NOT_FOUND);
    });
  });

  describe("organisation opt-in", () => {
    let memberId = "";
    let outsiderId = "";
    beforeAll(async () => {
      const [member, outsider] = await Promise.all([
        prisma.user.create({ data: { email: `wallet-member-${suffix}@example.test`, name: "Wallet member" } }),
        prisma.user.create({ data: { email: `wallet-outsider-${suffix}@example.test`, name: "Wallet outsider" } }),
      ]);
      memberId = member.id;
      outsiderId = outsider.id;
      await prisma.membership.create({ data: { userId: memberId, organisationId, role: MembershipRole.MEMBER } });
    });
    afterAll(async () => {
      await prisma.organisation.update({ where: { id: organisationId }, data: { walletPassesEnabled: true } });
      await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: [memberId, outsiderId] } } });
      await prisma.membership.deleteMany({ where: { userId: { in: [memberId, outsiderId] } } });
      await prisma.user.deleteMany({ where: { id: { in: [memberId, outsiderId] } } });
    });

    it("gives no pass, group pass or email buttons to an organisation that hasn't turned passes on", async () => {
      const event = await makeEvent();
      const rsvp = await makeTicket(event);
      expect((await ticket(rsvp.checkInToken, "apple")).status).toBe(200);
      expect(await getOrganisationWalletAvailability(organisationId)).toEqual({ apple: true, google: true });

      env.userId = ownerId;
      expect(await setOrganisationWalletPassesAction({ organisationSlug: orgSlug, enabled: false })).toEqual({ ok: true });
      expect((await prisma.organisation.findUniqueOrThrow({ where: { id: organisationId } })).walletPassesEnabled).toBe(false);
      await expect(ticket(rsvp.checkInToken, "apple")).rejects.toThrow(NOT_FOUND);
      await expect(ticket(rsvp.checkInToken, "google")).rejects.toThrow(NOT_FOUND);
      expect(await getOrganisationWalletAvailability(organisationId)).toEqual({ apple: false, google: false });
      expect(await getOrganisationWalletAvailability(null)).toEqual({ apple: false, google: false });
      // Another organisation's switch is its own.
      expect(await getOrganisationWalletAvailability(otherOrganisationId)).toEqual({ apple: true, google: true });

      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ORGANISATION_WALLET_PASSES_UPDATED", actorUserId: ownerId }, orderBy: { createdAt: "desc" } });
      expect(audit).toMatchObject({ organisationId, targetType: "Organisation", targetId: organisationId, metadata: { enabled: false } });

      expect(await setOrganisationWalletPassesAction({ organisationSlug: orgSlug, enabled: true })).toEqual({ ok: true });
      expect((await ticket(rsvp.checkInToken, "apple")).status).toBe(200);
    });

    it("needs org.settings (owners and admins), and tells strangers nothing", async () => {
      env.userId = memberId;
      expect(await setOrganisationWalletPassesAction({ organisationSlug: orgSlug, enabled: false })).toMatchObject({ ok: false, error: "You do not have permission to change wallet passes." });
      env.userId = outsiderId;
      expect(await setOrganisationWalletPassesAction({ organisationSlug: orgSlug, enabled: false })).toEqual({ ok: false, error: "Organisation not found." });
      expect(await setOrganisationWalletPassesAction({ organisationSlug: `missing-${suffix}`, enabled: false })).toEqual({ ok: false, error: "Organisation not found." });
      env.userId = "";
      expect(await setOrganisationWalletPassesAction({ organisationSlug: orgSlug, enabled: false })).toMatchObject({ ok: false });
      env.userId = ownerId;
      for (const bad of [{ organisationSlug: orgSlug, enabled: "yes" }, { organisationSlug: orgSlug }, { organisationSlug: orgSlug, enabled: false, extra: 1 }, null]) {
        expect(await setOrganisationWalletPassesAction(bad)).toEqual({ ok: false, error: "Invalid request." });
      }
      expect((await prisma.organisation.findUniqueOrThrow({ where: { id: organisationId } })).walletPassesEnabled).toBe(true);
    });
  });

  describe("venue coordinates", () => {
    function input(event: Event, overrides: Record<string, unknown>) {
      return {
        organisationSlug: orgSlug,
        eventId: event.id,
        title: event.title,
        startDateTime: event.startDateTime.toISOString(),
        endDateTime: event.endDateTime.toISOString(),
        timezone: "UTC",
        location: "Riverside Library",
        status: "PUBLISHED",
        privacyType: "PUBLIC",
        ...overrides,
      };
    }

    it("saves, keeps, clears and copies a coordinate pair", async () => {
      env.userId = ownerId;
      const event = await makeEvent();
      expect(await updateEvent(input(event, { latitude: "51.5072", longitude: "-0.1276" }))).toEqual({ ok: true });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ latitude: 51.5072, longitude: -0.1276 });
      // An older form without the fields leaves them.
      expect(await updateEvent(input(event, { title: "Renamed" }))).toEqual({ ok: true });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ latitude: 51.5072, longitude: -0.1276 });
      const clone = await cloneEvent({ organisationSlug: orgSlug, eventId: event.id });
      if (!clone.ok) throw new Error(clone.error);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: clone.data!.eventId } })).resolves.toMatchObject({ latitude: 51.5072, longitude: -0.1276 });
      expect(await updateEvent(input(event, { latitude: "", longitude: "" }))).toEqual({ ok: true });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ latitude: null, longitude: null });
    });

    it("refuses half a pair, out-of-range and non-numeric values, and clears them for online events", async () => {
      env.userId = ownerId;
      const event = await makeEvent({ latitude: 10, longitude: 20 });
      for (const bad of [{ latitude: "51.5" }, { latitude: "51.5", longitude: "" }, { latitude: "91", longitude: "0" }, { latitude: "0", longitude: "181" }, { latitude: "north", longitude: "0" }, { latitude: "1e3", longitude: "0" }]) {
        expect((await updateEvent(input(event, bad))).ok, JSON.stringify(bad)).toBe(false);
      }
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ latitude: 10, longitude: 20 });
      expect(await updateEvent(input(event, { isOnline: true, location: "https://meet.example.test/room", latitude: "10", longitude: "20" }))).toEqual({ ok: true });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ latitude: null, longitude: null });
    });

    it("refuses another organisation's event and a signed-out caller", async () => {
      const foreign = await makeEvent({}, otherOrganisationId);
      env.userId = ownerId;
      expect((await updateEvent({ ...input(foreign, { latitude: "1", longitude: "1" }), organisationSlug: otherOrgSlug })).ok).toBe(false);
      expect((await updateEvent(input(foreign, { latitude: "1", longitude: "1" }))).ok).toBe(false);
      env.userId = "";
      expect((await updateEvent(input(foreign, { latitude: "1", longitude: "1" }))).ok).toBe(false);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: foreign.id } })).resolves.toMatchObject({ latitude: null, longitude: null });
    });

    it("is backed by the Event_venue_coordinates CHECK", async () => {
      const event = await makeEvent();
      await expect(prisma.event.update({ where: { id: event.id }, data: { latitude: 10 } })).rejects.toThrow();
      await expect(prisma.event.update({ where: { id: event.id }, data: { latitude: 95, longitude: 10 } })).rejects.toThrow();
      await expect(prisma.event.update({ where: { id: event.id }, data: { latitude: -90, longitude: 180 } })).resolves.toMatchObject({ latitude: -90 });
    });
  });
});
