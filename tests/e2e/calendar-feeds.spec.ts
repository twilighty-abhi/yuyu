import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Calendar feeds and "Add to calendar" (docs/FEATURES.md, "Calendar feeds"):
 * the event page offers Google, Outlook and an .ics file; the organisation
 * page and the programme offer a subscribable feed that lists only public,
 * published events and sessions; and a signed-in guest makes, replaces and
 * turns off a personal feed link in Account → Registrations, which lists
 * their registration without its ticket link.
 */
test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `cal-${suffix}`;
const eventSlug = `cal-event-${suffix}`;
const inviteSlug = `cal-invite-${suffix}`;
const password = "calendar-feeds-browser-password";
const guestEmail = `cal-guest-${suffix}@example.test`;
const eventTitle = `Maker Evening ${suffix.slice(0, 6)}`;
const production = process.env.PLAYWRIGHT_PRODUCTION_SERVER === "1";
let organisationId = "";
let eventId = "";
let inviteEventId = "";
let sessionId = "";
let guestId = "";
let ticketToken = "";

let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.52.${(ipCounter++ % 240) + 10}` });

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Example Makers ${suffix.slice(0, 6)}`, slug: orgSlug } })).id;
  const start = new Date(Date.now() + 14 * 24 * 60 * 60_000);
  const end = new Date(start.getTime() + 3 * 60 * 60_000);
  eventId = (await prisma.event.create({
    data: { organisationId, title: eventTitle, slug: eventSlug, startDateTime: start, endDateTime: end, timezone: "UTC", location: "Hall 1", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
  inviteEventId = (await prisma.event.create({
    data: { organisationId, title: `Invite Only ${suffix.slice(0, 6)}`, slug: inviteSlug, startDateTime: start, endDateTime: end, timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.INVITE_ONLY, page: { create: { isPublished: true } } },
  })).id;
  const track = await prisma.eventScheduleTrack.create({ data: { eventId, name: "Main stage" } });
  sessionId = (await prisma.eventSession.create({
    data: { eventId, trackId: track.id, title: "Soldering basics", slug: "soldering-basics", startDateTime: start, endDateTime: new Date(start.getTime() + 45 * 60_000), visibility: ContentVisibility.PUBLISHED },
  })).id;
  guestId = (await prisma.user.create({ data: { email: guestEmail, name: "Cal Guest", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } })).id;
  ticketToken = (await prisma.rSVP.create({ data: { eventId, userId: guestId, attendeeKey: `user:${guestId}`, status: RsvpStatus.CONFIRMED } })).checkInToken;
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.eventSession.deleteMany({ where: { eventId: { in: [eventId, inviteEventId].filter(Boolean) } } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  if (guestId) {
    await prisma.auditEvent.deleteMany({ where: { actorUserId: guestId } });
    await prisma.user.delete({ where: { id: guestId } });
  }
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Faccount%2Fregistrations");
  await page.getByRole("textbox", { name: /^Email/ }).fill(guestEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/registrations$/);
}

test("the event page offers Google, Outlook and an .ics file, and the public feeds list only public content", async ({ page }) => {
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.goto(`/${orgSlug}/${eventSlug}`);
  await page.getByRole("button", { name: `Add to calendar: ${eventTitle}` }).first().click();
  await expect(page.getByRole("menuitem", { name: "Google Calendar" })).toHaveAttribute("href", /calendar\.google\.com\/calendar\/render\?action=TEMPLATE/);
  await expect(page.getByRole("menuitem", { name: "Outlook.com" })).toHaveAttribute("href", /outlook\.live\.com\/calendar\/0\/action\/compose/);
  await expect(page.getByRole("menuitem", { name: "Microsoft 365" })).toHaveAttribute("href", /outlook\.office\.com/);
  await expect(page.getByRole("menuitem", { name: /Download \.ics file/ })).toHaveAttribute("href", `/${orgSlug}/${eventSlug}/event.ics`);
  await page.keyboard.press("Escape");

  const download = await page.request.get(`/${orgSlug}/${eventSlug}/event.ics`);
  expect(download.status()).toBe(200);
  expect(download.headers()["content-type"]).toBe("text/calendar; charset=utf-8");
  expect(download.headers()["content-disposition"]).toContain("attachment");
  expect(await download.text()).toContain(`UID:yuyu-event-${eventId}`);

  // Organisation feed: offered on the organisation page as webcal:// and Google links.
  await page.goto(`/${orgSlug}`);
  await page.getByRole("button", { name: "Subscribe to calendar" }).click();
  await expect(page.getByRole("menuitem", { name: /Apple Calendar or Outlook/ })).toHaveAttribute("href", new RegExp(`^webcal://[^/]+/${orgSlug}/calendar\\.ics$`));
  await expect(page.getByRole("menuitem", { name: "Google Calendar" })).toHaveAttribute("href", /calendar\.google\.com\/calendar\/render\?cid=webcal/);
  await page.keyboard.press("Escape");

  const feed = await page.request.get(`/${orgSlug}/calendar.ics`);
  expect(feed.status()).toBe(200);
  expect(feed.headers()["content-type"]).toBe("text/calendar; charset=utf-8");
  expect(feed.headers()["etag"]).toBeTruthy();
  if (production) expect(feed.headers()["cache-control"]).toContain("public");
  const feedBody = (await feed.text()).replace(/\r\n /g, "");
  expect(feedBody).toContain(`UID:yuyu-event-${eventId}`);
  expect(feedBody).not.toContain(inviteEventId);
  const revalidated = await page.request.get(`/${orgSlug}/calendar.ics`, { headers: { "if-none-match": feed.headers()["etag"]! } });
  expect(revalidated.status()).toBe(304);

  // Programme feed: published sessions; invite-only events have none.
  await page.goto(`/${orgSlug}/${eventSlug}/schedule`);
  await expect(page.getByRole("button", { name: "Subscribe to the programme" })).toBeVisible();
  const programme = await page.request.get(`/${orgSlug}/${eventSlug}/schedule.ics`);
  expect(programme.status()).toBe(200);
  expect(await programme.text()).toContain(`UID:yuyu-session-${sessionId}`);
  expect((await page.request.get(`/${orgSlug}/${inviteSlug}/schedule.ics`)).status()).toBe(404);
  expect((await page.request.get(`/${orgSlug}/${inviteSlug}/event.ics`)).status()).toBe(404);
  expect((await page.request.get(`/missing-${suffix}/calendar.ics`)).status()).toBe(404);
  expect((await page.request.post(`/${orgSlug}/calendar.ics`)).status()).toBe(405);
});

test("a guest makes, replaces and turns off a personal feed link that never carries a ticket link", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const card = page.locator("#calendar-feed");
  await expect(card.getByRole("heading", { name: "Subscribe in your calendar" })).toBeVisible();
  await card.getByRole("button", { name: "Make a calendar link" }).click();
  const field = card.getByRole("textbox", { name: "Your calendar link" });
  await expect(field).toHaveValue(/\/cal\/[A-Za-z0-9_-]{43}\.ics$/);
  const firstUrl = new URL(await field.inputValue());
  await expect(card.getByRole("link", { name: "Open in Apple Calendar or Outlook" })).toHaveAttribute("href", /^webcal:\/\//);
  await expect(card.getByText("Your calendar link is on.")).toBeVisible();

  const feed = await page.request.get(firstUrl.pathname);
  expect(feed.status()).toBe(200);
  expect(feed.headers()["cache-control"]).toContain("no-store");
  expect(feed.headers()["referrer-policy"]).toBe("no-referrer");
  const body = (await feed.text()).replace(/\r\n /g, "");
  expect(body).toContain(`UID:yuyu-event-${eventId}`);
  expect(body).toContain(`/${orgSlug}/${eventSlug}`);
  expect(body).not.toContain(ticketToken);
  expect(body).not.toContain("/ticket/");

  // A new link replaces the old one, which stops working at once.
  await card.getByRole("button", { name: "Make a new link" }).click();
  await card.getByRole("button", { name: "Make a new link" }).click();
  await expect(card.getByText("The old one has stopped working.")).toBeVisible();
  const secondUrl = new URL(await field.inputValue());
  expect(secondUrl.pathname).not.toBe(firstUrl.pathname);
  expect((await page.request.get(firstUrl.pathname)).status()).toBe(404);
  expect((await page.request.get(secondUrl.pathname)).status()).toBe(200);

  await card.getByRole("button", { name: "Turn off" }).click();
  await expect(card.getByRole("button", { name: "Make a calendar link" })).toBeVisible();
  expect((await page.request.get(secondUrl.pathname)).status()).toBe(404);
});
