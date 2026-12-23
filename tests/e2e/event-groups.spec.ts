import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RegistrationMode } from "@prisma/client";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";

// Event groups, organiser side (docs/EVENT_GROUPS.md). One serial story as the
// organisation OWNER: create a group, see why an event can't join, add events
// with roles, change a role, see the grouped event's notice, confirm the
// grouped event refuses a direct sign-up, remove an event, delete the group.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const ownerEmail = `groups-owner-${suffix}@example.test`;
const password = "groups-e2e-password";
const orgSlug = `groups-e2e-${suffix}`;
const groupTitle = `Science Weekend ${suffix}`;
const dayOne = { title: `Day one ${suffix}`, slug: `day-one-${suffix}` };
const workshop = { title: `Soldering workshop ${suffix}`, slug: `workshop-${suffix}` };
const hackathon = { title: `Team hackathon ${suffix}`, slug: `hackathon-${suffix}` };

let ownerId = "";
let organisationId = "";
let groupId = "";
let ipCounter = 10;
const eventIds: Record<string, string> = {};

async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext(options);
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.102.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

/** Picks a role in the Radix select labelled `label`. */
async function pickRole(page: Page, scope: Locator, label: string, role: "Main entry" | "Activity") {
  await scope.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: role, exact: true }).click();
}

async function signIn(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.request.get("/api/auth/session");
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    const emailInput = page.getByRole("textbox", { name: /^Email/ });
    await hydrated(emailInput);
    await emailInput.fill(ownerEmail);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Invalid email or password" });
    await expect.poll(async () => !new URL(page.url()).pathname.startsWith("/login") || (await failed.count()) > 0, { timeout: 60_000 }).toBe(true);
    if (!new URL(page.url()).pathname.startsWith("/login")) return;
    if (attempt === 3) throw new Error("Owner sign-in failed three times");
  }
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
let ownerSession: StorageState | undefined;

