import { randomInt, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * Session check-in (docs/SESSION_CHECK_IN.md): an owner turns on "Track
 * attendance at sessions", opens Room mode for a room and checks a guest in
 * to the session running there (entry first), undoes it, then lets the PIN
 * door station check in to sessions and scans the guest in there.
 */

test.describe.configure({ mode: "serial", timeout: 180_000 });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `session-check-in-${suffix}`;
const eventSlug = `sessions-${suffix}`;
const password = "session-check-in-browser-password";
const ownerEmail = `sessions-owner-${suffix}@example.test`;
const PIN = "27182818";
const runningTitle = `Opening talk ${suffix.slice(0, 6)}`;
const laterTitle = `Afternoon workshop ${suffix.slice(0, 6)}`;
const guestName = `Ada Session ${suffix.slice(0, 6)}`;
const notInName = `Grace Session ${suffix.slice(0, 6)}`;
let organisationId = "";
let eventId = "";
let ownerId = "";
let runningId = "";
let guest: { id: string; checkInToken: string };
let notIn: { id: string; checkInToken: string };

const randomIp = () => `198.18.${randomInt(0, 256)}.${randomInt(1, 255)}`;
const visible = (page: Page, testId: string) => page.getByTestId(testId).filter({ visible: true });

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": randomIp() });
  return context.newPage();
}

async function signIn(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Session check-in ${suffix}`, slug: orgSlug } })).id;
  const start = new Date(Date.now() - 60 * 60 * 1000);
  eventId = (await prisma.event.create({
    data: {
      organisationId,
      title: `Sessions event ${suffix}`,
      slug: eventSlug,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 8 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      checkInStationPinHash: await bcrypt.hash(PIN, 10),
      page: { create: { isPublished: true } },
    },
  })).id;
  const track = await prisma.eventScheduleTrack.create({ data: { eventId, name: "Main Hall" } });
  const now = Date.now();
  runningId = (await prisma.eventSession.create({
    data: { eventId, trackId: track.id, title: runningTitle, slug: `opening-${suffix}`, startDateTime: new Date(now - 10 * 60_000), endDateTime: new Date(now + 50 * 60_000), visibility: ContentVisibility.PUBLISHED },
  })).id;
  await prisma.eventSession.create({
    data: { eventId, trackId: track.id, title: laterTitle, slug: `workshop-${suffix}`, startDateTime: new Date(now + 3 * 60 * 60_000), endDateTime: new Date(now + 4 * 60 * 60_000), visibility: ContentVisibility.PUBLISHED },
  });
  ownerId = (await prisma.user.create({ data: { email: ownerEmail, name: "Sessions owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } } })).id;
  for (const [name, checkedIn, assign] of [
    [guestName, true, (row: typeof guest) => { guest = row; }],
    [notInName, false, (row: typeof guest) => { notIn = row; }],
  ] as const) {
    const email = `${name.toLowerCase().replaceAll(" ", "-")}@example.test`;
    assign(await prisma.rSVP.create({
      data: { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: name, status: RsvpStatus.CONFIRMED, checkedInAt: checkedIn ? new Date() : null },
      select: { id: true, checkInToken: true },
    }));
  }
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("an owner tracks sessions and checks a guest in to the session running in a room", async ({ browser }) => {
  const page = await newPage(browser);
  await signIn(page);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=check-in`);
  const panel = page.getByRole("tabpanel", { name: "Check-in", exact: true });
  const tracking = panel.getByRole("switch", { name: /Track attendance at sessions/ });
  await hydrated(tracking);
  await tracking.click();
  await expect(page.getByText("Session check-in is on. Each published session has its own list.").first()).toBeVisible();
  await expect.poll(() => prisma.checkInList.count({ where: { eventId, sessionId: { not: null }, requiresEntryCheckIn: true } })).toBe(2);
  // Session lists stay out of the organiser's own lists card.
  await expect(panel.getByText("No lists yet.", { exact: false })).toBeVisible();

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  const roomMode = page.getByRole("combobox", { name: "Room mode" });
  await hydrated(roomMode);
  await roomMode.click();
  await page.getByRole("option", { name: /Main Hall/ }).click();
  await expect(page).toHaveURL(/\/check-in\?room=/);
  await expect(visible(page, "room-current")).toContainText(runningTitle);

  // A guest who has not come through the door is refused.
  const manual = page.getByRole("textbox", { name: "Ticket URL or code" });
  await hydrated(manual);
  await manual.fill(notIn.checkInToken);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
  await expect(visible(page, "quick-result")).toContainText("Check this guest in at entry");

  await manual.fill(guest.checkInToken);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
  const result = visible(page, "quick-result");
  await expect(result).toContainText(`Checked in to ${runningTitle}`);
  await expect(result).toContainText(guestName);
  await expect.poll(() => prisma.checkInListRecord.count({ where: { rsvpId: guest.id, list: { sessionId: runningId } } })).toBe(1);

  await result.getByRole("button", { name: "Undo" }).click();
  await expect(visible(page, "quick-result")).toHaveCount(0);
  await expect.poll(() => prisma.checkInListRecord.count({ where: { rsvpId: guest.id } })).toBe(0);

  // The session picker opens the session's own desk, grouped under its room.
  const picker = page.getByRole("combobox", { name: "Session" });
  await picker.click();
  await page.getByRole("option", { name: new RegExp(laterTitle) }).click();
  await expect(page).toHaveURL(/\/check-in\?list=/);
  await expect(page.getByRole("heading", { name: laterTitle, exact: true })).toBeVisible();
  await expect(page.getByText("Session · Main Hall")).toBeVisible();
  await page.context().close();
});

test("the door station checks in to sessions only once an owner allows it", async ({ browser }) => {
  const owner = await newPage(browser);
  await signIn(owner);
  await owner.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=check-in`);
  const stationSwitch = owner.getByRole("switch", { name: /Door station can check in to sessions/ });
  await hydrated(stationSwitch);

  const station = await newPage(browser);
  await station.goto(`/${orgSlug}/${eventSlug}/check-in`);
  const pinInput = station.getByLabel("Station PIN");
  await hydrated(pinInput);
  await pinInput.fill(PIN);
  await station.getByRole("button", { name: "Open check-in" }).click();
  await expect(station.getByRole("heading", { name: `Sessions event ${suffix}` })).toBeVisible({ timeout: 60_000 });
  await expect(station.getByRole("link", { name: "Room: Main Hall" })).toHaveCount(0);

  await stationSwitch.click();
  await expect(owner.getByText("The door station can check guests in to sessions.").first()).toBeVisible();

  await station.reload();
  await station.getByRole("link", { name: "Room: Main Hall" }).click();
  await expect(station).toHaveURL(/\/check-in\?room=/);
  await expect(visible(station, "room-current")).toContainText(runningTitle);
  const manual = station.getByRole("textbox", { name: "Ticket URL or code" });
  await hydrated(manual);
  await manual.fill(guest.checkInToken);
  await station.getByRole("button", { name: "Check in", exact: true }).click();
  await expect(visible(station, "quick-result")).toContainText(`Checked in to ${runningTitle}`);
  await expect.poll(() => prisma.checkInListRecord.findFirst({ where: { rsvpId: guest.id, list: { sessionId: runningId } }, select: { source: true, actorUserId: true } })).toEqual({ source: "venue-station", actorUserId: null });
  await owner.context().close();
  await station.context().close();
});
