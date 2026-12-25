import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"): a CHECK_IN
 * co-organiser opens Print badges from the desk, filters, prints a run on A4
 * sheets in a print window, sees the run in the history and the "Not printed
 * yet" filter empty; a member without check-in access gets a 404.
 */

test.describe.configure({ mode: "serial", timeout: 180_000 });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `bulk-badges-${suffix}`;
const password = "bulk-badges-browser-password";
const checkerEmail = `bulk-checker-${suffix}@example.test`;
const memberEmail = `bulk-member-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
const userIds: string[] = [];
let ipCounter = 10;

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.107.${ipCounter++}` });
  // Print windows open the browser's print dialog; record the call instead.
  await context.addInitScript(() => {
    window.print = () => {
      (window as unknown as { __printed?: number }).__printed = ((window as unknown as { __printed?: number }).__printed ?? 0) + 1;
    };
  });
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

async function choose(page: Page, label: string, option: string) {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Bulk badges ${suffix}`, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({
    data: {
      organisationId,
      title: `Badge sprint ${suffix}`,
      slug: `badge-sprint-${suffix}`,
      startDateTime: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      endDateTime: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000 + 5 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  })).id;
  const passwordHash = await bcrypt.hash(password, 12);
  const checker = await prisma.user.create({ data: { email: checkerEmail, name: "Bulk checker", passwordHash, emailVerified: new Date() } });
  const member = await prisma.user.create({ data: { email: memberEmail, name: "Bulk member", passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.MEMBER } } } });
  userIds.push(checker.id, member.id);
  await prisma.eventCollaborator.create({ data: { eventId, userId: checker.id, permissions: [EventPermission.CHECK_IN] } });
  const guests: Array<{ name: string; isCrew?: boolean; status?: RsvpStatus }> = [
    { name: "Asha Verma" },
    { name: "Bruno Costa" },
    { name: "Chen Wei", isCrew: true },
    { name: "Dana Waits", status: RsvpStatus.WAITLISTED },
  ];
  for (const [index, guest] of guests.entries()) {
    await prisma.rSVP.create({
      data: {
        eventId,
        guestName: guest.name,
        guestEmail: `guest-${index}-${suffix}@example.test`,
        attendeeKey: `guest:guest-${index}-${suffix}@example.test`,
        isCrew: guest.isCrew ?? false,
        status: guest.status ?? RsvpStatus.CONFIRMED,
      },
    });
  }
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

test("a check-in co-organiser prints a filtered run of badges on A4 sheets", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, checkerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  const link = page.getByRole("link", { name: "Print badges in bulk" });
  await hydrated(link);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}/event/${eventId}/check-in/badges$`));
  await expect(page.getByRole("heading", { name: "Print badges", level: 2 })).toBeVisible();
  await expect(page.getByText("3 people match.")).toBeVisible();
  const table = page.getByRole("region", { name: "Badges in print order", exact: true }).getByRole("table");
  await expect(table.getByRole("row")).toHaveCount(4);
  // The page lists names: no guest's email reaches it when they gave a name.
  await expect(page.locator("body")).not.toContainText(`guest-0-${suffix}`);

  const crew = page.getByLabel("Crew", { exact: true });
  await hydrated(crew);
  await choose(page, "Crew", "Guests only");
  await expect(page).toHaveURL(/crew=guests/);
  await expect(page.getByText("2 people match.")).toBeVisible();
  await expect(table.getByRole("cell", { name: "Chen Wei" })).toHaveCount(0);

  await page.getByRole("radio", { name: /A4 sheets/ }).click();
  await page.getByRole("button", { name: "Print 2 badges" }).click();
  const batches = page.getByTestId("badge-print-batches");
  await expect(batches).toContainText("Print run ready: 2 badges on A4 sheets.");

  const popupPromise = page.waitForEvent("popup");
  await batches.getByRole("button", { name: "Print badges 1–2" }).click();
  const popup = await popupPromise;
  await expect(popup.locator(".slot")).toHaveCount(2);
  await expect(popup.locator("section.page")).toHaveCount(1);
  await expect(popup.locator(".crop").first()).toBeAttached();
  // Last-name order: Costa, then Verma.
  await expect(popup.locator(".name")).toHaveText(["Bruno Costa", "Asha Verma"]);
  // The default A6 badge fits twice on a landscape A4 sheet.
  expect(await popup.content()).toContain("@page { size: 297mm 210mm; margin: 0; }");
  await expect.poll(() => popup.evaluate(() => (window as unknown as { __printed?: number }).__printed ?? 0)).toBe(1);
  await expect(batches.getByRole("button", { name: "Print badges 1–2" })).toBeEnabled();

  const run = await prisma.badgePrint.findFirstOrThrow({ where: { eventId }, include: { items: true } });
  expect(run).toMatchObject({ badgeCount: 2, layout: "a4", sort: "lastName" });
  expect(await prisma.auditEvent.count({ where: { action: "BADGES_PRINTED", targetId: run.id } })).toBe(1);

  // The run is in the history, and nobody matching is left unprinted.
  await expect(page.getByRole("region", { name: "Print run history", exact: true }).getByRole("cell", { name: "You", exact: true })).toBeVisible();
  await choose(page, "Printed before", "Not printed yet (new since the last run)");
  await expect(page).toHaveURL(/printed=notPrinted/);
  await expect(page.getByText("0 people match.")).toBeVisible();
  await expect(page.getByRole("button", { name: "No badges to print" })).toBeDisabled();
  await context.close();
});

test("a member without check-in access cannot open Print badges", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, memberEmail);
  const response = await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in/badges`);
  expect(response?.status()).toBe(404);
  await context.close();
});