async function ownerPage(browser: Browser) {
  if (!ownerSession) {
    const signInContext = await newContext(browser);
    await signIn(await signInContext.newPage());
    ownerSession = await signInContext.storageState();
    await signInContext.close();
  }
  const context = await newContext(browser, { storageState: ownerSession });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, page, errors };
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({
    data: { email: ownerEmail, name: "Groups Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() },
  });
  ownerId = owner.id;
  const organisation = await prisma.organisation.create({
    data: { name: `Groups ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } },
  });
  organisationId = organisation.id;
  const start = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  for (const [index, item] of [dayOne, workshop, hackathon].entries()) {
    const event = await prisma.event.create({
      data: {
        organisationId,
        title: item.title,
        slug: item.slug,
        startDateTime: new Date(start.getTime() + index * 60 * 60 * 1000),
        endDateTime: new Date(start.getTime() + (index + 1) * 60 * 60 * 1000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity: 20,
        registrationMode: item === hackathon ? RegistrationMode.TEAM : RegistrationMode.INDIVIDUAL,
        teamMaxSize: item === hackathon ? 4 : null,
        page: { create: { isPublished: true } },
      },
    });
    eventIds[item.slug] = event.id;
  }
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("1. an organiser creates an event group", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  await page.goto(`/dashboard/${orgSlug}/groups`);
  await expect(page.getByText("No event groups yet")).toBeVisible();
  const open = page.getByRole("button", { name: "New event group" }).first();
  await hydrated(open);
  await open.click();
  const dialog = page.getByRole("dialog", { name: "New event group" });
  await dialog.getByLabel("Title").fill(groupTitle);
  const startLocal = new Date(Date.now() + 29 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const endLocal = new Date(Date.now() + 32 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  await dialog.getByLabel("Starts").fill(`${startLocal}T09:00`);
  await dialog.getByLabel("Ends").fill(`${endLocal}T18:00`);
  await dialog.getByRole("button", { name: "Create group" }).click();
  await page.waitForURL(new RegExp(`/dashboard/${orgSlug}/groups/[^/]+$`), { timeout: 60_000 });
  groupId = new URL(page.url()).pathname.split("/").pop()!;
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  const group = await prisma.eventGroup.findUniqueOrThrow({ where: { id: groupId } });
  expect(group).toMatchObject({ organisationId, isPublished: false, maxPeoplePerBooking: 1, allowChildren: false, maxChildrenPerRegistration: 3, collectMinorDetails: false, minorAgeLimit: 18, activitiesNeedMainEntry: false });
  expect(errors).toEqual([]);
  await context.close();
});

test("2. eligible events join with a role; a team event shows why it can't", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  await page.goto(`/dashboard/${orgSlug}/groups/${groupId}`);
  // The picker starts open while the group has no events; open it otherwise.
  const toggle = page.locator('button[aria-controls="group-add-events"]');
  await hydrated(toggle);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await page.getByText("1 event can't be added").click();
  await expect(page.getByText("It uses team registration.")).toBeVisible();

  const candidates = page.getByRole("list", { name: "Events you can add" });
  await pickRole(page, candidates, `Role for ${dayOne.title}`, "Main entry");
  await candidates.getByRole("button", { name: `Add ${dayOne.title} as main entry` }).click();
  await expect(page.getByRole("list", { name: "Events in this group" }).getByRole("link", { name: dayOne.title })).toBeVisible();

  if (!(await page.getByRole("list", { name: "Events you can add" }).isVisible())) await page.getByRole("button", { name: "Add events", exact: true }).click();
  await page.getByRole("list", { name: "Events you can add" }).getByRole("button", { name: `Add ${workshop.title} as activity` }).click();
  const members = page.getByRole("list", { name: "Events in this group" });
  await expect(members.getByRole("link", { name: workshop.title })).toBeVisible();

  await expect.poll(() => prisma.event.findMany({ where: { eventGroupId: groupId }, select: { slug: true, groupRole: true }, orderBy: { slug: "asc" } })).toEqual([
    { slug: dayOne.slug, groupRole: "MAIN_ENTRY" },
    { slug: workshop.slug, groupRole: "ACTIVITY" },
  ]);

  await pickRole(page, members, `Role of ${workshop.title}`, "Main entry");
  await expect.poll(async () => (await prisma.event.findUniqueOrThrow({ where: { id: eventIds[workshop.slug] } })).groupRole).toBe("MAIN_ENTRY");
  expect(errors).toEqual([]);
  await context.close();
});

test("3. a grouped event shows its group and refuses a direct sign-up", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  await page.goto(`/dashboard/${orgSlug}/event/${eventIds[dayOne.slug]}`);
  await expect(page.getByRole("status").filter({ hasText: "Part of the event group" })).toContainText(groupTitle);
  expect(errors).toEqual([]);

  const visitor = await newContext(browser);
  const response = await visitor.request.post("/api/rsvp", {
    data: { orgSlug, eventSlug: dayOne.slug, guestEmail: `visitor-${suffix}@example.test`, name: "Visiting Person", answers: {} },
  });
  expect(response.ok()).toBe(false);
  expect(await response.text()).toContain("part of an event group");
  expect(await prisma.rSVP.count({ where: { eventId: eventIds[dayOne.slug] } })).toBe(0);
  await visitor.close();
  await context.close();
});

test("4. removing an event and deleting the group leave ordinary events", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  await page.goto(`/dashboard/${orgSlug}/groups/${groupId}`);
  const remove = page.getByRole("button", { name: `Remove ${workshop.title} from the group` });
  await hydrated(remove);
  await remove.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect.poll(async () => (await prisma.event.findUniqueOrThrow({ where: { id: eventIds[workshop.slug] } })).eventGroupId).toBeNull();

  await page.getByRole("button", { name: "Delete group" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete group" }).click();
  await page.waitForURL(new RegExp(`/dashboard/${orgSlug}/groups$`), { timeout: 60_000 });
  expect(await prisma.eventGroup.count({ where: { id: groupId } })).toBe(0);
  const dayOneAfter = await prisma.event.findUniqueOrThrow({ where: { id: eventIds[dayOne.slug] } });
  expect(dayOneAfter).toMatchObject({ eventGroupId: null, groupRole: null });
  expect(errors).toEqual([]);
  await context.close();
});
