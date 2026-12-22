import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";

// Separate check-in for each day (docs/DAILY_CHECK_IN.md), at the signed-in
// desk: a pass holder of an event group is checked in on Day 1 with the day
// picker, then again on Day 2; undoing Day 2 leaves Day 1 and the first
// entry time intact.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const ownerEmail = `daily-owner-${suffix}@example.test`;
const password = "daily-e2e-password";
const orgSlug = `daily-e2e-${suffix}`;
const guestName = `Rowan Daily ${suffix}`;

let ownerId = "";
let organisationId = "";
let eventId = "";
let rsvpId = "";
let scanCode = "";
let ipCounter = 10;

async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext(options);
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.103.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signIn(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.request.get("/api/auth/session");
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    const emailInput = page.getByRole("textbox", { name: /^Email/ });
    await hydrated(emailInput);
    await emailInput.fill(ownerEmail);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Invalid email or password" });
    await expect.poll(async () => !new URL(page.url()).pathname.startsWith("/login") || (await failed.count()) > 0, { timeout: 60_000 }).toBe(true);
    if (!new URL(page.url()).pathname.startsWith("/login")) return;
    if (attempt === 3) throw new Error("Owner sign-in failed three times");
  }
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
let ownerSession: StorageState | undefined;

async function ownerPage(browser: Browser) {
  if (!ownerSession) {
    const signInContext = await newContext(browser);
    await signIn(await signInContext.newPage());
    ownerSession = await signInContext.storageState();
    await signInContext.close();
  }
  const context = await newContext(browser, { storageState: ownerSession });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, page, errors };
}

const dayRows = () => prisma.rsvpDayCheckIn.findMany({ where: { rsvpId }, orderBy: { day: "asc" }, select: { day: true, checkedInAt: true } });

async function pickDay(page: Page, number: number) {
  const picker = page.getByRole("combobox", { name: "Event day" });
  await hydrated(picker);
  await picker.click();
  await page.getByRole("option", { name: new RegExp(`^Day ${number} ·`) }).click();
  await expect(page.getByRole("combobox", { name: "Event day" })).toContainText(`Day ${number} ·`);
}

async function checkInByCode(page: Page) {
  const code = page.getByRole("textbox", { name: "URL or code" });
  await hydrated(code);
  await code.fill(scanCode);
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByRole("dialog", { name: "Confirm check-in" }).getByRole("button", { name: "Confirm" }).click();
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({
    data: { email: ownerEmail, name: "Daily Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() },
  });
  ownerId = owner.id;
  const organisation = await prisma.organisation.create({
    data: { name: `Daily ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } },
  });
  organisationId = organisation.id;
  // Running from yesterday to tomorrow gives at least three event days, so
  // Day 1 and Day 2 both exist whatever the time of day the test runs.
  const start = new Date(Date.now() - 30 * 60 * 60 * 1000);
  const end = new Date(Date.now() + 30 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: `Science weekend ${suffix}`, slug: `weekend-${suffix}`, startDateTime: start, endDateTime: end, timezone: "UTC" },
  });
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Weekend entry ${suffix}`,
      slug: `entry-${suffix}`,
      startDateTime: start,
      endDateTime: end,
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      dailyCheckIn: true,
      eventGroupId: group.id,
      groupRole: EventGroupRole.MAIN_ENTRY,
      page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group.id, contactName: guestName, contactEmail: `daily-guest-${suffix}@example.test`, manageTokenHash: randomBytes(32).toString("hex") },
  });
  scanCode = `yyp_${randomBytes(20).toString("base64url")}`;
  const pass = await prisma.pass.create({
    data: { bookingId: booking.id, eventGroupId: group.id, name: guestName, scanCode, viewToken: randomBytes(32).toString("base64url") },
  });
  const rsvp = await prisma.rSVP.create({
    data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: booking.contactEmail, guestName, status: RsvpStatus.CONFIRMED },
  });
  rsvpId = rsvp.id;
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

test("a pass holder checks in on Day 1 and Day 2; undoing Day 2 keeps Day 1", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  await expect(page.getByRole("heading", { name: "Checking in for" })).toBeVisible();

  // Day 1.
  await pickDay(page, 1);
  await checkInByCode(page);
  const result = page.locator("section[role=status]").filter({ hasText: guestName });
  await expect(result).toContainText(/Checked in · Day 1 ·/);
  await expect.poll(async () => (await dayRows()).length).toBe(1);
  const [dayOne] = await dayRows();

  // A second scan on Day 1 is "already", and writes nothing.
  await page.getByRole("button", { name: "Next guest" }).click();
  await checkInByCode(page);
  await expect(result).toContainText(/Already checked in · Day 1 ·/);
  expect(await dayRows()).toHaveLength(1);

  // Day 2 checks in again.
  await page.getByRole("button", { name: "Next guest" }).click();
  await pickDay(page, 2);
  await checkInByCode(page);
  await expect(result).toContainText(/Checked in · Day 2 ·/);
  await expect.poll(async () => (await dayRows()).length).toBe(2);

  // Undo Day 2 from Recent check-ins: Day 1 and the first entry time stay.
  await page.getByRole("region", { name: "Recent check-ins" }).getByRole("button", { name: `Undo check-in for ${guestName}` }).click();
  await expect.poll(async () => (await dayRows()).map((row) => row.day.toISOString())).toEqual([dayOne!.day.toISOString()]);
  const registration = await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvpId } });
  expect(registration.checkedInAt?.toISOString()).toBe(dayOne!.checkedInAt.toISOString());

  expect(errors).toEqual([]);
  await context.close();
});
