import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type APIResponse, type Page } from "@playwright/test";

/*
 * The "Now and next" venue screen (docs/FEATURES.md): the public screen and
 * its JSON, room filtering, no page-visit counting, the organiser's notice
 * and the revocable display link for an invite-only event.
 */

test.describe.configure({ mode: "serial" });
test.use({ extraHTTPHeaders: { "cf-connecting-ip": "198.18.43.10" } });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `now-screen-${suffix}`;
const publicSlug = `now-public-${suffix}`;
const privateSlug = `now-private-${suffix}`;
const password = "now-screen-browser-password";
const ownerEmail = `now-owner-${suffix}@example.test`;
let organisationId = "";
let privateEventId = "";
const userIds: string[] = [];
const minutes = (offset: number) => new Date(Date.now() + offset * 60_000);

async function seedEvent(slug: string, privacyType: EventPrivacyType) {
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Now screen ${slug}`,
      slug,
      startDateTime: minutes(-120),
      endDateTime: minutes(240),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType,
      page: { create: { isPublished: true } },
    },
  });
  const main = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Main Hall", sortOrder: 0 } });
  const workshop = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Workshop room", sortOrder: 1 } });
  await prisma.eventSession.createMany({
    data: [
      { eventId: event.id, trackId: main.id, title: "Opening keynote", slug: "keynote", startDateTime: minutes(-30), endDateTime: minutes(30), visibility: ContentVisibility.PUBLISHED, delayMinutes: 10 },
      { eventId: event.id, trackId: main.id, title: "Community talk", slug: "talk", startDateTime: minutes(30), endDateTime: minutes(90), visibility: ContentVisibility.PUBLISHED },
      { eventId: event.id, trackId: main.id, title: "Unannounced session", slug: "draft", startDateTime: minutes(90), endDateTime: minutes(120), visibility: ContentVisibility.DRAFT },
      { eventId: event.id, trackId: workshop.id, title: "Soldering workshop", slug: "workshop", startDateTime: minutes(-10), endDateTime: minutes(50), visibility: ContentVisibility.PUBLISHED },
    ],
  });
  return event;
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Now screen ${suffix}`, slug: orgSlug } })).id;
  await seedEvent(publicSlug, EventPrivacyType.PUBLIC);
  privateEventId = (await seedEvent(privateSlug, EventPrivacyType.INVITE_ONLY)).id;
  const user = await prisma.user.create({
    data: { email: ownerEmail, name: "Now screen owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
  });
  userIds.push(user.id);
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": "192.0.2.143" });
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

/** A display link is a private bearer link: no Referer, no index, no shared cache. */
async function expectCapabilityHeaders(response: APIResponse) {
  expect(response.status()).toBe(200);
  const headers = response.headers();
  expect(headers["referrer-policy"]).toBe("no-referrer");
  const cacheControl = headers["cache-control"] ?? "";
  if (process.env.PLAYWRIGHT_PRODUCTION_SERVER === "1") expect(cacheControl).toContain("no-store");
  else expect(cacheControl).toMatch(/no-store|no-cache/);
  expect(cacheControl).not.toMatch(/public|s-maxage/);
  const body = await response.text();
  expect(body).toMatch(/<meta name="robots" content="noindex, nofollow"\s*\/?>/);
  expect(body).toMatch(/<meta name="referrer" content="no-referrer"\s*\/?>/);
  expect(body).not.toContain(`Now screen ${privateSlug}</title>`);
}

test("a public event's screen shows what is on now and next in each track, without counting a visit", async ({ page }) => {
  const visits: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/api/visits")) visits.push(request.url()); });
  const response = await page.goto(`/${orgSlug}/${publicSlug}/now`);
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: `Now screen ${publicSlug}` })).toBeVisible();
  const main = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Main Hall" }) });
  await expect(main.getByText("Opening keynote")).toBeVisible();
  await expect(main.getByText("Running 10 min over")).toBeVisible();
  await expect(main.getByRole("progressbar")).toBeVisible();
  await expect(main.getByText("Community talk")).toBeVisible();
  await expect(main.getByText(/Delayed 10 min/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Workshop room" })).toBeVisible();
  await expect(page.getByText("Unannounced session")).toHaveCount(0);
  // Kiosk: no organiser header or footer around the screen.
  await expect(page.getByRole("contentinfo")).toHaveCount(0);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await page.waitForTimeout(1500);
  expect(visits).toEqual([]);
});

