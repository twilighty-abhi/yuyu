import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";

/*
 * Door operations on the Analytics tab (docs/FEATURES.md, "Event analytics"):
 * the owner opens Analytics while the event is on, a CHECK_IN co-organiser
 * checks a guest in at the desk in another browser, and the owner's
 * "Live now" card picks it up on its next poll without a reload. "How the
 * door ran" names the staff for the owner only; a MANAGE_REGISTRATIONS
 * co-organiser sees the count, and the CHECK_IN co-organiser gets the live
 * route's empty 404.
 */
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = "door-analytics-e2e-password";
const orgSlug = `door-e2e-${suffix}`;
const emails = {
  owner: `door-owner-${suffix}@example.test`,
  registrations: `door-registrations-${suffix}@example.test`,
  checker: `door-checker-${suffix}@example.test`,
};
const names = { owner: `Door Owner ${suffix}`, registrations: `Door Registrations ${suffix}`, checker: `Door Checker ${suffix}` };

let organisationId = "";
let eventId = "";
const userIds: string[] = [];
let walkUp: { id: string; checkInToken: string; guestName: string | null };
let ipCounter = 10;

async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext(options);
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.18.32.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

const sessions = new Map<string, Awaited<ReturnType<BrowserContext["storageState"]>>>();

async function signedIn(browser: Browser, email: string): Promise<{ context: BrowserContext; page: Page }> {
  if (!sessions.has(email)) {
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.request.get("/api/auth/csrf");
    await page.goto("/login");
    const emailInput = page.getByRole("textbox", { name: /^Email/ });
    await hydrated(emailInput);
    await emailInput.fill(email);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);
    sessions.set(email, await context.storageState());
    await context.close();
  }
  const context = await newContext(browser, { storageState: sessions.get(email) });
  return { context, page: await context.newPage() };
}

async function openAnalytics(page: Page) {
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=analytics`);
  await expect(page.getByRole("tab", { name: "Analytics", exact: true })).toHaveAttribute("aria-selected", "true");
  return page.getByRole("tabpanel", { name: "Analytics", exact: true });
}

test.beforeAll(async () => {
  const passwordHash = await bcrypt.hash(password, 12);
  const [owner, registrations, checker] = await Promise.all(
    (["owner", "registrations", "checker"] as const).map((key) => prisma.user.create({ data: { email: emails[key], name: names[key], passwordHash, emailVerified: new Date() } })),
  );
  userIds.push(owner!.id, registrations!.id, checker!.id);
  organisationId = (await prisma.organisation.create({ data: { name: `Door ${suffix}`, slug: orgSlug, memberships: { create: { userId: owner!.id, role: MembershipRole.OWNER } } } })).id;
  const now = Date.now();
  eventId = (await prisma.event.create({
    data: {
      organisationId,
      title: `Door event ${suffix}`,
      slug: `door-event-${suffix}`,
      startDateTime: new Date(now - 30 * 60_000),
      endDateTime: new Date(now + 5 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  })).id;
  await prisma.eventCollaborator.createMany({
    data: [
      { eventId, userId: registrations!.id, permissions: [EventPermission.MANAGE_REGISTRATIONS] },
      { eventId, userId: checker!.id, permissions: [EventPermission.CHECK_IN] },
    ],
  });
  const guest = (index: number) => {
    const email = `door-guest-${index}-${suffix}@example.test`;
    return { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: `Door Guest ${index} ${suffix}`, status: RsvpStatus.CONFIRMED };
  };
  // One guest the owner checked in ten minutes ago, one about to arrive, one not yet.
  const early = await prisma.rSVP.create({ data: { ...guest(1), checkedInAt: new Date(now - 10 * 60_000) } });
  await prisma.checkInEvent.create({ data: { rsvpId: early.id, actorUserId: owner!.id, action: "CHECKED_IN", source: "online", occurredAt: new Date(now - 10 * 60_000) } });
  walkUp = await prisma.rSVP.create({ data: guest(2), select: { id: true, checkInToken: true, guestName: true } });
  await prisma.rSVP.create({ data: guest(3) });
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

test("the owner's Live now card updates after a desk check-in, and How the door ran names the staff", async ({ browser }) => {
  const owner = await signedIn(browser, emails.owner);
  const panel = await openAnalytics(owner.page);
  const live = panel.getByTestId("live-door-card");
  await expect(live.getByRole("heading", { name: "Live now" })).toBeVisible();
  await expect(live.getByTestId("live-door-checked-in")).toHaveText("1");
  await expect(live).toContainText("of 3 going");
  await hydrated(live.getByTestId("live-door-checked-in"));

  // The co-organiser checks the next guest in at the entry desk in their own browser.
  const checker = await signedIn(browser, emails.checker);
  await checker.page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  const code = checker.page.getByRole("textbox", { name: "URL or code" });
  await hydrated(code);
  await code.fill(walkUp.checkInToken);
  await checker.page.getByRole("button", { name: "Preview", exact: true }).click();
  await checker.page.getByRole("dialog", { name: "Confirm check-in" }).getByRole("button", { name: "Confirm" }).click();
  await expect.poll(async () => (await prisma.rSVP.findUniqueOrThrow({ where: { id: walkUp.id } })).checkedInAt !== null).toBe(true);
  await checker.context.close();

  // No reload: the card polls every 15 seconds while the tab is visible.
  await owner.page.bringToFront();
  await expect(live.getByTestId("live-door-checked-in")).toHaveText("2", { timeout: 45_000 });
  await expect(live.getByTestId("live-door-last-15")).toHaveText("2");

  // After a reload, How the door ran counts both check-ins and names both staff for the owner.
  const reloaded = await openAnalytics(owner.page);
  const ops = reloaded.getByRole("region", { name: "How the door ran" });
  await expect(ops).toContainText("2 people checked guests in");
  const staff = ops.getByRole("region", { name: "Check-ins by team member" });
  await expect(staff).toContainText(names.owner);
  await expect(staff).toContainText(names.checker);
  await owner.context.close();
});

test("a Registrations co-organiser sees counts without names; a check-in-only one gets the empty 404", async ({ browser }) => {
  const registrations = await signedIn(browser, emails.registrations);
  const panel = await openAnalytics(registrations.page);
  await expect(panel.getByTestId("live-door-card")).toBeVisible();
  const ops = panel.getByRole("region", { name: "How the door ran" });
  await expect(ops).toContainText("2 people checked guests in");
  await expect(ops.getByText("Who checked people in")).toHaveCount(0);
  await expect(panel).not.toContainText(names.owner);
  await expect(panel).not.toContainText(names.checker);

  const response = await registrations.page.request.get(`/api/events/${eventId}/analytics/live`);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("private, no-store");
  const body = await response.json();
  expect(Object.keys(body).sort()).toEqual(["arrivalsLast15Minutes", "arrivalsLastHour", "asOf", "checkedIn", "day", "going", "lists"]);
  expect(body).toMatchObject({ going: 3, checkedIn: 2, day: null, lists: [] });
  await registrations.context.close();

  const checker = await signedIn(browser, emails.checker);
  const refused = await checker.page.request.get(`/api/events/${eventId}/analytics/live`);
  expect(refused.status()).toBe(404);
  expect(await refused.text()).toBe("");
  await checker.context.close();
});
