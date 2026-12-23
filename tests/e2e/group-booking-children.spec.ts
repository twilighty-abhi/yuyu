import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, PrismaClient, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { expect, test, type Locator } from "@playwright/test";

// Registering children on a group page (docs/EVENT_GROUPS.md, "Registering
// children"). The page is form first: a compact header, then the form across
// the main width with the group's events inside it as the choices. A parent
// registers themself and two children (ages, since the group asks about
// minors; the parent's phone comes from their own answer, never asked twice);
// children are asked only the questions marked "Also ask children"; the
// second child picks a different activity.
// Three passes appear, and "Print all passes" shows them. "Me and others" is
// no longer offered.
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
const description = "A day of making for the whole family. ".repeat(12).trim();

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
      description,
      // A group that once allowed "Me and others": no longer offered.
      maxPeoplePerBooking: 4,
      allowChildren: true,
      maxChildrenPerRegistration: 3,
      collectMinorDetails: true,
      minorAgeLimit: 18,
      fields: {
        create: [
          { key: "badge", label: "Name on badge", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 1, settings: { askChildren: true } },
          { key: "describes", label: "Which best describes you?", type: RegistrationFieldType.RADIO, options: ["Student", "Professional"], required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 2 },
          { key: "mobile", label: "Mobile number", type: RegistrationFieldType.PHONE, required: false, askPer: GroupQuestionScope.BOOKING, sortOrder: 3 },
        ],
      },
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

for (const viewport of [{ name: "phone", width: 390, height: 844 }, { name: "desktop", width: 1280, height: 800 }]) {
  test(`the group page is form first on a ${viewport.name}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
    await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
    await context.setExtraHTTPHeaders({ "cf-connecting-ip": viewport.name === "phone" ? "198.51.104.21" : "198.51.104.22" });
    const page = await context.newPage();
    await page.goto(`/${orgSlug}/g/${groupSlug}`);
    await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
    const register = page.getByRole("heading", { name: "Register", exact: true });
    const form = page.locator("form").filter({ has: page.getByLabel("Email", { exact: true }) }).first();
    await hydrated(form);

    // No separate events list beside the form: the events are the form's choices.
    await expect(page.getByRole("heading", { name: "Events", exact: true })).toHaveCount(0);
    const choices = form.getByRole("group", { name: "Choose your events" });
    await expect(choices.getByRole("checkbox")).toHaveCount(3);
    const robots = choices.getByRole("listitem").filter({ hasText: robotsTitle });
    await expect(robots).toContainText("Activity");
    await expect(robots).toContainText("10 places left");
    await expect(robots).toContainText("Community Hall");
    await expect(choices.getByRole("listitem").filter({ hasText: mainTitle })).toContainText("Main entry");
    await expect(page.getByRole("radio", { name: /Me and others/ })).toHaveCount(0);

    // The form starts above the fold and takes the main width.
    const heading = await register.boundingBox();
    expect(heading!.y).toBeLessThan(viewport.height * 0.6);
    const card = await page.getByRole("region", { name: "Register" }).boundingBox();
    const main = await page.locator("main").boundingBox();
    expect(card!.width).toBeGreaterThan(Math.min(main!.width, 880) * 0.85);
    // The long description starts folded, with "More".
    const more = page.getByRole("button", { name: "More" });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await more.click();
    await expect(page.getByRole("button", { name: "Less" })).toHaveAttribute("aria-expanded", "true");
    // Nothing spills sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`group-form-first-${viewport.name}.png`), fullPage: false });
    await context.close();
  });
}

test("a parent registers themself and two children with different activities", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": "198.51.104.20" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  const form = page.locator("form").filter({ has: page.getByRole("checkbox", { name: /^I'm also registering my child/ }) });
  const withChildren = form.getByRole("checkbox", { name: /^I'm also registering my child/ });
  await hydrated(withChildren);

  // Parents see that children can be added without opening the description.
  await expect(form.getByText("You can register your own children in this form (up to 3).")).toBeVisible();
  const you = form.locator('[data-person="contact"]');
  await you.getByLabel("Name", { exact: true }).fill(contact.name);
  await you.getByLabel("Email", { exact: true }).fill(contact.email);
  await you.getByLabel("Name on badge").fill("Asha");
  await you.getByRole("radio", { name: "Professional" }).check();
  await you.getByRole("radio", { name: "No" }).check();
  await you.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  await you.getByRole("checkbox", { name: new RegExp(robotsTitle) }).check();

  await withChildren.check();
  const first = form.getByRole("region", { name: "Child 1" });
  await expect(first).toBeVisible();
  await first.getByLabel("Child's name").fill("Ben Parent");
  await first.getByLabel("Age").fill("9");
  await first.getByLabel("Name on badge").fill("Ben");
  // An adults' question is not asked of children.
  await expect(first.getByText("Which best describes you?")).toHaveCount(0);
  await expect(first.getByRole("checkbox", { name: `Same events as ${contact.name}` })).toBeChecked();

  await form.getByRole("button", { name: "Add another child" }).click();
  const second = form.getByRole("region", { name: "Child 2" });
  await second.getByLabel("Child's name").fill("Chitra Parent");
  await second.getByLabel("Age").fill("7");
  await second.getByLabel("Name on badge").fill("Chitra");
  await second.getByRole("checkbox", { name: `Same events as ${contact.name}` }).uncheck();
  // Unticking starts from the parent's choice; swap the activity.
  await second.getByRole("checkbox", { name: new RegExp(robotsTitle) }).uncheck();
  await second.getByRole("checkbox", { name: new RegExp(paintingTitle) }).check();

  // The parent's phone is their "Mobile number": no second phone box, and it's needed now.
  await expect(form.getByLabel("Your phone number", { exact: true })).toHaveCount(0);
  await expect(form.getByText("You're recorded as their parent or guardian.")).toBeVisible();
  // Registering without the phone or the consent is stopped on the form.
  await form.getByRole("button", { name: "Register me and 2 children" }).click();
  await expect(form.getByText("Agree to registering your children before you register.")).toBeVisible();
  await expect(you.getByText("Please enter a phone number.")).toBeVisible();
  const mobile = you.getByLabel("Mobile number", { exact: true });
  await mobile.pressSequentially("+44 7700 900123");
  await form.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();
  await form.getByRole("button", { name: "Register me and 2 children" }).click();
  await expect(page.getByText("You're registered: 3 passes")).toBeVisible({ timeout: 60_000 });
  const passes = page.getByRole("list", { name: "Passes in this registration" });
  await expect(passes.getByRole("listitem")).toHaveCount(3);
  await expect(passes).toContainText("Ben Parent");
  const printHref = await page.getByRole("link", { name: "Print all passes" }).getAttribute("href");
  expect(printHref).toMatch(/^\/pass\/print\//);

  const booking = await prisma.passBooking.findUniqueOrThrow({
    where: { eventGroupId_contactEmail: { eventGroupId: groupId, contactEmail: contact.email } },
    include: { passes: { orderBy: { sortOrder: "asc" }, include: { rsvps: { include: { event: { select: { title: true } } } } } } },
  });
  expect(booking.guardianConsentAt).not.toBeNull();
  expect(booking.passes.map((pass) => [pass.name, pass.isMinor, pass.age, pass.guardianName, pass.guardianPhone])).toEqual([
    [contact.name, false, null, null, null],
    ["Ben Parent", true, 9, contact.name, "+447700900123"],
    ["Chitra Parent", true, 7, contact.name, "+447700900123"],
  ]);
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
