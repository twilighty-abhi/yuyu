import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page, type Request } from "@playwright/test";

/*
 * Page visits on an event group's registration page in a real browser
 * (docs/EVENT_GROUPS.md, "Page visits"): a published group page sends one
 * same-origin POST /api/visits with the group id (`g`) and the link's utm
 * values, a reload counts as a move within the visit, and a booking made in
 * that visit sends the remembered source and is credited once (the
 * scheduler adds it to EventGroupTrafficSource within a minute). Owners and
 * admins, published or preview, and Global Privacy Control send nothing.
 */

test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = "group-page-visits-password";
const ownerEmail = `gv-owner-${suffix}@example.test`;
const orgSlug = `gv-org-${suffix}`;
const groupSlug = `gv-weekend-${suffix}`;
const hiddenSlug = `gv-hidden-${suffix}`;
const groupTitle = `Visits weekend ${suffix}`;
const hiddenTitle = `Hidden weekend ${suffix}`;
const mainTitle = `Weekend entry ${suffix}`;

let organisationId = "";
let groupId = "";
let ownerId = "";
let ipCounter = 10;

const PUBLIC_ORIGIN = (process.env.NEXT_PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

async function newPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  // A desktop browser's user agent: Playwright's headless shell reports "HeadlessChrome",
  // which page visit counting rightly skips as a crawler (lib/pageAnalytics/normalize.ts).
  const context = await browser.newContext({ userAgent: DESKTOP_UA });
  // Each context has its own address in an otherwise unused benchmarking block,
  // so the per-address page view and sign-in limits are never shared.
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.18.27.${(ipCounter++ % 240) + 10}` });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signIn(page: Page, email: string) {
  await page.request.get("/api/auth/csrf");
  await page.request.get("/api/auth/session");
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    const emailInput = page.getByRole("textbox", { name: /^Email/ });
    await hydrated(emailInput);
    await emailInput.fill(email);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Invalid email or password" });
    await expect.poll(async () => !new URL(page.url()).pathname.startsWith("/login") || (await failed.count()) > 0, { timeout: 60_000 }).toBe(true);
    if (!new URL(page.url()).pathname.startsWith("/login")) return;
    if (attempt === 3) throw new Error(`Sign-in failed three times for ${email}`);
  }
}

const isVisit = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/visits";

/** Collects visit requests and, after the page has settled, says whether any were sent. */
function watchVisits(page: Page) {
  const visits: Request[] = [];
  page.on("request", (request) => {
    if (isVisit(request)) visits.push(request);
  });
  return visits;
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Group Visits Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  ownerId = owner.id;
  organisationId = (await prisma.organisation.create({ data: { name: `Group visits ${suffix}`, slug: orgSlug } })).id;
  await prisma.membership.create({ data: { userId: owner.id, organisationId, role: MembershipRole.OWNER } });
  const start = new Date(Date.now() + 30 * 24 * 3_600_000);
  const makeGroup = (title: string, slug: string, isPublished: boolean) =>
    prisma.eventGroup.create({
      data: { organisationId, title, slug, startDateTime: start, endDateTime: new Date(start.getTime() + 10 * 3_600_000), timezone: "UTC", isPublished },
    });
  const group = await makeGroup(groupTitle, groupSlug, true);
  const hidden = await makeGroup(hiddenTitle, hiddenSlug, false);
  groupId = group.id;
  for (const [target, title] of [
    [group, mainTitle],
    [hidden, `Hidden entry ${suffix}`],
  ] as const) {
    await prisma.event.create({
      data: {
        organisationId,
        title,
        slug: `${target.slug}-entry`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 2 * 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        eventGroupId: target.id,
        groupRole: EventGroupRole.MAIN_ENTRY,
        page: { create: { isPublished: true } },
      },
    });
  }
});

test.afterAll(async () => {
  if (groupId) {
    const bookings = await prisma.passBooking.findMany({ where: { eventGroupId: groupId }, select: { id: true } });
    const ids = new Set(bookings.map((row) => row.id));
    const messages = await prisma.outboxMessage.findMany({ where: { kind: "group-booking" }, select: { id: true, payload: true } });
    const queued = messages.filter((row) => ids.has(String((row.payload as { bookingId?: unknown } | null)?.bookingId ?? ""))).map((row) => row.id);
    if (queued.length) await prisma.outboxMessage.deleteMany({ where: { id: { in: queued } } });
  }
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("a published group page sends one cookieless visit, and a booking in that visit is credited to its source", async ({ browser }) => {
  const { page, close } = await newPage(browser);
  const first = page.waitForRequest(isVisit);
  // Open the page on the public address: the visit endpoint only counts beacons whose Origin
  // is NEXT_PUBLIC_BASE_URL (CI builds with localhost while Playwright's baseURL is 127.0.0.1).
  await page.goto(`${PUBLIC_ORIGIN}/${orgSlug}/g/${groupSlug}?utm_source=Poster&utm_medium=print&utm_campaign=campus`);
  const request = await first;
  expect(JSON.parse(request.postData() ?? "{}")).toEqual({ g: groupId, s: "Poster", m: "print", c: "campus" });
  expect(request.headers()["cookie"]).toBeUndefined();
  const response = await request.response();
  expect(response?.status()).toBe(204);
  expect(response?.headers()["set-cookie"]).toBeUndefined();

  // A second look at the page in the same tab is a move within the visit, not a new entry.
  const second = page.waitForRequest(isVisit);
  await page.reload();
  expect(JSON.parse((await second).postData() ?? "{}")).toEqual({ g: groupId, i: true });

  // Book in this visit: the action carries the remembered source.
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Register", exact: true }) });
  const name = form.getByLabel("Name", { exact: true });
  await hydrated(name);
  await name.fill("Asha Visitor");
  await form.getByLabel("Email", { exact: true }).fill(`gv-visitor-${suffix}@example.test`);
  await form.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  const action = page.waitForRequest((candidate) => candidate.method() === "POST" && Boolean(candidate.headers()["next-action"]));
  await form.getByRole("button", { name: "Register", exact: true }).click();
  expect((await action).postData() ?? "").toContain('"visit":{"h":"","s":"Poster","m":"print","c":"campus"}');
  await page.waitForURL(/\/pass\/[A-Za-z0-9_-]+/, { timeout: 60_000 });
  await close();

  // The in-process scheduler adds the counters to PostgreSQL once a minute.
  await expect
    .poll(
      async () =>
        (await prisma.eventGroupTrafficSource.findMany({ where: { groupId }, select: { source: true, medium: true, campaign: true, views: true, registrations: true } })).map((row) => [
          row.source,
          row.medium,
          row.campaign,
          row.views,
          row.registrations,
        ]),
      { timeout: 120_000, intervals: [5_000] },
    )
    .toEqual([["poster", "print", "campus", 1, 1]]);
  const [day] = await prisma.eventGroupPageDailyStat.findMany({ where: { groupId } });
  expect(day).toMatchObject({ views: 2, visitors: 1 });
});

test("an owner sends nothing on the published page or on a preview", async ({ browser }) => {
  const { page, close } = await newPage(browser);
  await signIn(page, ownerEmail);
  const visits = watchVisits(page);
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  await hydrated(page.getByRole("button", { name: "Register", exact: true }));
  await page.goto(`/${orgSlug}/g/${hiddenSlug}`);
  await expect(page.getByRole("heading", { name: hiddenTitle })).toBeVisible();
  await expect(page.getByText("Preview — not published")).toBeVisible();
  await hydrated(page.getByRole("button", { name: "Register", exact: true }));
  await page.waitForTimeout(1_000);
  expect(visits).toEqual([]);
  await close();
});

test("a browser with Global Privacy Control sends nothing", async ({ browser }) => {
  const { page, close } = await newPage(browser);
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true }));
  const visits = watchVisits(page);
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  await hydrated(page.getByRole("button", { name: "Register", exact: true }));
  await page.waitForTimeout(1_000);
  expect(visits).toEqual([]);
  await close();
});
