import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, PrismaClient, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { expect, test, type Locator } from "@playwright/test";

// Registering others (docs/EVENT_GROUPS.md, "Registering others"). A contact
// registers themselves and two others on a group that allows four people
// per booking; the third person picks a different activity. Three passes
// appear, each with its own places, and the manage page offers "Print all
// passes".
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `others-e2e-${suffix}`;
const groupSlug = `open-day-${suffix}`;
const groupTitle = `Community Open Day ${suffix}`;
const mainTitle = `Open Day entry ${suffix}`;
const robotsTitle = `Robot building ${suffix}`;
const paintingTitle = `Mural painting ${suffix}`;
const contact = { name: "Asha Parent", email: `others-contact-${suffix}@example.test` };

let organisationId = "";
let groupId = "";

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Others ${suffix}`, slug: orgSlug } });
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
      maxPeoplePerBooking: 4,
      fields: { create: { key: "badge", label: "Name on badge", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 1 } },
    },
  });
  groupId = group.id;
  const make = (title: string, slug: string, role: EventGroupRole, offsetHours: number) =>
    prisma.event.create({
      data: {
        organisationId,
        title,
        slug: `${slug}-${suffix}`,
        startDateTime: new Date(start.getTime() + offsetHours * 60 * 60 * 1000),
        endDateTime: new Date(start.getTime() + (offsetHours + 2) * 60 * 60 * 1000),
        timezone: "UTC",
        location: "Community Hall",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity: 10,
        eventGroupId: groupId,
        groupRole: role,
        page: { create: { isPublished: true } },
      },
    });
  await make(mainTitle, "entry", EventGroupRole.MAIN_ENTRY, 0);
  await make(robotsTitle, "robots", EventGroupRole.ACTIVITY, 2);
  await make(paintingTitle, "painting", EventGroupRole.ACTIVITY, 4);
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

test("a contact registers themselves and two others with different activities", async ({ browser }) => {
  const context = await browser.newContext();
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": "198.51.104.20" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  const form = page.locator("form").filter({ has: page.getByRole("radio", { name: /^Me and others/ }) });
  const meAndOthers = form.getByRole("radio", { name: /^Me and others/ });
  await hydrated(meAndOthers);
  await meAndOthers.click();

  const you = form.locator('[data-person="contact"]');
  await you.getByLabel("Name", { exact: true }).fill(contact.name);
  await you.getByLabel("Email", { exact: true }).fill(contact.email);
  await you.getByLabel("Name on badge").fill("Asha");
  await you.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  await you.getByRole("checkbox", { name: new RegExp(robotsTitle) }).check();

  const second = form.getByRole("region", { name: "Person 2" });
  await expect(second).toBeVisible();
  await second.getByLabel("Name", { exact: true }).fill("Ben Parent");
  await second.getByLabel("Name on badge").fill("Ben");
  await expect(second.getByRole("checkbox", { name: `Same events as ${contact.name}` })).toBeChecked();

  await form.getByRole("button", { name: "Add a person" }).click();
  const third = form.getByRole("region", { name: "Person 3" });
  await third.getByLabel("Name", { exact: true }).fill("Chitra Parent");
  await third.getByLabel("Name on badge").fill("Chitra");
  await third.getByRole("checkbox", { name: `Same events as ${contact.name}` }).uncheck();
  // Unticking starts from the contact's choice; swap the activity.
  await third.getByRole("checkbox", { name: new RegExp(robotsTitle) }).uncheck();
  await third.getByRole("checkbox", { name: new RegExp(paintingTitle) }).check();

  await form.getByRole("button", { name: "Register 3 people" }).click();
  await expect(page.getByText("You're registered: 3 passes")).toBeVisible({ timeout: 60_000 });
  const passes = page.getByRole("list", { name: "Passes in this booking" });
  await expect(passes.getByRole("listitem")).toHaveCount(3);
  await expect(passes).toContainText("Ben Parent");
  const printHref = await page.getByRole("link", { name: "Print all passes" }).getAttribute("href");
  expect(printHref).toMatch(/^\/pass\/print\//);

  const booking = await prisma.passBooking.findUniqueOrThrow({
    where: { eventGroupId_contactEmail: { eventGroupId: groupId, contactEmail: contact.email } },
    include: { passes: { orderBy: { sortOrder: "asc" }, include: { rsvps: { include: { event: { select: { title: true } } } } } } },
  });
  expect(booking.passes.map((pass) => pass.name)).toEqual([contact.name, "Ben Parent", "Chitra Parent"]);
  expect(booking.passes.map((pass) => pass.rsvps.map((rsvp) => rsvp.event?.title).sort())).toEqual([
    [mainTitle, robotsTitle].sort(),
    [mainTitle, robotsTitle].sort(),
    [mainTitle, paintingTitle].sort(),
  ]);
  expect(booking.passes.flatMap((pass) => pass.rsvps).every((rsvp) => rsvp.status === RsvpStatus.CONFIRMED)).toBe(true);

  // Each pass opens on its own.
  await passes.getByRole("link", { name: "Open pass for Chitra Parent" }).click();
  await page.waitForURL(/\/pass\/[A-Za-z0-9_-]+$/);
  await expect(page.getByRole("heading", { name: "Chitra Parent" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: paintingTitle })).toContainText("Confirmed");

  // The print page shows all three.
  await page.goto(printHref!);
  await expect(page.getByRole("article")).toHaveCount(3);
  await expect(page.getByRole("article", { name: "Pass for Ben Parent" })).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});
