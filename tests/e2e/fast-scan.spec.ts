import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, PrismaClient } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// Fast scan mode (docs/EVENT_GROUPS.md, "Fast scan mode") on the PIN door
// station: with the per-device switch on, each code is checked in (or added as
// a walk-in) without a confirm step, the result names the outcome, the live
// count moves, the same code is ignored for a moment, and Undo frees the place.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `fastscan-e2e-${suffix}`;
const eventSlug = `fast-lab-${suffix}`;
const PIN = "48151623";
const CAPACITY = 3;

let organisationId = "";
let eventId = "";
const passes: Array<{ name: string; scanCode: string }> = [];
let ipCounter = 20;

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.105.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Fast scan ${suffix}`, slug: orgSlug } });
  organisationId = organisation.id;
  const start = new Date(Date.now() - 60 * 60 * 1000);
  const end = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: `Family science day ${suffix}`, slug: `science-${suffix}`, startDateTime: start, endDateTime: end, timezone: "UTC", isPublished: true },
  });
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Fast lab ${suffix}`,
      slug: eventSlug,
      startDateTime: start,
      endDateTime: end,
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: CAPACITY,
      eventGroupId: group.id,
      groupRole: EventGroupRole.ACTIVITY,
      entryMode: EventEntryMode.WALK_IN,
      stationCanAdmitWalkIns: true,
      checkInStationPinHash: await bcrypt.hash(PIN, 10),
      page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  for (let index = 1; index <= CAPACITY + 1; index += 1) {
    const name = `Visitor ${index} ${suffix}`;
    const booking = await prisma.passBooking.create({
      data: { eventGroupId: group.id, contactName: name, contactEmail: `fastscan-${index}-${suffix}@example.test`, manageTokenHash: randomBytes(32).toString("hex") },
    });
    const scanCode = `yyp_${randomBytes(20).toString("base64url")}`;
    await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name, scanCode, viewToken: randomBytes(32).toString("base64url") } });
    passes.push({ name, scanCode });
  }
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null, entryMode: EventEntryMode.REGISTRATION_ONLY } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  await prisma.$disconnect();
});

test("fast scan fills an open event without confirm taps", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`/${orgSlug}/${eventSlug}/check-in`);
  const pinInput = page.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await page.getByRole("button", { name: "Open check-in" }).click();
  await expect(page.getByRole("heading", { name: `Fast lab ${suffix}` })).toBeVisible({ timeout: 60_000 });

  const toggle = page.getByRole("switch", { name: "Fast scan" });
  await hydrated(toggle);
  await toggle.click();
  const panel = page.getByRole("region", { name: "Fast scan" });
  await expect(panel).toContainText(`0 of ${CAPACITY} checked in`);
  await expect(panel).toContainText("Ready to scan");

  const manual = page.getByLabel("URL or code");
  for (const [index, pass] of passes.slice(0, CAPACITY).entries()) {
    await manual.fill(pass.scanCode);
    await page.getByRole("button", { name: "Check in", exact: true }).click();
    await expect(panel.getByRole("status")).toContainText("Added and checked in");
    await expect(panel.getByRole("status")).toContainText(pass.name);
    await expect(panel).toContainText(`${index + 1} of ${CAPACITY} checked in`);
    await expect(panel.getByRole("status")).toContainText("Ready to scan", { timeout: 5_000 });
  }
  // No confirm dialog ever opened.
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const late = passes[CAPACITY]!;
  await manual.fill(late.scanCode);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText(`Full: ${CAPACITY} of ${CAPACITY} places taken.`);
  await expect(panel.getByRole("status")).toContainText("Ready to scan", { timeout: 5_000 });

  // A repeat of the last code is answered "Already checked in" (typed codes are never held back).
  const lastIn = passes[CAPACITY - 1]!;
  await manual.fill(lastIn.scanCode);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("Already checked in");
  await expect(panel.getByRole("status")).toContainText("Ready to scan", { timeout: 5_000 });

  // Undo the last check-in: the walk-in registration goes, so the late visitor gets in.
  await expect(panel).toContainText(`Last check-in: ${lastIn.name}`);
  await panel.getByRole("button", { name: "Undo last scan" }).click();
  await expect(panel).toContainText(`${CAPACITY - 1} of ${CAPACITY} checked in`);
  await expect.poll(() => prisma.rSVP.count({ where: { eventId } })).toBe(CAPACITY - 1);
  await manual.fill(late.scanCode);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("Added and checked in");
  await expect(panel.getByRole("status")).toContainText(late.name);
  await expect.poll(() => prisma.rSVP.count({ where: { eventId } })).toBe(CAPACITY);
  expect(errors).toEqual([]);
  await context.close();
});

test("the switch is remembered on the device and off by default elsewhere", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(`/${orgSlug}/${eventSlug}/check-in`);
  const pinInput = page.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await page.getByRole("button", { name: "Open check-in" }).click();
  const toggle = page.getByRole("switch", { name: "Fast scan" });
  await hydrated(toggle);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("button", { name: "Preview" })).toBeVisible();
  await toggle.click();
  await page.reload();
  await hydrated(page.getByRole("switch", { name: "Fast scan" }));
  await expect(page.getByRole("switch", { name: "Fast scan" })).toHaveAttribute("aria-checked", "true");
  await context.close();
});
