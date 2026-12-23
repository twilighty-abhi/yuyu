import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, PrismaClient } from "@prisma/client";
import { expect, test, type Request } from "@playwright/test";

/*
 * The page visit beacon in a real browser (docs/FEATURES.md, "Page visits"):
 * a live event page sends one same-origin POST /api/visits with the event id
 * and the link's utm values, sets no cookie, counts a move to the programme
 * as an internal view, and sends nothing with Global Privacy Control.
 */

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "");
let organisationId: string;
let orgSlug: string;
let eventSlug: string;
let eventId: string;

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
});

test.afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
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
