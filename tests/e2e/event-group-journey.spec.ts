import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// The whole event-group journey (docs/EVENT_GROUPS.md): a parent registers
// themself and two children for both days of a two-day group; all three are
// checked in at the Day 1 door station; one of them walks in to an open
// activity; Day 2 stays untouched.
test.describe.configure({ mode: "serial", timeout: 240_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `journey-e2e-${suffix}`;
const groupSlug = `tech-weekend-${suffix}`;
const groupTitle = `Tech weekend ${suffix}`;
const day1 = { title: `Day 1 entry ${suffix}`, slug: `day-one-${suffix}` };
const day2 = { title: `Day 2 entry ${suffix}`, slug: `day-two-${suffix}` };
const lab = { title: `Open soldering lab ${suffix}`, slug: `soldering-${suffix}` };
const PIN = "27182818";
const contact = { name: "Dana Host", email: `journey-contact-${suffix}@example.test` };
const others = ["Eli Host", "Farah Host"];

let organisationId = "";
let groupId = "";
const eventIds: Record<"day1" | "day2" | "lab", string> = { day1: "", day2: "", lab: "" };
let ipCounter = 30;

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
  const organisation = await prisma.organisation.create({ data: { name: `Journey ${suffix}`, slug: orgSlug } });
  organisationId = organisation.id;
  const start = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const hours = (n: number) => new Date(start.getTime() + n * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: groupTitle, slug: groupSlug, startDateTime: start, endDateTime: hours(32), timezone: "UTC", isPublished: true, allowChildren: true, maxChildrenPerRegistration: 3 },
  });
  groupId = group.id;
  const pinHash = await bcrypt.hash(PIN, 10);
  const make = (event: { title: string; slug: string }, role: EventGroupRole, from: number, to: number, extra: Record<string, unknown> = {}) =>
    prisma.event.create({
      data: {
        organisationId,
        title: event.title,
        slug: event.slug,
        startDateTime: hours(from),
        endDateTime: hours(to),
        timezone: "UTC",
        location: "Town Hall",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity: 20,
        eventGroupId: groupId,
        groupRole: role,
        checkInStationPinHash: pinHash,
        page: { create: { isPublished: true } },
        ...extra,
      },
    });
  eventIds.day1 = (await make(day1, EventGroupRole.MAIN_ENTRY, 0, 8)).id;
  eventIds.day2 = (await make(day2, EventGroupRole.MAIN_ENTRY, 24, 32)).id;
  eventIds.lab = (await make(lab, EventGroupRole.ACTIVITY, 2, 4, { capacity: 5, entryMode: EventEntryMode.WALK_IN, stationCanAdmitWalkIns: true })).id;
});

test.afterAll(async () => {
  if (groupId) {
    const bookings = await prisma.passBooking.findMany({ where: { eventGroupId: groupId }, select: { id: true } });
    const ids = new Set(bookings.map((row) => row.id));
    const messages = await prisma.outboxMessage.findMany({ where: { kind: "group-booking" }, select: { id: true, payload: true } });
    const queued = messages.filter((row) => ids.has(String((row.payload as { bookingId?: unknown } | null)?.bookingId ?? ""))).map((row) => row.id);
    if (queued.length) await prisma.outboxMessage.deleteMany({ where: { id: { in: queued } } });
  }
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null, entryMode: EventEntryMode.REGISTRATION_ONLY } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  await prisma.$disconnect();
});

