import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, PrismaClient, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

// Event-group passes, visitor side (docs/EVENT_GROUPS.md). One serial story on
// a published group with a main entry and a one-place activity: a visitor
// registers and lands on their pass with a QR; a second visitor is waitlisted
// for the activity; the first cancels it from the emailed manage link; the
// second is promoted.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `passes-e2e-${suffix}`;
const groupSlug = `science-day-${suffix}`;
const groupTitle = `Family Science Day ${suffix}`;
const mainTitle = `Science Day entry ${suffix}`;
const activityTitle = `Rocket workshop ${suffix}`;
const first = { name: "Asha Visitor", email: `passes-first-${suffix}@example.test`, badge: "Asha" };
const second = { name: "Ben Visitor", email: `passes-second-${suffix}@example.test`, badge: "Ben" };

let organisationId = "";
let groupId = "";
let activityId = "";
let ipCounter = 10;

async function newPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.103.${ipCounter++}` });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, close: () => context.close(), errors };
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function manageTokenFor(contactEmail: string): Promise<string> {
  const booking = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: groupId, contactEmail } } });
  const messages = await prisma.outboxMessage.findMany({ where: { kind: "group-booking" }, orderBy: { createdAt: "desc" } });
  const payload = messages.map((row) => row.payload as { bookingId?: string; manageToken?: string }).find((row) => row.bookingId === booking.id);
  if (!payload?.manageToken) throw new Error("No booking email queued");
  return payload.manageToken;
}

async function register(page: Page, visitor: typeof first, events: string[]) {
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  // The page also has a "Lost your pass?" form with its own Email field.
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Register", exact: true }) });
  const name = form.getByLabel("Name", { exact: true });
  await hydrated(name);
  await name.fill(visitor.name);
  await form.getByLabel("Email", { exact: true }).fill(visitor.email);
  await form.getByLabel("Name on badge").fill(visitor.badge);
  for (const title of events) await form.getByRole("checkbox", { name: new RegExp(title) }).check();
  await form.getByRole("button", { name: "Register", exact: true }).click();
  await page.waitForURL(/\/pass\/[A-Za-z0-9_-]+/, { timeout: 60_000 });
}

function eventCard(page: Page, title: string) {
  return page.getByRole("listitem").filter({ hasText: title });
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Passes ${suffix}`, slug: orgSlug } });
  organisationId = organisation.id;
  const start = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: {
      organisationId,
      title: groupTitle,
      slug: groupSlug,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 10 * 60 * 60 * 1000),
      timezone: "UTC",
      isPublished: true,
      fields: { create: { key: "badge", label: "Name on badge", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 1 } },
    },
  });
  groupId = group.id;
  const make = (title: string, role: EventGroupRole, capacity: number | null, offsetHours: number) =>
    prisma.event.create({
      data: {
        organisationId,
        title,
        slug: `${role === EventGroupRole.MAIN_ENTRY ? "entry" : "workshop"}-${suffix}`,
        startDateTime: new Date(start.getTime() + offsetHours * 60 * 60 * 1000),
        endDateTime: new Date(start.getTime() + (offsetHours + 2) * 60 * 60 * 1000),
        timezone: "UTC",
        location: "Community Hall",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity,
        eventGroupId: groupId,
        groupRole: role,
        page: { create: { isPublished: true } },
      },
    });
  await make(mainTitle, EventGroupRole.MAIN_ENTRY, null, 0);
  activityId = (await make(activityTitle, EventGroupRole.ACTIVITY, 1, 2)).id;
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
  await prisma.$disconnect();
});

test("1. a visitor registers on the group page and gets one pass with a QR", async ({ browser }) => {
  const { page, close, errors } = await newPage(browser);
  await register(page, first, [mainTitle, activityTitle]);
  await expect(page.getByRole("heading", { name: first.name })).toBeVisible();
  await expect(page.locator("article svg").first()).toBeVisible();
  await expect(eventCard(page, mainTitle)).toContainText("Confirmed");
  await expect(eventCard(page, activityTitle)).toContainText("Confirmed");
  // The pass page shows neither the contact's email nor a manage link.
  await expect(page.locator("body")).not.toContainText(first.email);
  await expect(page.locator('a[href*="/pass/manage/"]')).toHaveCount(0);
  expect(errors).toEqual([]);
  await close();
});

test("2. a second visitor is waitlisted for the full activity only", async ({ browser }) => {
  const { page, close, errors } = await newPage(browser);
  await register(page, second, [mainTitle, activityTitle]);
  await expect(eventCard(page, mainTitle)).toContainText("Confirmed");
  await expect(eventCard(page, activityTitle)).toContainText("Waitlisted");
  expect(errors).toEqual([]);
  await close();
});

test("3. cancelling from the manage link promotes the waitlist", async ({ browser }) => {
  const { page, close, errors } = await newPage(browser);
  await page.goto(`/pass/manage/${await manageTokenFor(first.email)}`);
  const cancel = page.getByRole("button", { name: `Cancel ${first.name}'s place at ${activityTitle}` });
  await hydrated(cancel);
  await cancel.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel place" }).click();
  await expect.poll(async () => {
    const rows = await prisma.rSVP.findMany({ where: { eventId: activityId }, select: { status: true, pass: { select: { booking: { select: { contactEmail: true } } } } } });
    return rows.map((row) => `${row.pass?.booking.contactEmail}:${row.status}`);
  }, { timeout: 30_000 }).toEqual([`${second.email}:${RsvpStatus.CONFIRMED}`]);

  const pass = await prisma.pass.findFirstOrThrow({ where: { eventGroupId: groupId, booking: { contactEmail: second.email } } });
  await page.goto(`/pass/${pass.viewToken}`);
  await expect(eventCard(page, activityTitle)).toContainText("Confirmed");
  expect(errors).toEqual([]);
  await close();
});
