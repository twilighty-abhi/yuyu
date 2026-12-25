import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, type Prisma } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * Shared badge designs (docs/FEATURES.md, "Badge printing"): an owner saves a
 * design for all desks; a CHECK_IN co-organiser's fresh browser opens with it,
 * gets "Use theirs" when someone saved first, and the PIN door station prints
 * with it but cannot save. A design kept only in a browser is offered for
 * saving, and "Not now" keeps it private.
 */

test.describe.configure({ mode: "serial", timeout: 180_000 });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `badge-designs-${suffix}`;
const eventSlug = `badge-day-${suffix}`;
const password = "badge-designs-browser-password";
const ownerEmail = `badges-owner-${suffix}@example.test`;
const checkerEmail = `badges-checker-${suffix}@example.test`;
const PIN = "27182818";
let organisationId = "";
let eventId = "";
let offerEventId = "";
const userIds: string[] = [];
let ipCounter = 10;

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

async function signIn(page: Page, email: string) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

/** Open the badge designer from the desk (ID card printing on, then Set up cards). */
async function openDesigner(page: Page) {
  const toggle = page.getByRole("switch", { name: "ID card printing" });
  await hydrated(toggle);
  await toggle.click();
  await page.getByRole("button", { name: "Set up cards" }).click();
  const designer = page.getByRole("dialog", { name: "Badge designer" });
  await expect(designer).toBeVisible();
  return designer;
}

