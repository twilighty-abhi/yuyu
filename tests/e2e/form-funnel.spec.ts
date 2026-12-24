import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";

/*
 * Registration form counting in a real browser (docs/FEATURES.md,
 * "Registration form"): opening the dialog, starting, a blocked Register,
 * closing the dialog and registering later each send one small same-origin
 * POST /api/form-events with question references only; nothing the visitor
 * types ever appears in those bodies, or in /api/rsvp outside its own fields;
 * a browser with Global Privacy Control and an organiser previewing their
 * event send nothing; and the event Analytics tab shows both cards.
 */

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "");
const password = "form-funnel-journey-password";
const ownerEmail = `form-funnel-owner-${suffix}@example.test`;
const title = `Form funnel meetup ${suffix}`;
let organisationId: string;
let orgSlug: string;
let eventSlug: string;
let eventId: string;

/** Text typed by the visitor; it must never leave the browser except as the registration itself. */
const secret = randomUUID().replace(/-/g, "").slice(0, 10);
const TYPED_NAME = `Sentinel Name ${secret}`;
const TYPED_EMAIL = `sentinel-${secret}@example.test`;
const TYPED_ANSWER = `Sentinel answer peanuts ${secret}`;
const TYPED = [TYPED_NAME, TYPED_EMAIL, TYPED_ANSWER, secret, "Sentinel"];

test.beforeAll(async () => {
  orgSlug = `e2e-form-${suffix}`;
  eventSlug = `form-${suffix}`;
  organisationId = (await prisma.organisation.create({ data: { name: `E2E Form ${suffix}`, slug: orgSlug } })).id;
  const start = new Date("2030-04-01T18:00:00.000Z");
  eventId = (
    await prisma.event.create({
      data: {
        organisationId,
        title,
        slug: eventSlug,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
        registrationForm: {
          create: {
            fields: {
              create: [
                { key: "dietary", label: "Dietary needs", type: RegistrationFieldType.TEXT, required: true, sortOrder: 0 },
                { key: "company", label: "Company", type: RegistrationFieldType.TEXT, sortOrder: 1 },
              ],
            },
          },
        },
      },
    })
  ).id;
  await prisma.user.create({
    data: {
      email: ownerEmail,
      name: "Form Owner",
      passwordHash: await bcrypt.hash(password, 12),
      emailVerified: new Date(),
      memberships: { create: { organisationId, role: MembershipRole.OWNER } },
    },
  });
});

test.afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { email: ownerEmail } });
  await prisma.$disconnect();
});

