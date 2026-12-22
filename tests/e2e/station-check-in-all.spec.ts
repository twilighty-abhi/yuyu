import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventGroupRole, EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// "Check in all" at the PIN door station (docs/EVENT_GROUPS.md, "Check in a
// whole booking"): scanning one pass of a three-person booking lists the two
// others, and Check in all checks all three in.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `bookall-e2e-${suffix}`;
const eventSlug = `main-gate-${suffix}`;
const PIN = "27182818";

let organisationId = "";
let eventId = "";
const people: Array<{ name: string; scanCode: string }> = [];

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": "198.51.105.10" });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Book all ${suffix}`, slug: orgSlug } });
  organisationId = organisation.id;
  const start = new Date(Date.now() - 60 * 60 * 1000);
  const end = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: `Family fair ${suffix}`, slug: `fair-${suffix}`, startDateTime: start, endDateTime: end, timezone: "UTC", isPublished: true, maxPeoplePerBooking: 4 },
  });
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Main gate ${suffix}`,
      slug: eventSlug,
      startDateTime: start,
      endDateTime: end,
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      eventGroupId: group.id,
      groupRole: EventGroupRole.MAIN_ENTRY,
      checkInStationPinHash: await bcrypt.hash(PIN, 10),
      page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  const contactEmail = `family-${suffix}@example.test`;
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group.id, contactName: `Ann ${suffix}`, contactEmail, manageTokenHash: randomBytes(32).toString("hex") },
  });
  for (const [index, first] of ["Ann", "Bo", "Cy"].entries()) {
    const name = `${first} ${suffix}`;
    const scanCode = `yyp_${randomBytes(20).toString("base64url")}`;
    const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name, scanCode, sortOrder: index, viewToken: randomBytes(32).toString("base64url") } });
    await prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: name, status: RsvpStatus.CONFIRMED } });
    people.push({ name, scanCode });
  }
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  await prisma.$disconnect();
});

test("one scanned pass checks in the whole booking at the PIN station", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`/${orgSlug}/${eventSlug}/check-in`);
  const pinInput = page.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await page.getByRole("button", { name: "Open check-in" }).click();
  await expect(page.getByRole("heading", { name: `Main gate ${suffix}` })).toBeVisible({ timeout: 60_000 });

  const manual = page.getByLabel("URL or code");
  await hydrated(manual);
  await manual.fill(people[1]!.scanCode);
  await page.getByRole("button", { name: "Preview" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm check-in" });
  await expect(dialog).toContainText(people[1]!.name);
  const companions = dialog.getByRole("region", { name: "Also in this booking" });
  await expect(companions).toContainText(people[0]!.name);
  await expect(companions).toContainText(people[2]!.name);
  await dialog.getByRole("button", { name: "Check in all (3)" }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => prisma.rSVP.count({ where: { eventId, checkedInAt: { not: null } } })).toBe(3);
  expect(await prisma.checkInEvent.count({ where: { rsvp: { eventId }, source: "venue-station" } })).toBe(3);
  expect(errors).toEqual([]);
  await context.close();
});
