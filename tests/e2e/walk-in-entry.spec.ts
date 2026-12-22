import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// Walk-in entry (docs/EVENT_GROUPS.md, "Walk-in entry"): a host with only the
// PIN door-station link fills an open event by entering pass codes. Each code
// adds the person and checks them in; once the event is full the station
// shows "Full" with the count and adds nobody.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `walkin-e2e-${suffix}`;
const eventSlug = `open-lab-${suffix}`;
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
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.104.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Walk-in ${suffix}`, slug: orgSlug } });
  organisationId = organisation.id;
  const start = new Date(Date.now() - 60 * 60 * 1000);
  const end = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: `Family science day ${suffix}`, slug: `science-${suffix}`, startDateTime: start, endDateTime: end, timezone: "UTC", isPublished: true },
  });
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Open lab ${suffix}`,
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
      data: { eventGroupId: group.id, contactName: name, contactEmail: `walkin-${index}-${suffix}@example.test`, manageTokenHash: randomBytes(32).toString("hex") },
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

test("a host with only the PIN link fills an open event at the door", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`/${orgSlug}/${eventSlug}/check-in`);
  const pinInput = page.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await page.getByRole("button", { name: "Open check-in" }).click();
  await expect(page.getByRole("heading", { name: `Open lab ${suffix}` })).toBeVisible({ timeout: 60_000 });

  const manual = page.getByLabel("URL or code");
  await hydrated(manual);
  for (const [index, pass] of passes.slice(0, CAPACITY).entries()) {
    await manual.fill(pass.scanCode);
    await page.getByRole("button", { name: "Preview" }).click();
    const dialog = page.getByRole("dialog", { name: "Add walk-in" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(pass.name);
    await expect(dialog).toContainText(`${index} of ${CAPACITY} places taken`);
    await dialog.getByRole("button", { name: "Add and check in" }).click();
    await expect(page.locator("section[role=status]").filter({ hasText: "Added and checked in" })).toContainText(pass.name);
  }

  const late = passes[CAPACITY]!;
  await manual.fill(late.scanCode);
  await page.getByRole("button", { name: "Preview" }).click();
  const full = page.getByRole("dialog", { name: "Add walk-in" });
  await expect(full).toContainText(`Full: ${CAPACITY} of ${CAPACITY} places taken.`);
  // The station may not override capacity, so there is nothing to confirm.
  await expect(full.getByRole("button", { name: /Add/ })).toHaveCount(0);
  await full.getByRole("button", { name: "Cancel" }).click();

  const rows = await prisma.rSVP.findMany({ where: { eventId }, select: { isWalkIn: true, status: true, checkedInAt: true } });
  expect(rows).toHaveLength(CAPACITY);
  expect(rows.every((row) => row.isWalkIn && row.status === RsvpStatus.CONFIRMED && row.checkedInAt)).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
});
