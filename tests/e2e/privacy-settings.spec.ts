import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// Privacy (task 3C): the built-in privacy page, and an owner removing
// guardian details and answers from an ended event group while attendance
// stays (docs/EVENT_GROUPS.md#removing-personal-details).
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const ownerEmail = `privacy-owner-${suffix}@example.test`;
const password = "privacy-e2e-password";
const orgSlug = `privacy-e2e-${suffix}`;
const groupTitle = `Family science day ${suffix}`;

let ownerId = "";
let organisationId = "";
let groupId = "";
let eventId = "";
let ipCounter = 10;

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.103.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({
    data: { email: ownerEmail, name: "Privacy Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() },
  });
  ownerId = owner.id;
  const organisation = await prisma.organisation.create({
    data: { name: `Privacy ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } },
  });
  organisationId = organisation.id;
  const group = await prisma.eventGroup.create({
    data: {
      organisationId,
      title: groupTitle,
      slug: `family-science-${suffix}`,
      startDateTime: new Date("2024-05-01T08:00:00.000Z"),
      endDateTime: new Date("2024-05-01T18:00:00.000Z"),
      timezone: "UTC",
      isPublished: true,
      collectMinorDetails: true,
    },
  });
  groupId = group.id;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Gate ${suffix}`,
      slug: `gate-${suffix}`,
      startDateTime: new Date("2024-05-01T09:00:00.000Z"),
      endDateTime: new Date("2024-05-01T17:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      eventGroupId: groupId,
      groupRole: EventGroupRole.MAIN_ENTRY,
      page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  const field = await prisma.eventGroupField.create({ data: { groupId, key: "needs", label: "Access needs", type: RegistrationFieldType.TEXT } });
  const booking = await prisma.passBooking.create({
    data: {
      eventGroupId: groupId,
      contactName: "Pat Parent",
      contactEmail: `contact-${suffix}@example.test`,
      manageTokenHash: randomBytes(32).toString("hex"),
      guardianConsentAt: new Date("2024-04-01T10:00:00.000Z"),
      consentTextVersion: "2026-12-1",
    },
  });
  const pass = await prisma.pass.create({
    data: {
      bookingId: booking.id,
      eventGroupId: groupId,
      name: "Kim Child",
      isMinor: true,
      guardianName: "Grace Guardian",
      guardianPhone: "+447700900123",
      scanCode: `yyp_${randomBytes(20).toString("base64url")}`,
      viewToken: randomBytes(32).toString("base64url"),
      answers: { create: [{ bookingId: booking.id, fieldId: field.id, valueText: "Step-free access" }] },
    },
  });
  await prisma.rSVP.create({
    data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: booking.contactEmail, guestName: pass.name, status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2024-05-01T09:30:00.000Z") },
  });
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("1. the privacy page shows the built-in policy", async ({ browser }) => {
  const settings = await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { privacyOperatorName: true, privacyContactEmail: true, privacyChildrenEnabled: true } }).catch(() => null);
  test.skip(Boolean(settings?.privacyOperatorName || settings?.privacyContactEmail || settings?.privacyChildrenEnabled), "This database has saved privacy settings.");
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { name: "Children" })).toBeVisible();
  await expect(page.getByText("Yuyu is not designed for children.")).toBeVisible();
  await expect(page.getByText("Last updated 24 December 2026")).toBeVisible();
  await context.close();
});

test("2. an owner removes personal details from an ended group, keeping attendance", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const emailInput = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(emailInput);
  await emailInput.fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);

  await page.goto(`/dashboard/${orgSlug}/groups/${groupId}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  const remove = page.getByRole("button", { name: "Remove personal details" });
  await hydrated(remove);
  await expect(remove).toBeEnabled();
  await remove.click();
  const dialog = page.getByRole("alertdialog", { name: "Remove personal details?" });
  await expect(dialog).toContainText("can't be undone");
  await dialog.getByRole("button", { name: "Remove details" }).click();
  await expect(page.getByText(/Removed 1 person's minor and guardian details, 1 guardian consent record, 1 answer\./).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Remove personal details" })).toBeDisabled({ timeout: 30_000 });

  const pass = await prisma.pass.findFirstOrThrow({ where: { eventGroupId: groupId } });
  expect(pass).toMatchObject({ name: "Kim Child", isMinor: false, guardianName: null, guardianPhone: null });
  expect(await prisma.passAnswer.count({ where: { booking: { eventGroupId: groupId } } })).toBe(0);
  expect(await prisma.passBooking.findFirstOrThrow({ where: { eventGroupId: groupId } })).toMatchObject({ guardianConsentAt: null, consentTextVersion: null });
  expect(await prisma.rSVP.count({ where: { eventId, checkedInAt: { not: null } } })).toBe(1);
  expect(errors).toEqual([]);
  await context.close();
});