const eventData = (title: string, slug: string, extra: Partial<Prisma.EventUncheckedCreateInput> = {}): Prisma.EventUncheckedCreateInput => ({
  organisationId,
  title,
  slug,
  startDateTime: new Date(Date.now() - 60 * 60 * 1000),
  endDateTime: new Date(Date.now() + 5 * 60 * 60 * 1000),
  timezone: "UTC",
  status: EventStatus.PUBLISHED,
  privacyType: EventPrivacyType.PUBLIC,
  page: { create: { isPublished: true } },
  ...extra,
});

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Badge designs ${suffix}`, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({ data: eventData(`Badge day ${suffix}`, eventSlug, { checkInStationPinHash: await bcrypt.hash(PIN, 10) }) })).id;
  offerEventId = (await prisma.event.create({ data: eventData(`Offer day ${suffix}`, `offer-day-${suffix}`) })).id;
  const passwordHash = await bcrypt.hash(password, 12);
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Badge owner", passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } } });
  const checker = await prisma.user.create({ data: { email: checkerEmail, name: "Badge checker", passwordHash, emailVerified: new Date() } });
  userIds.push(owner.id, checker.id);
  await prisma.eventCollaborator.create({ data: { eventId, userId: checker.id, permissions: [EventPermission.CHECK_IN] } });
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

test("an owner saves the badge design for all desks", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, ownerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  const designer = await openDesigner(page);
  await expect(designer.getByTestId("badge-design-status")).toContainText("Saved on this device only");
  // The default design is not worth offering.
  await expect(designer.getByText("Share this badge design with every desk?")).toHaveCount(0);

  await designer.getByLabel("Heading", { exact: true }).fill("Welcome, makers");
  await designer.getByRole("button", { name: "Save for all desks" }).click();
  await expect(designer.getByRole("status").filter({ hasText: "Every check-in desk now prints this design." })).toBeVisible();
  await expect(designer.getByTestId("badge-design-status")).toContainText("Shared design");
  await expect(designer.getByRole("button", { name: "Save for all desks" })).toHaveCount(0);

  const row = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId } });
  expect(row.version).toBe(1);
  expect((row.design as { heading?: string }).heading).toBe("Welcome, makers");
  await expect.poll(() => prisma.auditEvent.count({ where: { action: "BADGE_DESIGN_SAVED", targetId: row.id } })).toBe(1);

  // Changing it again marks this desk as changed until it is saved or dropped.
  await designer.getByLabel("Heading", { exact: true }).fill("Welcome, everyone");
  await expect(designer.getByTestId("badge-design-status")).toContainText("Changed on this device");
  await designer.getByRole("button", { name: "Use shared design" }).click();
  await expect(designer.getByLabel("Heading", { exact: true })).toHaveValue("Welcome, makers");
  await expect(designer.getByTestId("badge-design-status")).toContainText("Shared design");
  await context.close();
});

test("a check-in co-organiser's fresh desk opens with the shared design and resolves a conflict", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, checkerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  const designer = await openDesigner(page);
  await expect(designer.getByLabel("Heading", { exact: true })).toHaveValue("Welcome, makers");
  await expect(designer.getByTestId("badge-design-status")).toContainText("Shared design");

  // Someone else saves version 2 while this desk is editing.
  await designer.getByPlaceholder("ATTENDEE").fill("CREW");
  const row = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId } });
  await prisma.eventBadgeDesign.update({ where: { id: row.id }, data: { version: 2, design: { ...(row.design as Prisma.JsonObject), heading: "Saved elsewhere" } } });

  await designer.getByRole("button", { name: "Save for all desks" }).click();
  const conflict = designer.getByRole("alert").filter({ hasText: "Someone else saved the shared design while you were editing." });
  await expect(conflict).toBeVisible();
  await conflict.getByRole("button", { name: "Use theirs" }).click();
  await expect(designer.getByLabel("Heading", { exact: true })).toHaveValue("Saved elsewhere");
  await expect(designer.getByPlaceholder("ATTENDEE")).toHaveValue("ATTENDEE");
  await expect(designer.getByTestId("badge-design-status")).toContainText("Shared design");
  expect((await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId } })).version).toBe(2);
  await context.close();
});

test("the door station prints with the shared design and cannot save it", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(`/${orgSlug}/${eventSlug}/check-in`);
  const pinInput = page.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await page.getByRole("button", { name: "Open check-in" }).click();
  await expect(page.getByRole("heading", { name: `Badge day ${suffix}` })).toBeVisible({ timeout: 60_000 });

  const designer = await openDesigner(page);
  await expect(designer.getByLabel("Heading", { exact: true })).toHaveValue("Saved elsewhere");
  await designer.getByLabel("Heading", { exact: true }).fill("Station only");
  await expect(designer.getByTestId("badge-design-status")).toContainText("Changed on this device only");
  await expect(designer.getByRole("button", { name: "Save for all desks" })).toHaveCount(0);
  expect((await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId } })).version).toBe(2);
  await context.close();
});

test("a design kept only in this browser is offered for saving, and Not now keeps it private", async ({ browser }) => {
  const context = await newContext(browser);
  // A design this browser saved before sharing existed (the designer's own storage).
  await context.addInitScript(([id]) => {
    window.localStorage.setItem(`yuyu:checkin:id-card:${id}`, JSON.stringify({ heading: "From this laptop", template: "minimal" }));
  }, [offerEventId]);
  const page = await context.newPage();
  await signIn(page, ownerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${offerEventId}/check-in`);
  const designer = await openDesigner(page);
  await expect(designer.getByLabel("Heading", { exact: true })).toHaveValue("From this laptop");
  const offer = designer.getByText("Share this badge design with every desk?");
  await expect(offer).toBeVisible();
  await designer.getByRole("button", { name: "Not now" }).click();
  await expect(offer).toHaveCount(0);
  await expect(designer.getByTestId("badge-design-status")).toContainText("Saved on this device only");
  expect(await prisma.eventBadgeDesign.count({ where: { eventId: offerEventId } })).toBe(0);

  // The choice sticks on this device.
  await page.reload();
  const again = await openDesigner(page);
  await expect(again.getByLabel("Heading", { exact: true })).toHaveValue("From this laptop");
  await expect(again.getByText("Share this badge design with every desk?")).toHaveCount(0);
  await context.close();
});
