import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPrivacyType, EventStatus, PrismaClient } from "@prisma/client";
import { expect, test, type Request } from "@playwright/test";

/*
 * The page visit beacon in a real browser (docs/FEATURES.md, "Page visits"):
 * a live event page sends one same-origin POST /api/visits with the event id
 * and the link's utm values, sets no cookie, counts a move to the programme,
 * a speaker page or a session page as an internal view, counts a speaker page
 * opened first in a new tab as the entry, and sends nothing with Global
 * Privacy Control.
 */

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "");
let organisationId: string;
let orgSlug: string;
let eventSlug: string;
let eventId: string;
const speakerSlug = "ada-speaker";
const sessionSlug = "opening-talk";
const sessionTitle = `Opening talk ${suffix}`;

test.beforeAll(async () => {
  orgSlug = `e2e-visits-${suffix}`;
  eventSlug = `visits-${suffix}`;
  organisationId = (await prisma.organisation.create({ data: { name: `E2E Visits ${suffix}`, slug: orgSlug } })).id;
  const start = new Date("2030-03-01T18:00:00.000Z");
  eventId = (
    await prisma.event.create({
      data: {
        organisationId,
        title: `Visits meetup ${suffix}`,
        slug: eventSlug,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
      },
    })
  ).id;
  const track = await prisma.eventScheduleTrack.create({ data: { eventId, name: "Main stage", sortOrder: 0 } });
  const session = await prisma.eventSession.create({
    data: { eventId, trackId: track.id, title: sessionTitle, slug: sessionSlug, startDateTime: start, endDateTime: new Date(start.getTime() + 1_800_000), visibility: ContentVisibility.PUBLISHED },
  });
  await prisma.eventSpeaker.create({
    data: { eventId, name: `Ada Speaker ${suffix}`, slug: speakerSlug, visibility: ContentVisibility.PUBLISHED, sessions: { create: { eventSessionId: session.id } } },
  });
});

test.afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

/**
 * Each test gets its own client address in its own 198.18.24.x block (CI trusts cf-connecting-ip), so these
 * page loads never use up the shared per-address page allowance other specs rely on.
 */
let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.24.${(ipCounter++ % 240) + 10}` });
test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders(clientAddress());
});

const isVisit = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/visits";

test("a live event page sends one cookieless visit with its utm values, and the programme counts as a move", async ({ page }) => {
  const first = page.waitForRequest(isVisit);
  await page.goto(`/${orgSlug}/${eventSlug}?utm_source=Newsletter&utm_medium=email&utm_campaign=launch`);
  const request = await first;
  expect(JSON.parse(request.postData() ?? "{}")).toEqual({ e: eventId, s: "Newsletter", m: "email", c: "launch" });
  expect(request.headers()["cookie"]).toBeUndefined();
  expect((await request.response())?.status()).toBe(204);
  // The visit endpoint never sets a cookie (the page itself may set Auth.js security cookies).
  expect((await request.response())?.headers()["set-cookie"]).toBeUndefined();

  const second = page.waitForRequest(isVisit);
  await page.goto(`/${orgSlug}/${eventSlug}/schedule`);
  expect(JSON.parse((await second).postData() ?? "{}")).toEqual({ e: eventId, i: true });

  const speakerView = page.waitForRequest(isVisit);
  await page.goto(`/${orgSlug}/${eventSlug}/speakers/${speakerSlug}`);
  expect(JSON.parse((await speakerView).postData() ?? "{}")).toEqual({ e: eventId, i: true });

  // A client-side move from the speaker to their session is another internal view.
  const sessionView = page.waitForRequest(isVisit);
  await page.getByRole("link", { name: new RegExp(sessionTitle) }).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${sessionSlug}$`));
  expect(JSON.parse((await sessionView).postData() ?? "{}")).toEqual({ e: eventId, i: true });
});

test("a speaker page opened first in a new tab is the visit's entry", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: clientAddress() });
  try {
    const page = await context.newPage();
    const entry = page.waitForRequest(isVisit);
    await page.goto(`/${orgSlug}/${eventSlug}/speakers/${speakerSlug}`);
    const request = await entry;
    expect(JSON.parse(request.postData() ?? "{}")).toEqual({ e: eventId });
    expect((await request.response())?.status()).toBe(204);
  } finally {
    await context.close();
  }
});

test("a browser with Global Privacy Control sends nothing", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true }));
  const visits: Request[] = [];
  page.on("request", (request) => {
    if (isVisit(request)) visits.push(request);
  });
  await page.goto(`/${orgSlug}/${eventSlug}`);
  await expect(page.getByRole("heading", { name: `Visits meetup ${suffix}` })).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(visits).toEqual([]);
});
