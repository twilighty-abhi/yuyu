import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// Event-group analytics (docs/EVENT_GROUPS.md, "Group analytics"): an owner
// opens the group's dashboard page and sees "How the group is going" with
// counts only: bookings, passes, walk-ins, the funnel, people per booking,
// children with small groups suppressed, each event and check-ins per day.
// No pass name, scan code or contact email reaches the page.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const ownerEmail = `group-stats-owner-${suffix}@example.test`;
const password = "group-stats-e2e-password";
const orgSlug = `group-stats-${suffix}`;
const mainTitle = `Fair day ${suffix}`;
const activityTitle = `Robot workshop ${suffix}`;
const secrets: string[] = [];

let ownerId = "";
let organisationId = "";
let groupId = "";
let ipCounter = 10;

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.18.33.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Group Stats Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  ownerId = owner.id;
  const organisation = await prisma.organisation.create({ data: { name: `Group stats ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } });
  organisationId = organisation.id;
  const start = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: `Family fair ${suffix}`, slug: `family-fair-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + 8 * 60 * 60 * 1000), timezone: "UTC", isPublished: true, allowChildren: true, collectMinorDetails: true },
  });
  groupId = group.id;
  const makeEvent = (title: string, role: EventGroupRole, capacity: number) =>
    prisma.event.create({
      data: {
        organisationId,
        title,
        slug: `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 6 * 60 * 60 * 1000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity,
        eventGroupId: group.id,
        groupRole: role,
        page: { create: { isPublished: true } },
      },
    });
  const main = await makeEvent(mainTitle, EventGroupRole.MAIN_ENTRY, 100);
  const activity = await makeEvent(activityTitle, EventGroupRole.ACTIVITY, 8);

  // Six single bookings and one parent with five children (ages 4–8).
  const childAges = [[], [], [], [], [], [], [4, 5, 6, 7, 8]];
  let index = 0;
  for (const ages of childAges) {
    const contactEmail = `stats-contact-${index}-${suffix}@example.test`;
    secrets.push(contactEmail);
    const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: `Contact ${index}`, contactEmail, manageTokenHash: randomBytes(32).toString("hex") } });
    for (const [position, age] of [null, ...ages].entries()) {
      const isChild = position > 0;
      const name = `Stats person ${index}-${position} ${suffix}`;
      const scanCode = `yyp_${randomBytes(20).toString("base64url")}`;
      secrets.push(name, scanCode);
      const pass = await prisma.pass.create({
        data: { bookingId: booking.id, eventGroupId: group.id, name, isChild, isMinor: isChild, guardianName: isChild ? `Contact ${index}` : null, age: isChild ? age : null, scanCode, viewToken: randomBytes(32).toString("base64url"), sortOrder: position },
      });
      const passNumber = index * 10 + position;
      await prisma.rSVP.create({ data: { eventId: main.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: name, status: RsvpStatus.CONFIRMED, checkedInAt: passNumber % 2 === 0 ? new Date() : null } });
      if (index < 3) await prisma.rSVP.create({ data: { eventId: activity.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: name, status: RsvpStatus.CONFIRMED } });
      if (index === 6 && position === 1) await prisma.rSVP.create({ data: { eventId: activity.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: name, status: RsvpStatus.CONFIRMED, isWalkIn: true, checkedInAt: new Date() } });
    }
    index += 1;
  }
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("an owner sees the group's analytics, counts only", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const emailInput = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(emailInput);
  await emailInput.fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);

  await page.goto(`/dashboard/${orgSlug}/groups/${groupId}`);
  const section = page.getByTestId("group-analytics");
  await expect(section.getByRole("heading", { name: "How the group is going" })).toBeVisible();

  // 7 bookings, 12 passes (six singles, a parent and five children), 1 walk-in.
  const keyNumber = (label: string) => section.locator("dl > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd").first();
  await expect(keyNumber("Bookings")).toHaveText("7");
  await expect(keyNumber("Passes")).toHaveText("12");
  await expect(keyNumber("Walk-ins")).toHaveText("1");

  await expect(section.getByRole("heading", { name: "From pass to activity" })).toBeVisible();
  await expect(section.getByRole("heading", { name: "People per booking" })).toBeVisible();
  // Six single bookings show; the one family of six is fewer than 5 bookings.
  const sizes = section.locator("section", { has: page.getByRole("heading", { name: "People per booking" }) });
  await expect(sizes.getByText("fewer than 5")).toBeVisible();
  const people = section.locator("section", { has: page.getByRole("heading", { name: "Children and minors" }) });
  await expect(people.locator("dd").first()).toHaveText("5");

  const table = section.getByRole("region", { name: "Each event in the group" });
  await expect(table.getByRole("row", { name: new RegExp(mainTitle) })).toContainText("12 / 100");
  // Three single bookings plus one walk-in on the activity.
  await expect(table.getByRole("row", { name: new RegExp(activityTitle) })).toContainText("4 / 8");
  await expect(section.locator('[role="region"][aria-label="Check-ins per day"]')).toBeVisible();

  const html = await page.content();
  for (const secret of secrets) expect(html).not.toContain(secret);
  expect(errors).toEqual([]);
  await context.close();
});
