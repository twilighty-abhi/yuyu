import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, MembershipRole, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page, type Request } from "@playwright/test";

/*
 * Registration form counting on an event group's page in a real browser
 * (docs/EVENT_GROUPS.md, "Registration form"): opening the page, starting,
 * a blocked Register, leaving and booking later each send one small
 * same-origin POST /api/form-events with the group id (`g`), the step and
 * question references only. Everything in a child's part of the form is the
 * one shared "b:children" (a group question asked of a child keeps its key),
 * nothing typed ever appears in those bodies, and the booking carries
 * `funnel: true`. Do Not Track and an organiser on their own page send
 * nothing. The group's dashboard page shows both cards, and a grouped
 * event's Analytics tab points to it.
 */

test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = "group-form-funnel-password";
const ownerEmail = `gff-owner-${suffix}@example.test`;
const orgSlug = `gff-org-${suffix}`;
const groupSlug = `gff-weekend-${suffix}`;
const groupTitle = `Form weekend ${suffix}`;
const mainTitle = `Weekend entry ${suffix}`;

let organisationId = "";
let groupId = "";
let eventId = "";
let ownerId = "";
let ipCounter = 10;

/** Text typed by the visitor; it must never leave the browser except as the booking itself. */
const secret = randomUUID().replace(/-/g, "").slice(0, 10);
const TYPED_NAME = `Sentinel Parent ${secret}`;
const TYPED_CHILD = `Sentinel Child ${secret}`;
const TYPED_EMAIL = `sentinel-${secret}@example.test`;
const TYPED_ANSWER = `Sentinel answer peanuts ${secret}`;
const TYPED_SIZE = `Sentinel size ${secret}`;
const TYPED = [TYPED_NAME, TYPED_CHILD, TYPED_EMAIL, TYPED_ANSWER, TYPED_SIZE, secret, "Sentinel"];
const MESSAGE_KEYS = ["g", "k", "l", "x", "p", "v", "n"];

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