async function openFastScanStation(browser: Browser, slug: string, title: string) {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(`/${orgSlug}/${slug}/check-in`);
  const pinInput = page.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await page.getByRole("button", { name: "Open check-in" }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible({ timeout: 60_000 });
  const toggle = page.getByRole("switch", { name: "Fast scan" });
  await hydrated(toggle);
  await toggle.click();
  const panel = page.getByRole("region", { name: "Fast scan" });
  await expect(panel).toContainText("Ready to scan");
  return { context, page, panel };
}

async function scan(page: import("@playwright/test").Page, panel: Locator, code: string, expected: string, name: string) {
  await page.getByLabel("URL or code").fill(code);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText(expected);
  await expect(panel.getByRole("status")).toContainText(name);
  await expect(panel.getByRole("status")).toContainText("Ready to scan", { timeout: 5_000 });
}

test("a family registers, enters on Day 1, one walks in to an open activity, Day 2 is untouched", async ({ browser }) => {
  const errors: string[] = [];

  // 1. The parent registers themself and two children for both days.
  const visitor = await newContext(browser);
  const page = await visitor.newPage();
  page.on("pageerror", (error) => errors.push(error.message));

  // 0. A grouped event's own page points to the group instead of a dead end.
  await page.goto(`/${orgSlug}/${day1.slug}`);
  await expect(page.getByRole("link", { name: `Register on the ${groupTitle} page` }).first()).toHaveAttribute("href", `/${orgSlug}/g/${groupSlug}`);
  await page.goto(`/${orgSlug}/${lab.slug}`);
  await expect(page.getByText("No registration needed – show your pass at the door.")).toBeVisible();
  await expect(page.getByRole("link", { name: `Go to the ${groupTitle} page` }).first()).toBeVisible();

  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  const form = page.locator("form").filter({ has: page.getByRole("checkbox", { name: /^I'm also registering my child/ }) });
  const withChildren = form.getByRole("checkbox", { name: /^I'm also registering my child/ });
  await hydrated(withChildren);
  const you = form.locator('[data-person="contact"]');
  await you.getByLabel("Name", { exact: true }).fill(contact.name);
  await you.getByLabel("Email", { exact: true }).fill(contact.email);
  await you.getByRole("checkbox", { name: new RegExp(day1.title) }).check();
  await you.getByRole("checkbox", { name: new RegExp(day2.title) }).check();
  // The walk-in activity takes no online registration.
  await expect(you.getByRole("checkbox", { name: new RegExp(lab.title) })).toHaveCount(0);
  await withChildren.check();
  await form.getByRole("region", { name: "Child 1" }).getByLabel("Child's name").fill(others[0]!);
  await form.getByRole("button", { name: "Add another child" }).click();
  await form.getByRole("region", { name: "Child 2" }).getByLabel("Child's name").fill(others[1]!);
  await form.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();
  await form.getByRole("button", { name: "Register me and 2 children" }).click();
  await expect(page.getByText("You're registered: 3 passes")).toBeVisible({ timeout: 60_000 });
  await visitor.close();

  const passes = await prisma.pass.findMany({ where: { eventGroupId: groupId }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true, scanCode: true } });
  expect(passes.map((pass) => pass.name)).toEqual([contact.name, ...others]);
  for (const id of [eventIds.day1, eventIds.day2]) {
    const rows = await prisma.rSVP.findMany({ where: { eventId: id }, select: { status: true, checkedInAt: true } });
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.status === RsvpStatus.CONFIRMED && !row.checkedInAt)).toBe(true);
  }

  // 2. All three are checked in at the Day 1 door station, one QR each.
  const dayOne = await openFastScanStation(browser, day1.slug, day1.title);
  dayOne.page.on("pageerror", (error) => errors.push(error.message));
  for (const pass of passes) await scan(dayOne.page, dayOne.panel, pass.scanCode, "Checked in", pass.name);
  await expect(dayOne.panel).toContainText("3 of 3 checked in");
  await dayOne.context.close();

  // 3. One of them walks in to the open activity with the same pass.
  const walker = passes[1]!;
  const labStation = await openFastScanStation(browser, lab.slug, lab.title);
  labStation.page.on("pageerror", (error) => errors.push(error.message));
  await scan(labStation.page, labStation.panel, walker.scanCode, "Added and checked in", walker.name);
  await expect(labStation.panel).toContainText("1 of 5 checked in");
  await labStation.context.close();

  // Each person has their own Day 1 check-in; the walk-in is one confirmed, checked-in registration.
  const dayOneRows = await prisma.rSVP.findMany({ where: { eventId: eventIds.day1 }, select: { passId: true, checkedInAt: true } });
  expect(new Set(dayOneRows.filter((row) => row.checkedInAt).map((row) => row.passId))).toEqual(new Set(passes.map((pass) => pass.id)));
  const labRows = await prisma.rSVP.findMany({ where: { eventId: eventIds.lab }, select: { passId: true, isWalkIn: true, status: true, checkedInAt: true } });
  expect(labRows).toEqual([{ passId: walker.id, isWalkIn: true, status: RsvpStatus.CONFIRMED, checkedInAt: expect.any(Date) }]);

  // 4. Day 2 is untouched: three confirmed registrations, nobody checked in.
  const dayTwoRows = await prisma.rSVP.findMany({ where: { eventId: eventIds.day2 }, select: { status: true, checkedInAt: true } });
  expect(dayTwoRows).toHaveLength(3);
  expect(dayTwoRows.every((row) => row.status === RsvpStatus.CONFIRMED && row.checkedInAt === null)).toBe(true);
  expect(await prisma.checkInEvent.count({ where: { rsvp: { eventId: eventIds.day2 } } })).toBe(0);
  expect(errors).toEqual([]);
});
