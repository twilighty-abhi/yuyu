import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, MembershipRole, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

// Guests · People on an event in an event group (docs/EVENT_GROUPS.md): the
// list opens without an error, the group-answer filter starts at "Any answer"
// (it used to start as "all", which the server refused with "Invalid input."),
// and choosing an answer filters the guests.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `answer-filter-${suffix}`;
const groupSlug = `food-fest-${suffix}`;
const groupTitle = `Food Fest ${suffix}`;
const ownerEmail = `answer-owner-${suffix}@example.test`;
const password = "answer-filter-e2e-password";
const guests = [
  { name: "Veg Visitor", email: `answer-veg-${suffix}@example.test`, meal: "Vegetarian" },
  { name: "Fish Visitor", email: `answer-fish-${suffix}@example.test`, meal: "Fish" },
];

let organisationId = "";
let ownerId = "";
let eventId = "";
let ipCounter = 10;

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  // Its own client address block, so per-address limits never couple specs.
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.18.26.${ipCounter++}` });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, errors, close: () => context.close() };
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signIn(page: Page) {
  await page.request.get("/api/auth/csrf");
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    const email = page.getByRole("textbox", { name: /^Email/ });
    await hydrated(email);
    await email.fill(ownerEmail);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Invalid email or password" });
    await expect.poll(async () => !new URL(page.url()).pathname.startsWith("/login") || (await failed.count()) > 0, { timeout: 60_000 }).toBe(true);
    if (!new URL(page.url()).pathname.startsWith("/login")) return;
    if (attempt === 3) throw new Error("Owner sign-in failed three times");
  }
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Answer filter ${suffix}`, slug: orgSlug } })).id;
  ownerId = (
    await prisma.user.create({
      data: { email: ownerEmail, name: "Answer Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
    })
  ).id;
  const start = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: {
      organisationId,
      title: groupTitle,
      slug: groupSlug,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 6 * 60 * 60 * 1000),
      timezone: "UTC",
      isPublished: true,
      fields: { create: { key: "meal", label: "Meal", type: RegistrationFieldType.RADIO, required: true, options: ["Vegetarian", "Fish"], askPer: GroupQuestionScope.PERSON, sortOrder: 1 } },
    },
  });
  eventId = (
    await prisma.event.create({
      data: {
        organisationId,
        title: `Food Fest entry ${suffix}`,
        slug: `entry-${suffix}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 6 * 60 * 60 * 1000),
        timezone: "UTC",
        location: "Town Square",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        eventGroupId: group.id,
        groupRole: EventGroupRole.MAIN_ENTRY,
        page: { create: { isPublished: true } },
      },
    })
  ).id;
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.outboxMessage.deleteMany({ where: { organisationId } }).catch(() => undefined);
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("1. two visitors register with different answers", async ({ browser }) => {
  for (const guest of guests) {
    const { page, errors, close } = await newPage(browser);
    await page.goto(`/${orgSlug}/g/${groupSlug}`);
    const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Register", exact: true }) });
    const name = form.getByLabel("Name", { exact: true });
    await hydrated(name);
    await name.fill(guest.name);
    await form.getByLabel("Email", { exact: true }).fill(guest.email);
    await form.getByRole("radio", { name: guest.meal }).check();
    await form.getByRole("checkbox", { name: new RegExp(`Food Fest entry ${suffix}`) }).check();
    await form.getByRole("button", { name: "Register", exact: true }).click();
    await page.waitForURL(/\/pass\/[A-Za-z0-9_-]+/, { timeout: 60_000 });
    expect(errors).toEqual([]);
    await close();
  }
});

test("2. the guest list opens without an error and filters by a group answer", async ({ browser }) => {
  const { page, errors, close } = await newPage(browser);
  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=guests&sub=people`);
  await expect(page.getByTitle(guests[0]!.name, { exact: true })).toBeVisible();
  await expect(page.getByTitle(guests[1]!.name, { exact: true })).toBeVisible();
  await expect(page.getByText("Invalid input.")).toHaveCount(0);
  const answer = page.locator("#guest-answer");
  await expect(answer).toHaveText(/Any answer/);
  await expect(page).not.toHaveURL(/answer=/);

  await hydrated(answer);
  await answer.click();
  await page.getByRole("option", { name: "Vegetarian" }).click();
  await expect(page).toHaveURL(/answer=/);
  await expect(page.getByTitle(guests[0]!.name, { exact: true })).toBeVisible();
  await expect(page.getByTitle(guests[1]!.name, { exact: true })).toHaveCount(0);
  await expect(page.getByText("Invalid input.")).toHaveCount(0);
  expect(errors).toEqual([]);
  await close();
});