async function newPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  // A desktop browser's user agent: the headless shell's "HeadlessChrome" is skipped as a crawler by the server.
  const context = await browser.newContext({ userAgent: DESKTOP_UA });
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.18.44.${(ipCounter++ % 240) + 10}` });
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

const isFormEvent = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/form-events";
const isAction = (request: Request) => request.method() === "POST" && Boolean(request.headers()["next-action"]);
const bodyOf = (request: Request) => JSON.parse(request.postData() ?? "{}") as Record<string, unknown>;

function watchFormEvents(page: Page) {
  const events: Request[] = [];
  page.on("request", (request) => {
    if (isFormEvent(request)) events.push(request);
  });
  return events;
}

/** Waits until the form events sent so far include one of kind `k`. */
async function waitForStep(events: Request[], k: string) {
  await expect.poll(() => events.map((request) => bodyOf(request).k), { timeout: 15_000 }).toContain(k);
  return events.find((request) => bodyOf(request).k === k)!;
}

/** The tab is hidden (switched away, phone locked): the tracker reports where the visitor stopped. */
async function hideTab(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete (document as { visibilityState?: unknown }).visibilityState;
  });
}

function registrationForm(page: Page) {
  return page.locator("form").filter({ has: page.getByRole("checkbox", { name: /^I'm also registering my child/ }) });
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Group Form Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  ownerId = owner.id;
  organisationId = (await prisma.organisation.create({ data: { name: `Group form ${suffix}`, slug: orgSlug } })).id;
  await prisma.membership.create({ data: { userId: owner.id, organisationId, role: MembershipRole.OWNER } });
  const start = new Date(Date.now() + 30 * 24 * 3_600_000);
  const group = await prisma.eventGroup.create({
    data: {
      organisationId,
      title: groupTitle,
      slug: groupSlug,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 10 * 3_600_000),
      timezone: "UTC",
      isPublished: true,
      allowChildren: true,
      maxChildrenPerRegistration: 3,
      collectMinorDetails: false,
      fields: {
        create: [
          { key: "dietary", label: "Dietary needs", type: RegistrationFieldType.TEXT, required: true, sortOrder: 0, askPer: GroupQuestionScope.BOOKING },
          { key: "tshirt", label: "T-shirt size", type: RegistrationFieldType.TEXT, sortOrder: 1, askPer: GroupQuestionScope.PERSON, settings: { askChildren: true } },
        ],
      },
    },
  });
  groupId = group.id;
  eventId = (
    await prisma.event.create({
      data: {
        organisationId,
        title: mainTitle,
        slug: `${groupSlug}-entry`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 2 * 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity: 50,
        eventGroupId: groupId,
        groupRole: EventGroupRole.MAIN_ENTRY,
        page: { create: { isPublished: true } },
      },
    })
  ).id;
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
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("a visitor's use of the group form is counted with question references, children as one, and never what they typed", async ({ browser }) => {
  const { page, close } = await newPage(browser);
  const events = watchFormEvents(page);
  const actions: Request[] = [];
  page.on("request", (request) => {
    if (isAction(request)) actions.push(request);
  });
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  const form = registrationForm(page);
  const withChildren = form.getByRole("checkbox", { name: /^I'm also registering my child/ });
  await hydrated(withChildren);

  const open = await waitForStep(events, "open");
  expect(bodyOf(open)).toEqual({ g: groupId, k: "open" });
  expect(open.headers()["cookie"]).toBeUndefined();
  const openResponse = await open.response();
  expect(openResponse?.status()).toBe(204);
  expect(openResponse?.headers()["set-cookie"]).toBeUndefined();

  const you = form.locator('[data-person="contact"]');
  await you.getByLabel("Name", { exact: true }).fill(TYPED_NAME);
  expect(bodyOf(await waitForStep(events, "start"))).toEqual({ g: groupId, k: "start" });

  // Register with the email, a required question, the events, the child's name and the consent missing.
  await withChildren.check();
  const child = form.getByRole("region", { name: "Child 1" });
  await expect(child).toBeVisible();
  await form.getByRole("button", { name: "Register me and 1 child" }).click();
  const blocked = bodyOf(await waitForStep(events, "blocked"));
  expect(blocked).toEqual({ g: groupId, k: "blocked", v: ["b:email", "q:dietary", "b:events", "b:children", "b:consent"], n: true });

  // In the child's part: a group question keeps its key, the child's name is the shared "children".
  await child.getByRole("textbox", { name: /^T-shirt size/ }).fill(TYPED_SIZE);
  await child.getByLabel("Child's name").fill(TYPED_CHILD);
  await hideTab(page);
  const abandon = bodyOf(await waitForStep(events, "abandon"));
  expect(abandon).toEqual({ g: groupId, k: "abandon", l: "b:children", x: "q:tshirt" });

  // Nothing about a child's number or name is kept in this tab's storage.
  const stored = await page.evaluate(() => Object.keys(window.sessionStorage).filter((key) => key.startsWith("yy-form:")).map((key) => [key, window.sessionStorage.getItem(key)]));
  expect(stored).toHaveLength(1);
  expect(stored[0]![0]).toMatch(new RegExp(`^yy-form:g:${groupId}:\\d{4}-\\d{2}-\\d{2}$`));
  const state = JSON.parse(stored[0]![1] ?? "{}") as Record<string, unknown>;
  expect(state.t).toEqual({ l: "child:__name", x: "child:tshirt" });
  expect(state.a).toEqual({ l: "b:children", x: "q:tshirt" });
  for (const value of TYPED) expect(stored[0]![1]).not.toContain(value);

  // Coming back and booking withdraws the report.
  await you.getByLabel("Email", { exact: true }).fill(TYPED_EMAIL);
  await you.getByRole("textbox", { name: /^Dietary needs/ }).fill(TYPED_ANSWER);
  await you.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  await form.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();
  await form.getByRole("button", { name: "Register me and 1 child" }).click();
  await expect(page.getByText("You're registered: 2 passes")).toBeVisible({ timeout: 60_000 });
  const resume = bodyOf(await waitForStep(events, "resume"));
  expect(resume).toEqual({ g: groupId, k: "resume", p: { l: "b:children", x: "q:tshirt" } });
  await page.waitForTimeout(500);

  expect(events.map((request) => bodyOf(request).k)).toEqual(["open", "start", "blocked", "abandon", "resume"]);
  for (const request of events) {
    const raw = request.postData() ?? "";
    expect(raw.length).toBeLessThan(1_024);
    for (const value of TYPED) expect(raw).not.toContain(value);
    expect(Object.keys(bodyOf(request)).every((key) => MESSAGE_KEYS.includes(key))).toBe(true);
  }

  // The booking carries the flag; what was typed is only in the booking's own fields.
  const bookings = actions.filter((request) => (request.postData() ?? "").includes(TYPED_EMAIL));
  expect(bookings).toHaveLength(1);
  expect(bookings[0]!.postData() ?? "").toContain('"funnel":true');
  await close();
});

test("a browser with Do Not Track sends nothing and does not flag its booking", async ({ browser }) => {
  const { page, close } = await newPage(browser);
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "doNotTrack", { get: () => "1" }));
  const events = watchFormEvents(page);
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  const form = registrationForm(page);
  const name = form.getByLabel("Name", { exact: true });
  await hydrated(name);
  await name.fill("Private Visitor");
  await form.getByLabel("Email", { exact: true }).fill(`gff-dnt-${suffix}@example.test`);
  await form.getByRole("textbox", { name: /^Dietary needs/ }).fill("None");
  await form.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  const action = page.waitForRequest(isAction);
  await form.getByRole("button", { name: "Register", exact: true }).click();
  expect((await action).postData() ?? "").not.toContain('"funnel"');
  await page.waitForURL(/\/pass\/[A-Za-z0-9_-]+/, { timeout: 60_000 });
  await page.waitForTimeout(1_000);
  expect(events).toEqual([]);
  await close();
});

test("an owner sends nothing on their own group page, and the dashboard shows the form cards", async ({ browser }) => {
  const { page, close } = await newPage(browser);
  await signIn(page, ownerEmail);
  const events = watchFormEvents(page);
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  const form = registrationForm(page);
  const name = form.getByLabel("Name", { exact: true });
  await hydrated(name);
  await name.fill("Organiser test");
  await form.getByRole("button", { name: "Register", exact: true }).click();
  await page.waitForTimeout(1_000);
  expect(events).toEqual([]);

  // Counts reach the tables through the once-a-minute scheduler; seed a past day directly.
  const day = new Date(Date.UTC(2026, 0, 10));
  await prisma.eventGroupFormDailyStat.create({ data: { groupId, day, opened: 14, started: 10, blocked: 5, submitted: 7, registered: 6, existing: 1, abandoned: 7 } });
  await prisma.eventGroupFormFieldDailyStat.createMany({
    data: [
      { groupId, day, fieldKey: "@children", lastTouched: 4, furthest: 4, blocked: 3 },
      { groupId, day, fieldKey: "dietary", lastTouched: 3, furthest: 3, blocked: 4 },
    ],
  });
  await page.goto(`/dashboard/${orgSlug}/groups/${groupId}`);
  const funnel = page.getByRole("region", { name: "Registration form", exact: true });
  await expect(funnel).toBeVisible({ timeout: 60_000 });
  await expect(funnel.getByText("Opened the form")).toBeVisible();
  await expect(funnel.getByText("Sent with an email that already has a booking")).toBeVisible();
  const stops = page.getByRole("region", { name: "Where people stop", exact: true });
  await expect(stops).toBeVisible();
  await expect(stops.getByRole("rowheader", { name: "Children" })).toBeVisible();
  await expect(stops.getByRole("rowheader", { name: "Dietary needs" })).toBeVisible();

  // The grouped event's own Analytics tab points to the group's page instead.
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=analytics`);
  const note = page.getByRole("region", { name: "Registration form", exact: true });
  await expect(note).toBeVisible({ timeout: 60_000 });
  await expect(note.getByRole("link", { name: "See them on the group's page" })).toHaveAttribute("href", `/dashboard/${orgSlug}/groups/${groupId}`);
  await expect(page.getByRole("region", { name: "Where people stop", exact: true })).toHaveCount(0);
  await close();
});
