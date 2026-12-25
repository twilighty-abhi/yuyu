import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * On-the-spot registration (docs/FEATURES.md): an owner turns on walk-ins for
 * an individual event outside a group, adds a walk-in at the desk with an
 * Ask at the door question, makes the door registration QR, and a guest on a
 * phone registers through it after online registration closed and lands on
 * their ticket. A replaced link is a plain 404.
 */
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `spot-e2e-${suffix}`;
const eventSlug = `drop-in-${suffix}`;
const password = "on-the-spot-browser-password";
const ownerEmail = `spot-owner-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
const userIds: string[] = [];
let ipCounter = 30;
let doorUrl = "";

async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext(options);
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.107.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signIn(page: Page, email: string) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Spot ${suffix}`, slug: orgSlug } })).id;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Drop-in workshop ${suffix}`,
      slug: eventSlug,
      startDateTime: new Date(Date.now() + 20 * 60 * 1000),
      endDateTime: new Date(Date.now() + 4 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: 30,
      // Online registration has closed: the door QR still works.
      registrationClosesAt: new Date(Date.now() - 60 * 1000),
      page: { create: { isPublished: true } },
      registrationForm: {
        create: {
          fields: {
            create: [
              { key: "shirt", label: "T-shirt size", type: RegistrationFieldType.RADIO, required: true, options: ["S", "M", "L"], sortOrder: 1 },
              { key: "company", label: "Company", type: RegistrationFieldType.TEXT, required: true, sortOrder: 2 },
            ],
          },
        },
      },
    },
  });
  eventId = event.id;
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Spot owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } } });
  userIds.push(owner.id);
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.outboxMessage.deleteMany({ where: { organisationId } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

test("an owner turns on walk-ins, marks a door question and adds a walk-in at the desk", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, ownerEmail);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=check-in`);
  const entry = page.getByRole("combobox", { name: "Entry" });
  await hydrated(entry);
  // The app's Dropdown (components/ui/select.tsx) is a listbox: open it, then pick the option.
  await entry.click();
  await page.getByRole("option", { name: "Walk-in only", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Entry: Walk-in only." }).first()).toBeAttached();
  await expect.poll(async () => (await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).entryMode).toBe("WALK_IN");

  // Ask at the door, on the T-shirt question only (stored in the question's settings).
  const shirt = await prisma.eventRegistrationField.findFirstOrThrow({ where: { form: { eventId }, key: "shirt" } });
  await prisma.eventRegistrationField.update({ where: { id: shirt.id }, data: { settings: { askAtDoor: true } } });

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  const add = page.getByRole("button", { name: "Add walk-in" });
  await hydrated(add);
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add walk-in" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Company")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add and check in" }).click();
  await expect(dialog.getByText("Enter a name.")).toBeVisible();
  await dialog.getByRole("textbox", { name: "Name" }).fill("Rowan Walker");
  await dialog.getByRole("textbox", { name: /Email/ }).fill(`rowan-${suffix}@example.test`);
  await dialog.getByRole("radio", { name: "M", exact: true }).check();
  await dialog.getByRole("button", { name: "Add and check in" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "Rowan Walker" }).first()).toBeVisible();

  const row = await prisma.rSVP.findFirstOrThrow({ where: { eventId, guestName: "Rowan Walker" }, include: { answers: { include: { field: true } } } });
  expect(row).toMatchObject({ status: "CONFIRMED", isWalkIn: true, registeredAtDoor: false });
  expect(row.checkedInAt).not.toBeNull();
  expect(row.answers.map((answer) => [answer.field.key, answer.valueText])).toEqual([["shirt", "M"]]);
  await context.close();
});

test("the owner makes the door registration QR and a guest registers on their phone", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, ownerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=check-in`);
  const create = page.getByRole("button", { name: "Create door registration QR" });
  await hydrated(create);
  await create.click();
  const linkField = page.getByRole("textbox", { name: "New door registration link" });
  await expect(linkField).toBeVisible();
  doorUrl = await linkField.inputValue();
  expect(doorUrl).toMatch(new RegExp(`/${orgSlug}/${eventSlug}/door\\?k=[A-Za-z0-9_-]{43}$`));
  await expect(page.getByRole("button", { name: "Download QR code (PNG)" })).toBeVisible();
  const key = new URL(doorUrl).searchParams.get("k")!;
  expect(await prisma.eventDoorRegistration.count({ where: { eventId, keyHash: { not: key } } })).toBe(1);
  await context.close();

  const phone = await newContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true });
  const guest = await phone.newPage();
  const response = await guest.goto(new URL(doorUrl).pathname + new URL(doorUrl).search);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(response?.headers()["cache-control"]).toContain("no-store");
  await expect(guest.getByRole("heading", { name: `Drop-in workshop ${suffix}` })).toBeVisible();
  const register = guest.getByRole("button", { name: "Register" });
  await hydrated(register);
  await guest.getByRole("textbox", { name: "Name" }).fill("Kai Phone");
  await guest.getByRole("radio", { name: "L", exact: true }).check();
  await register.click();
  await expect(guest).toHaveURL(/\/ticket\//, { timeout: 30_000 });
  const ticket = await prisma.rSVP.findFirstOrThrow({ where: { eventId, guestName: "Kai Phone" } });
  expect(ticket).toMatchObject({ status: "CONFIRMED", isWalkIn: true, registeredAtDoor: true, checkedInAt: null });
  expect(guest.url()).toContain(ticket.checkInToken);

  // With an email the ticket is only emailed, and the page says so.
  const second = await phone.newPage();
  await second.goto(new URL(doorUrl).pathname + new URL(doorUrl).search);
  const registerAgain = second.getByRole("button", { name: "Register" });
  await hydrated(registerAgain);
  await second.getByRole("textbox", { name: "Name" }).fill("Lee Phone");
  await second.getByRole("textbox", { name: /^Email/ }).fill(`lee-${suffix}@example.test`);
  await second.getByRole("radio", { name: "S", exact: true }).check();
  await registerAgain.click();
  await expect(second.getByRole("heading", { name: "Check your email" })).toBeVisible({ timeout: 30_000 });
  await expect(second).not.toHaveURL(/\/ticket\//);
  expect(await prisma.rSVP.findFirstOrThrow({ where: { eventId, guestEmail: `lee-${suffix}@example.test` } })).toMatchObject({ status: "CONFIRMED", registeredAtDoor: true });
  await phone.close();
});

test("a replaced door link is a plain 404", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, ownerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=check-in`);
  const replace = page.getByRole("button", { name: "Replace link" });
  await hydrated(replace);
  await replace.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Replace link" }).click();
  await expect(page.getByRole("textbox", { name: "New door registration link" })).toBeVisible();
  const old = new URL(doorUrl);
  const response = await page.goto(old.pathname + old.search);
  expect(response?.status()).toBe(404);
  await context.close();
});