/** Each browser context gets its own client address in 198.18.36.x (CI trusts cf-connecting-ip). */
let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.36.${(ipCounter++ % 240) + 10}` });
test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders(clientAddress());
});

const isFormEvent = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/form-events";
const isRsvp = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/rsvp";
const bodyOf = (request: Request) => JSON.parse(request.postData() ?? "{}") as Record<string, unknown>;

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function openDialog(page: Page) {
  const open = page.getByRole("button", { name: /^Register/ }).first();
  await hydrated(open);
  await open.click();
  const dialog = page.getByRole("dialog", { name: `Register for ${title}` });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Waits until the form events sent so far include one of kind `k`. */
async function waitForStep(events: Request[], k: string) {
  await expect.poll(() => events.map((request) => bodyOf(request).k), { timeout: 15_000 }).toContain(k);
  return events.find((request) => bodyOf(request).k === k)!;
}

test("a visitor's use of the form is counted step by step, with question references and never what they typed", async ({ page }) => {
  const events: Request[] = [];
  const rsvps: Request[] = [];
  page.on("request", (request) => {
    if (isFormEvent(request)) events.push(request);
    if (isRsvp(request)) rsvps.push(request);
  });
  await page.goto(`/${orgSlug}/${eventSlug}`);
  let dialog = await openDialog(page);

  const open = await waitForStep(events, "open");
  expect(bodyOf(open)).toEqual({ e: eventId, k: "open" });
  expect(open.headers()["cookie"]).toBeUndefined();
  const openResponse = await open.response();
  expect(openResponse?.status()).toBe(204);
  expect(openResponse?.headers()["set-cookie"]).toBeUndefined();

  await dialog.getByRole("textbox", { name: /^Name/ }).fill(TYPED_NAME);
  expect(bodyOf(await waitForStep(events, "start"))).toEqual({ e: eventId, k: "start" });

  // Register with the email and a required question empty: the form asks for a fix.
  await dialog.getByRole("button", { name: "Register", exact: true }).click();
  const blocked = bodyOf(await waitForStep(events, "blocked"));
  expect(blocked).toEqual({ e: eventId, k: "blocked", v: ["b:email", "q:dietary"], n: true });

  // Closing the dialog is leaving the form: where the visitor was is reported once.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const abandon = bodyOf(await waitForStep(events, "abandon"));
  expect(abandon).toEqual({ e: eventId, k: "abandon", l: "b:email", x: "b:email" });

  // Coming back in the same tab: no second "open" or "start", and registering withdraws the report.
  dialog = await openDialog(page);
  await dialog.getByRole("textbox", { name: /^Name/ }).fill(TYPED_NAME);
  await dialog.getByRole("textbox", { name: /^Email/ }).fill(TYPED_EMAIL);
  await dialog.getByRole("textbox", { name: /^Dietary needs/ }).fill(TYPED_ANSWER);
  await dialog.getByRole("button", { name: "Register", exact: true }).click();
  await expect(dialog.getByText("Check your email.", { exact: true })).toBeVisible({ timeout: 60_000 });
  const resume = bodyOf(await waitForStep(events, "resume"));
  expect(resume).toEqual({ e: eventId, k: "resume", p: { l: "b:email", x: "b:email" } });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);

  expect(events.map((request) => bodyOf(request).k)).toEqual(["open", "start", "blocked", "abandon", "resume"]);
  for (const request of events) {
    const raw = request.postData() ?? "";
    expect(raw.length).toBeLessThan(1_024);
    for (const value of TYPED) expect(raw).not.toContain(value);
    expect(Object.keys(bodyOf(request)).every((key) => ["e", "k", "l", "x", "p", "v", "n"].includes(key))).toBe(true);
  }

  // The registration carries the flag; what was typed appears only in its own fields.
  expect(rsvps).toHaveLength(1);
  const { name, guestEmail, answers, ...rest } = bodyOf(rsvps[0]!);
  expect(name).toBe(TYPED_NAME);
  expect(guestEmail).toBe(TYPED_EMAIL);
  expect(answers).toMatchObject({ dietary: TYPED_ANSWER });
  expect(rest).toMatchObject({ funnel: true, orgSlug, eventSlug });
  for (const value of TYPED) expect(JSON.stringify(rest)).not.toContain(value);
});

test("a browser with Global Privacy Control sends nothing and does not flag its registration", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true }));
  const events: Request[] = [];
  page.on("request", (request) => {
    if (isFormEvent(request)) events.push(request);
  });
  await page.goto(`/${orgSlug}/${eventSlug}`);
  const dialog = await openDialog(page);
  await dialog.getByRole("textbox", { name: /^Name/ }).fill("Private Visitor");
  await dialog.getByRole("textbox", { name: /^Email/ }).fill(`gpc-${suffix}@example.test`);
  await dialog.getByRole("textbox", { name: /^Dietary needs/ }).fill("None");
  const rsvp = page.waitForRequest(isRsvp);
  await dialog.getByRole("button", { name: "Register", exact: true }).click();
  expect(bodyOf(await rsvp)).not.toHaveProperty("funnel");
  await page.waitForTimeout(1_000);
  expect(events).toEqual([]);
});

test("an organiser previewing their own event sends nothing, and the Analytics tab shows the form cards", async ({ page }) => {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  const events: Request[] = [];
  page.on("request", (request) => {
    if (isFormEvent(request)) events.push(request);
  });
  await page.goto(`/${orgSlug}/${eventSlug}`);
  const dialog = await openDialog(page);
  await dialog.getByRole("textbox", { name: /^Dietary needs/ }).fill("Organiser test");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1_000);
  expect(events).toEqual([]);

  // Counts reach the tables through the once-a-minute scheduler; seed a past day directly.
  const day = new Date(Date.UTC(2026, 0, 10));
  await prisma.eventFormDailyStat.create({ data: { eventId, day, opened: 12, started: 9, blocked: 4, submitted: 6, registered: 5, mobileRegistered: 2, abandoned: 4 } });
  await prisma.eventFormFieldDailyStat.createMany({
    data: [
      { eventId, day, fieldKey: "dietary", lastTouched: 3, furthest: 3, blocked: 4 },
      { eventId, day, fieldKey: "@email", lastTouched: 1, furthest: 1, blocked: 0 },
    ],
  });
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=analytics`);
  const funnel = page.getByRole("region", { name: "Registration form", exact: true });
  await expect(funnel).toBeVisible({ timeout: 60_000 });
  await expect(funnel.getByText("Opened the form")).toBeVisible();
  const stops = page.getByRole("region", { name: "Where people stop", exact: true });
  await expect(stops).toBeVisible();
  await expect(stops.getByRole("rowheader", { name: "Dietary needs" })).toBeVisible();
  await expect(stops.getByRole("rowheader", { name: "Other questions" })).toBeVisible();
});