test("?room= narrows the screen to one room, and the JSON answers 304 when nothing changed", async ({ page, request }) => {
  await page.goto(`/${orgSlug}/${publicSlug}/now?room=Workshop%20room`);
  await expect(page.getByRole("heading", { name: "Workshop room" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Main Hall" })).toHaveCount(0);

  const first = await request.get(`/api/now/${orgSlug}/${publicSlug}`);
  expect(first.status()).toBe(200);
  const etag = first.headers()["etag"];
  expect(etag).toBeTruthy();
  const json = await first.json();
  expect(Object.keys(json).sort()).toEqual(["event", "filtered", "notice", "tracks"]);
  const again = await request.get(`/api/now/${orgSlug}/${publicSlug}`, { headers: { "If-None-Match": etag } });
  expect(again.status()).toBe(304);
});

test("an invite-only event's screen is not found without an invitation", async ({ request }) => {
  expect((await request.get(`/${orgSlug}/${privateSlug}/now`)).status()).toBe(404);
  expect((await request.get(`/api/now/${orgSlug}/${privateSlug}`)).status()).toBe(404);
  expect((await request.get(`/display/${"a".repeat(43)}`)).status()).toBe(404);
});

test("an owner sets a notice and a display link that opens the invite-only screen until it is replaced", async ({ page, browser }) => {
  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${privateEventId}/schedule`);
  const card = page.getByRole("region", { name: "Now and next screen" });
  await expect(card).toBeVisible();
  await card.getByRole("textbox", { name: /Notice on the screens/ }).fill("Lunch is served in the foyer");
  await card.getByRole("button", { name: "Save notice" }).click();
  await expect(page.getByText("Notice shown on the screens")).toBeVisible();

  await card.getByRole("button", { name: "Create display link" }).click();
  const linkInput = card.getByRole("textbox", { name: /New display link/ });
  await expect(linkInput).toHaveValue(/\/display\/[A-Za-z0-9_-]{43}$/);
  const firstUrl = new URL(await linkInput.inputValue());
  const stored = await prisma.eventNowScreen.findUniqueOrThrow({ where: { eventId: privateEventId } });
  expect(stored.displayTokenHash).not.toBe(firstUrl.pathname.split("/").pop());

  const screen = await browser.newContext({ extraHTTPHeaders: { "cf-connecting-ip": "198.18.43.20" } });
  const screenPage = await screen.newPage();
  await expectCapabilityHeaders(await screenPage.request.get(firstUrl.pathname));
  await screenPage.goto(firstUrl.pathname);
  await expect(screenPage.getByRole("heading", { level: 1, name: `Now screen ${privateSlug}` })).toBeVisible();
  await expect(screenPage.getByText("Lunch is served in the foyer")).toBeVisible();
  await expect(screenPage.getByText("Opening keynote")).toBeVisible();
  await expect(screenPage.getByRole("button", { name: "Full screen" })).toBeVisible();

  await card.getByRole("button", { name: "Replace link" }).click();
  await page.getByRole("alertdialog", { name: "Replace the display link?" }).getByRole("button", { name: "Replace link" }).click();
  await expect(linkInput).not.toHaveValue(firstUrl.href);
  await expect(linkInput).toHaveValue(/\/display\/[A-Za-z0-9_-]{43}$/);
  const secondUrl = new URL(await linkInput.inputValue());
  expect((await screenPage.request.get(firstUrl.pathname)).status()).toBe(404);
  expect((await screenPage.request.get(`/api${firstUrl.pathname}`)).status()).toBe(404);
  expect((await screenPage.request.get(`/api${secondUrl.pathname}`)).status()).toBe(200);

  await card.getByRole("button", { name: "Turn off" }).click();
  await page.getByRole("alertdialog", { name: "Turn off the display link?" }).getByRole("button", { name: "Turn off" }).click();
  await expect(card.getByRole("button", { name: "Create display link" })).toBeVisible();
  expect((await screenPage.request.get(secondUrl.pathname)).status()).toBe(404);
  await screen.close();
});
