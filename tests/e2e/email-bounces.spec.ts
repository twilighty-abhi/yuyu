import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * Bounce handling in the browser (docs/EMAIL_BOUNCES.md). End-to-end runs
 * have no SMTP server, so the bounce the worker would record is written to
 * the database here (the worker itself is covered by
 * tests/integration/email-bounces.db.test.ts): an organiser sees "Email
 * bouncing" on the guest whose address bounced, and "1 bounced" on the email
 * that bounced, and nothing about why. The super-admin Email page's actions
 * are covered by tests/unit/email-suppression-actions.test.ts and the
 * integration test, because the one super-admin account of an e2e run
 * belongs to legal-pages.spec.ts.
 * The email key is computed from its documented derivation (HMAC-SHA256
 * under the HKDF subkey "yuyu-email-key-v1" of MFA_ENCRYPTION_KEY), which
 * also pins it: stored suppressions must keep matching.
 */
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const rootKey = process.env.MFA_ENCRYPTION_KEY ?? "";
const orgSlug = `bounces-${suffix}`;
const password = "email-bounces-e2e-password";
const ownerEmail = `bounces-owner-${suffix}@example.test`;
const deadAddress = `bounces-dead-${suffix}@example.test`;
const fineAddress = `bounces-fine-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
let ownerId = "";
let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.47.${(ipCounter++ % 240) + 10}` });

function emailKey(address: string) {
  const subkey = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rootKey, "base64"), Buffer.alloc(0), "yuyu-email-key-v1", 32));
  return crypto.createHmac("sha256", subkey).update(address.trim().normalize("NFC").toLowerCase(), "utf8").digest("base64url");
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
});

test.afterAll(async () => {
  if (rootKey) await prisma.emailSuppression.deleteMany({ where: { emailKey: { in: [emailKey(deadAddress), emailKey(fineAddress)] } } });
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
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
