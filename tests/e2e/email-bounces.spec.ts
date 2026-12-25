import crypto, { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import * as OTPAuth from "otpauth";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * Bounce handling in the browser (docs/EMAIL_BOUNCES.md). End-to-end runs
 * have no SMTP server, so the bounces the worker would record are written to
 * the database here (the worker itself is covered by
 * tests/integration/email-bounces.db.test.ts):
 * - an organiser sees "Email bouncing" on the guest whose address bounced,
 *   and "1 bounced" on the email that bounced, and nothing about why;
 * - a super-admin types the address on the Email page, sees the hard bounce,
 *   removes it, and saves an alert threshold.
 * The email key is computed from its documented derivation (HMAC-SHA256
 * under the HKDF subkey "yuyu-email-key-v1" of MFA_ENCRYPTION_KEY), which
 * also pins it: stored suppressions must keep matching.
 */
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const rootKey = process.env.MFA_ENCRYPTION_KEY ?? "";
const superAdminEmail = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase() ?? "";
const orgSlug = `bounces-${suffix}`;
const password = "email-bounces-e2e-password";
const ownerEmail = `bounces-owner-${suffix}@example.test`;
const deadAddress = `bounces-dead-${suffix}@example.test`;
const fineAddress = `bounces-fine-${suffix}@example.test`;
const secret = new OTPAuth.Secret({ size: 20 });
const totp = new OTPAuth.TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 });
let organisationId = "";
let eventId = "";
let ownerId = "";
let adminId = "";
let createdAdmin = false;
let previousThresholds: { bounceAlertBasisPoints: number | null; complaintAlertBasisPoints: number | null } | null = null;
let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.47.${(ipCounter++ % 240) + 10}` });

function emailKey(address: string) {
  const subkey = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rootKey, "base64"), Buffer.alloc(0), "yuyu-email-key-v1", 32));
  return crypto.createHmac("sha256", subkey).update(address.trim().normalize("NFC").toLowerCase(), "utf8").digest("base64url");
}

function encryptMfaSecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(rootKey, "base64"), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders(clientAddress());
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to key suppressions");
  organisationId = (await prisma.organisation.create({ data: { name: `Bounces ${suffix}`, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({
    data: { organisationId, title: `Bounces ${suffix}`, slug: `bounces-event-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00.000Z"), endDateTime: new Date("2035-01-01T12:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
  for (const [name, guestEmail] of [["Dee Bounce", deadAddress], ["Finn Fine", fineAddress]] as const) {
    await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${guestEmail}`, guestName: name, guestEmail, status: RsvpStatus.CONFIRMED } });
  }
  ownerId = (await prisma.user.create({
    data: { email: ownerEmail, name: "Bounces Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
  })).id;
  // What the worker records when the mail server refuses the address with 550 5.1.1.
  await prisma.emailSuppression.create({ data: { emailKey: emailKey(deadAddress), reason: "HARD_BOUNCE", source: "SMTP" } });
  await prisma.eventBroadcast.create({
    data: { eventId, createdByUserId: ownerId, statuses: [RsvpStatus.CONFIRMED], subject: `Doors ${suffix.slice(0, 6)}`, body: "<p>Hello</p>", recipientCount: 2, deliveredCount: 1, failedCount: 0, skippedCount: 0, bouncedCount: 1 },
  });

  if (superAdminEmail) {
    previousThresholds = await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { bounceAlertBasisPoints: true, complaintAlertBasisPoints: true } });
    const data = { name: "Bounces admin", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), mfaSecretEncrypted: encryptMfaSecret(secret.base32), mfaEnabledAt: new Date() };
    const existing = await prisma.user.findUnique({ where: { email: superAdminEmail }, select: { id: true } });
    if (existing) {
      adminId = existing.id;
      await prisma.user.update({ where: { id: adminId }, data: { ...data, sessionVersion: { increment: 1 } } });
    } else {
      adminId = (await prisma.user.create({ data: { email: superAdminEmail, ...data } })).id;
      createdAdmin = true;
    }
  }
});

test.afterAll(async () => {
  if (rootKey) await prisma.emailSuppression.deleteMany({ where: { emailKey: { in: [emailKey(deadAddress), emailKey(fineAddress)] } } });
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  if (superAdminEmail) {
    if (previousThresholds) await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: previousThresholds });
    else await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: { bounceAlertBasisPoints: null, complaintAlertBasisPoints: null } });
    if (adminId) {
      await prisma.verificationToken.deleteMany({ where: { identifier: `mfa:${adminId}` } });
      if (createdAdmin) await prisma.user.deleteMany({ where: { id: adminId } });
      else await prisma.user.update({ where: { id: adminId }, data: { mfaSecretEncrypted: null, mfaEnabledAt: null, sessionVersion: { increment: 1 } } });
    }
  }
  await prisma.$disconnect();
});

async function signInAsOwner(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  const email = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(email);
  await email.fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 60_000 });
}

async function signInAsSuperAdmin(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const email = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(email);
  await email.fill(superAdminEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const code = page.getByRole("textbox", { name: /Authenticator or recovery code/ });
  await expect(code).toBeVisible({ timeout: 60_000 });
  await code.fill(totp.generate());
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);
  await page.goto("/super-admin-mfa");
  const stepUp = page.getByRole("textbox", { name: /Six-digit authenticator code/ });
  await hydrated(stepUp);
  await stepUp.fill(totp.generate({ timestamp: Date.now() + 30_000 }));
  await page.getByRole("button", { name: /Verify/ }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/super-admin") && !url.pathname.startsWith("/super-admin-mfa"), { timeout: 60_000 });
}

test("an organiser sees which guest's email bounces, and how many of an email bounced", async ({ browser }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to key suppressions");
  const context = await newContext(browser);
  const page = await context.newPage();
  await signInAsOwner(page);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=guests&sub=people`);
  const dead = page.getByRole("listitem").filter({ hasText: "Dee Bounce" });
  const fine = page.getByRole("listitem").filter({ hasText: "Finn Fine" });
  await expect(dead).toBeVisible({ timeout: 60_000 });
  await expect(dead.getByText("Email bouncing")).toBeVisible();
  await expect(fine).toBeVisible();
  await expect(fine.getByText("Email bouncing")).toHaveCount(0);
  // Never why: no status code, reason or server reply reaches the organiser.
  await expect(page.locator("body")).not.toContainText(/5\.1\.1|HARD_BOUNCE|Hard bounce/);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=emails`);
  const row = page.getByRole("region", { name: "Sent before" }).getByRole("listitem").filter({ hasText: `Doors ${suffix.slice(0, 6)}` });
  await expect(row).toContainText("1 delivered · 1 bounced", { timeout: 60_000 });
  await expect(row).toContainText("Bounced: the address does not exist or no longer takes mail.");
  await context.close();
});

test("a super-admin looks an address up, removes its hard bounce, and sets an alert threshold", async ({ browser }) => {
  test.skip(!rootKey || !superAdminEmail, "MFA_ENCRYPTION_KEY and SUPER_ADMIN_EMAIL are needed");
  const errors: string[] = [];
  const context = await newContext(browser);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await signInAsSuperAdmin(page);

  await page.goto("/super-admin/email");
  await expect(page.getByRole("heading", { name: "Bounces and complaints" })).toBeVisible({ timeout: 60_000 });
  // Addresses are never listed: neither guest's address is on the page before a lookup.
  await expect(page.locator("body")).not.toContainText(deadAddress);

  const field = page.getByRole("textbox", { name: "Email address" });
  await hydrated(field);
  await field.fill(deadAddress.toUpperCase());
  await page.getByRole("button", { name: "Look up" }).click();
  const results = page.getByRole("region", { name: "1 suppression for this address" });
  await expect(results).toBeVisible({ timeout: 30_000 });
  await expect(results.getByRole("table")).toContainText("Hard bounce");
  await expect(results.getByRole("table")).toContainText("Mail server, while sending");
  await expect(page).not.toHaveURL(/example\.test/);

  await results.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Suppression removed. Email to this address resumes.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("region", { name: "Nothing recorded for this address" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => prisma.emailSuppression.count({ where: { emailKey: emailKey(deadAddress) } })).toBe(0);
  const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "EMAIL_SUPPRESSION_REMOVED", actorUserId: adminId }, orderBy: { createdAt: "desc" }, select: { metadata: true } });
  expect(JSON.stringify(audit)).not.toContain("example.test");

  const bounceRate = page.getByRole("textbox", { name: "Bounce rate (%)" });
  await hydrated(bounceRate);
  await bounceRate.fill("2.5");
  await page.getByRole("button", { name: "Save thresholds" }).click();
  await expect(page.getByText("Alert thresholds saved.")).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { bounceAlertBasisPoints: true } }))?.bounceAlertBasisPoints).toBe(250);
  expect(errors).toEqual([]);
  await context.close();
});
