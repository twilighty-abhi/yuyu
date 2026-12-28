import { createCipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import zlib from "node:zlib";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { makeServiceAccountJson, makeWalletTestCertificates } from "@/tests/helpers/walletTestCertificates";
import { parseAppleWalletCredentials, parseGoogleWalletCredentials } from "@/lib/wallet/credentials";

// Wallet passes v1 (docs/WALLET_PASSES.md): with Apple and Google Wallet set
// up (saved straight into the settings row, encrypted the way the app does,
// with throwaway test certificates), a confirmed guest's ticket page offers
// both buttons, the Apple link downloads a signed pass and the Google link
// redirects to Google's save page, but only after the organisation's owner
// turns wallet passes on in its settings; a waitlisted ticket offers neither;
// an organiser adds venue coordinates in the event details; with live updates
// on, the Google save link uses stable ids and the PassKit web service
// registers a device, lists its changed passes, serves the latest pass (304
// when unchanged) and voids it once the registration is no longer confirmed.
// The spec runs in
// the "instance-settings" Playwright project, alone, because the wallet
// credentials are instance-wide. The super-admin
// form is covered by tests/integration/wallet-passes.db.test.ts, because the
// one super-admin account of an e2e run belongs to legal-pages.spec.ts.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const ownerEmail = `wallet-owner-${suffix}@example.test`;
const password = "wallet-e2e-password";
const orgSlug = `wallet-e2e-${suffix}`;
const WALLET_COLUMNS = ["appleWalletPassTypeId", "appleWalletTeamId", "appleWalletKeysEncrypted", "appleWalletCertExpiresAt", "googleWalletIssuerId", "googleWalletAccountEmail", "googleWalletKeyEncrypted"] as const;
const LIVE_COLUMN = "walletLiveUpdatesEnabled";

let ownerId = "";
let organisationId = "";
let eventId = "";
let eventSlug = "";
let confirmedToken = "";
let confirmedScanCode = "";
let confirmedId = "";
let previousLive = false;
let waitlistedToken = "";
let previous: Record<string, unknown> | null = null;
let ipCounter = 10;

/** lib/instanceConfigSecrets.ts: AES-256-GCM under the domain-separated subkey. */
function encryptSetting(value: string) {
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(process.env.MFA_ENCRYPTION_KEY!, "base64"), Buffer.alloc(0), "yuyu-instance-service-settings-v1", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.106.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signInAsOwner(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const emailInput = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(emailInput);
  await emailInput.fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Wallet Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  ownerId = owner.id;
  const org = await prisma.organisation.create({ data: { name: `Wallet Makers ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } });
  organisationId = org.id;
  eventSlug = `wallet-meetup-${suffix}`;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Wallet meetup ${suffix}`,
      slug: eventSlug,
      startDateTime: new Date(Date.now() + 30 * 24 * 3600_000),
      endDateTime: new Date(Date.now() + 30 * 24 * 3600_000 + 4 * 3600_000),
      timezone: "UTC",
      location: "Riverside Library",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      description: "A meetup about phone wallets.",
      page: { create: { isPublished: true, aboutHtml: "<p>A meetup about phone wallets.</p>" } },
    },
  });
  eventId = event.id;
  const confirmed = await prisma.rSVP.create({ data: { eventId, guestEmail: `ada-${suffix}@example.test`, guestName: "Ada Wallet", attendeeKey: `ada-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
  const waitlisted = await prisma.rSVP.create({ data: { eventId, guestEmail: `grace-${suffix}@example.test`, guestName: "Grace Wallet", attendeeKey: `grace-${suffix}@example.test`, status: RsvpStatus.WAITLISTED } });
  confirmedToken = confirmed.checkInToken;
  confirmedScanCode = confirmed.scanCode;
  confirmedId = confirmed.id;
  waitlistedToken = waitlisted.checkInToken;

  const row = await prisma.instanceSetting.findUnique({ where: { id: "global" } });
  previous = row ? Object.fromEntries(WALLET_COLUMNS.map((column) => [column, row[column]])) : null;
  previousLive = row?.[LIVE_COLUMN] ?? false;
});

test.afterAll(async () => {
  const restore = previous ?? Object.fromEntries(WALLET_COLUMNS.map((column) => [column, null]));
  await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: { ...restore, [LIVE_COLUMN]: previousLive } });
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("a confirmed ticket offers wallet passes once the instance has set them up and the organisation turns them on", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // Nothing is set up yet: no wallet buttons.
  await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: Object.fromEntries(WALLET_COLUMNS.map((column) => [column, null])) });
  await page.goto(`/ticket/${confirmedToken}`);
  await expect(page.getByRole("heading", { name: `Wallet meetup ${suffix}` })).toBeVisible();
  await expect(page.getByRole("link", { name: /Apple Wallet|Google Wallet/ })).toHaveCount(0);

  const certs = makeWalletTestCertificates();
  const apple = parseAppleWalletCredentials({ passTypeId: certs.passTypeId, teamId: certs.teamId, certificatePem: certs.certificatePem, keyPem: certs.keyPem, wwdrPem: certs.caPem });
  const google = parseGoogleWalletCredentials({ issuerId: "3388000000012345678", serviceAccountJson: makeServiceAccountJson().json });
  if (!apple.ok || !google.ok) throw new Error("test credentials did not parse");
  const data = {
    appleWalletPassTypeId: apple.value.passTypeId,
    appleWalletTeamId: apple.value.teamId,
    appleWalletKeysEncrypted: encryptSetting(JSON.stringify({ certificatePem: apple.value.certificatePem, keyPem: apple.value.keyPem, wwdrPem: apple.value.wwdrPem })),
    appleWalletCertExpiresAt: apple.value.expiresAt,
    googleWalletIssuerId: google.value.issuerId,
    googleWalletAccountEmail: google.value.clientEmail,
    googleWalletKeyEncrypted: encryptSetting(JSON.stringify({ clientEmail: google.value.clientEmail, privateKey: google.value.privateKey })),
  };
  await prisma.instanceSetting.upsert({ where: { id: "global" }, create: { id: "global", ...data }, update: data });

  // The instance is ready, but the organisation hasn't turned passes on.
  await page.reload();
  await expect(page.getByRole("heading", { name: `Wallet meetup ${suffix}` })).toBeVisible();
  await expect(page.getByRole("link", { name: /Apple Wallet|Google Wallet/ })).toHaveCount(0);
  expect((await page.request.get(`/api/ticket/${confirmedToken}/wallet/apple`)).status()).toBe(404);

  // The owner turns them on in the organisation's settings.
  const organiser = await newContext(browser);
  const settings = await organiser.newPage();
  await signInAsOwner(settings);
  await settings.goto(`/dashboard/${orgSlug}/settings`);
  const toggle = settings.getByRole("switch", { name: /Offer wallet passes/ });
  await hydrated(toggle);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect.poll(async () => (await prisma.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { walletPassesEnabled: true } })).walletPassesEnabled, { timeout: 30_000 }).toBe(true);
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await organiser.close();

  await page.goto(`/ticket/${confirmedToken}`);
  const appleLink = page.getByRole("link", { name: /Add your ticket for .* to Apple Wallet/ });
  const googleLink = page.getByRole("link", { name: /Save your ticket for .* to Google Wallet/ });
  await expect(appleLink).toBeVisible();
  await expect(googleLink).toBeVisible();
  await expect(appleLink).toHaveAttribute("href", `/api/ticket/${confirmedToken}/wallet/apple`);

  const pkpass = await page.request.get(`/api/ticket/${confirmedToken}/wallet/apple`);
  expect(pkpass.status()).toBe(200);
  expect(pkpass.headers()["content-type"]).toBe("application/vnd.apple.pkpass");
  expect(pkpass.headers()["cache-control"]).toContain("no-store");
  expect(pkpass.headers()["referrer-policy"]).toBe("no-referrer");
  const body = await pkpass.body();
  expect(body.subarray(0, 4).toString("hex")).toBe("504b0304");
  expect(body.includes(Buffer.from("manifest.json"))).toBe(true);

  const save = await page.request.get(`/api/ticket/${confirmedToken}/wallet/google`, { maxRedirects: 0 });
  expect(save.status()).toBe(303);
  expect(save.headers().location).toMatch(/^https:\/\/pay\.google\.com\/gp\/v\/save\/[\w-]+\.[\w-]+\.[\w-]+$/);

  // Unknown tokens and providers are plain 404s.
  expect((await page.request.get(`/api/ticket/${confirmedToken}x/wallet/apple`)).status()).toBe(404);
  expect((await page.request.get(`/api/ticket/${confirmedToken}/wallet/other`)).status()).toBe(404);

  // A waitlisted registration has no pass to add.
  await page.goto(`/ticket/${waitlistedToken}`);
  await expect(page.getByText("A scannable ticket will be available after this registration is confirmed.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Apple Wallet|Google Wallet/ })).toHaveCount(0);
  expect((await page.request.get(`/api/ticket/${waitlistedToken}/wallet/apple`)).status()).toBe(404);

  expect(errors).toEqual([]);
  await context.close();
});

test("an organiser adds venue coordinates in the event details", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signInAsOwner(page);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=page`);
  const latitude = page.getByRole("textbox", { name: /^Latitude/ });
  await hydrated(latitude);
  // A map app copies "latitude, longitude" as one string: pasted into
  // Latitude, it is split into the two fields.
  await latitude.focus();
  await latitude.evaluate((node) => {
    const data = new DataTransfer();
    data.setData("text/plain", "51.5072, -0.1276");
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(latitude).toHaveValue("51.5072");
  await expect(page.getByRole("textbox", { name: /^Longitude/ })).toHaveValue("-0.1276");
  const form = page.getByRole("form", { name: "Event details" });
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(async () => (await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { latitude: true, longitude: true } })), { timeout: 30_000 }).toEqual({ latitude: 51.5072, longitude: -0.1276 });

  // Half a pair is refused and nothing changes.
  await page.reload();
  const again = page.getByRole("textbox", { name: /^Longitude/ });
  await hydrated(again);
  await expect(page.getByRole("textbox", { name: /^Latitude/ })).toHaveValue("51.5072");
  await again.fill("");
  await page.getByRole("form", { name: "Event details" }).getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Enter both the latitude and the longitude, or leave both empty.").first()).toBeVisible({ timeout: 30_000 });
  expect(await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { latitude: true, longitude: true } })).toEqual({ latitude: 51.5072, longitude: -0.1276 });
  await context.close();
});

/** The files of a .pkpass (a ZIP), for reading pass.json. */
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

test("live updates: stable Google ids and the PassKit web service, voiding a pass that is no longer valid", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await prisma.instanceSetting.update({ where: { id: "global" }, data: { [LIVE_COLUMN]: true } });
  const passTypeId = (await prisma.instanceSetting.findUniqueOrThrow({ where: { id: "global" } })).appleWalletPassTypeId!;
  const serial = `ticket-${confirmedId}`;

  // A live Google save link names the ticket by a stable id and records the pass.
  const save = await page.request.get(`/api/ticket/${confirmedToken}/wallet/google`, { maxRedirects: 0 });
  expect(save.status()).toBe(303);
  const jwt = save.headers().location!.split("/save/")[1]!;
  const payload = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as { payload: { eventTicketObjects: Array<{ id: string; state: string }> } };
  expect(payload.payload.eventTicketObjects[0]).toMatchObject({ id: `3388000000012345678.yuyu-live-ticket-${confirmedId}`, state: "ACTIVE" });
  const row = await prisma.walletPass.findUniqueOrThrow({ where: { serialNumber: serial } });
  expect(row.googleIssued).toBe(true);

  // This server has no public https address, so Apple downloads stay static;
  // give the recorded pass a token the way an https instance would.
  const token = randomBytes(32).toString("base64url");
  await prisma.walletPassToken.create({ data: { walletPassId: row.id, tokenHash: createHash("sha256").update(token).digest("hex") } });
  const service = `/api/wallet/apple/v1`;
  const device = `e2edevice${suffix}`;
  const authorization = { authorization: `ApplePass ${token}` };

  const register = () => page.request.post(`${service}/devices/${device}/registrations/${passTypeId}/${serial}`, { headers: authorization, data: { pushToken: "ab".repeat(32) } });
  expect((await register()).status()).toBe(201);
  expect((await register()).status()).toBe(200);
  const wrong = await page.request.post(`${service}/devices/${device}/registrations/${passTypeId}/${serial}`, { headers: { authorization: `ApplePass ${randomBytes(32).toString("base64url")}` }, data: { pushToken: "ab".repeat(32) } });
  expect(wrong.status()).toBe(401);

  const listed = await page.request.get(`${service}/devices/${device}/registrations/${passTypeId}`);
  expect(listed.status()).toBe(200);
  expect(listed.headers()["cache-control"]).toContain("no-store");
  expect(await listed.json()).toMatchObject({ serialNumbers: [serial] });

  const latest = await page.request.get(`${service}/passes/${passTypeId}/${serial}`, { headers: authorization });
  expect(latest.status()).toBe(200);
  expect(latest.headers()["content-type"]).toBe("application/vnd.apple.pkpass");
  const lastModified = latest.headers()["last-modified"]!;
  const active = JSON.parse(unzip(await latest.body()).get("pass.json")!.toString()) as { barcodes?: Array<{ message: string }>; voided?: boolean };
  // The barcode holds the check-in code, never the ticket token in the save link.
  expect(active.barcodes?.[0]?.message).toBe(confirmedScanCode);
  expect(active.voided).toBeUndefined();
  expect((await page.request.get(`${service}/passes/${passTypeId}/${serial}`, { headers: { ...authorization, "if-modified-since": lastModified } })).status()).toBe(304);
  expect((await page.request.get(`${service}/passes/${passTypeId}/${serial}`)).status()).toBe(401);

  // The in-process worker must not call Apple or Google from a test run:
  // drop the device and the Google mark before anything changes.
  expect((await page.request.delete(`${service}/devices/${device}/registrations/${passTypeId}/${serial}`, { headers: authorization })).status()).toBe(200);
  await prisma.walletPass.update({ where: { id: row.id }, data: { googleIssued: false } });

  // No longer confirmed: the device gets a voided pass without the QR code.
  await prisma.rSVP.update({ where: { id: confirmedId }, data: { status: RsvpStatus.WAITLISTED } });
  const changed = await page.request.get(`${service}/passes/${passTypeId}/${serial}`, { headers: { ...authorization, "if-modified-since": lastModified } });
  expect(changed.status()).toBe(200);
  const voided = JSON.parse(unzip(await changed.body()).get("pass.json")!.toString()) as { barcodes?: unknown; voided?: boolean };
  expect(voided.voided).toBe(true);
  expect(voided.barcodes).toBeUndefined();

  expect((await page.request.post(`${service}/log`, { data: { logs: ["example"] } })).status()).toBe(200);
  await prisma.instanceSetting.update({ where: { id: "global" }, data: { [LIVE_COLUMN]: false } });
  await prisma.walletPass.deleteMany({ where: { id: row.id } });
  await context.close();
});
