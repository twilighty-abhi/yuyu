import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { CrewShiftAssignmentStatus, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

// Volunteer shifts (docs/VOLUNTEER_SHIFTS.md). One ordered story on an event
// that is running now: the organiser adds a shift in Guests → Shifts, puts a
// crew member on it and opens sign-up; the crew member sees My shifts on their
// crew ticket and signs up for an open shift; the desk's Crew shifts mode
// checks them in to their current shift; the hours CSV stays private.
test.describe.configure({ mode: "serial", timeout: 120_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const ownerEmail = `shifts-owner-${suffix}@example.test`;
const password = "shifts-journey-password";
const orgSlug = `shifts-${suffix}`;
const eventTitle = `Shift Fair ${suffix}`;
const crewEmail = `shifts-crew-${suffix}@example.test`;
const crewName = `Robin Rota ${suffix}`;
const crewToken = randomBytes(24).toString("base64url");
const openShiftTitle = `Pack-down ${suffix}`;
const newShiftTitle = `Doors ${suffix}`;

let ownerId = "";
let organisationId = "";
let eventId = "";
let crewMemberId = "";
let deskShiftId = "";
let ipCounter = 40;

async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext(options);
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.100.${ipCounter++}` });
  return context;
}

async function signIn(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.request.get("/api/auth/session");
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    const emailInput = page.getByRole("textbox", { name: /^Email/ });
    await expect.poll(() => emailInput.evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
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

async function ownerContext(browser: Browser) {
  if (!ownerSession) {
    const signInContext = await newContext(browser);
    await signIn(await signInContext.newPage());
    ownerSession = await signInContext.storageState();
    await signInContext.close();
  }
  const context = await newContext(browser, { storageState: ownerSession });
  return { context, page: await context.newPage() };
}

function collectPageErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function waitForHydration(page: Page, selector: string) {
  await expect.poll(() => page.locator(selector).first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

/** Shift emails go to test addresses: drop them before any worker pass can send. */
async function discardQueuedTestEmail() {
  const messages = await prisma.outboxMessage.findMany({ select: { id: true, payload: true } });
  const ids = messages.filter((message) => (message.payload as { to?: unknown } | null)?.to === crewEmail).map((message) => message.id);
  if (ids.length) await prisma.outboxMessage.deleteMany({ where: { id: { in: ids } } });
}

test.beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Shift Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  ownerId = owner.id;
  const organisation = await prisma.organisation.create({ data: { name: `Shifts ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } });
  organisationId = organisation.id;
  const now = Date.now();
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: eventTitle,
      slug: `fair-${suffix}`,
      startDateTime: new Date(now - 60 * 60_000),
      endDateTime: new Date(now + 8 * 60 * 60_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  const rsvp = await prisma.rSVP.create({ data: { eventId, guestEmail: crewEmail, guestName: crewName, attendeeKey: `guest:${crewEmail}`, status: RsvpStatus.CONFIRMED, isCrew: true, checkInToken: crewToken } });
  const member = await prisma.eventCrewMember.create({ data: { eventId, rsvpId: rsvp.id, name: crewName, email: crewEmail, role: "Volunteer", foodPreference: "Vegetarian" } });
  crewMemberId = member.id;
  // Running now, so the desk checks the crew member in.
  const desk = await prisma.crewShift.create({ data: { eventId, title: `Welcome desk ${suffix}`, role: "Arrivals", place: "Front door", startsAt: new Date(now - 30 * 60_000), endsAt: new Date(now + 3 * 60 * 60_000), peopleNeeded: 2 } });
  deskShiftId = desk.id;
  await prisma.crewShiftAssignment.create({ data: { eventId, shiftId: desk.id, crewMemberId, status: CrewShiftAssignmentStatus.ASSIGNED } });
  // Later and open, for the crew ticket's sign-up.
  await prisma.crewShift.create({ data: { eventId, title: openShiftTitle, role: "Logistics", place: "Hall", startsAt: new Date(now + 5 * 60 * 60_000), endsAt: new Date(now + 7 * 60 * 60_000), peopleNeeded: 3 } });
});

test.afterAll(async () => {
  await discardQueuedTestEmail();
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("the organiser plans shifts in Guests → Shifts", async ({ browser }) => {
  const { context, page } = await ownerContext(browser);
  const errors = collectPageErrors(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=guests&sub=shifts`);
  await expect(page.getByRole("tab", { name: /^Shifts/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { level: 2, name: "Volunteer shifts" })).toBeVisible();
  const deskCard = page.getByRole("listitem").filter({ hasText: `Welcome desk ${suffix}` });
  await expect(deskCard).toContainText(crewName);
  await expect(deskCard).toContainText("1 of 2");
  await expect(page.getByRole("list", { name: /^Crew meals per day/ })).toContainText("Vegetarian 1");

  // Add a shift through the dialog; its times default to now, in the event's time zone.
  await waitForHydration(page, 'button:has-text("Add shift")');
  await page.getByRole("button", { name: "Add shift" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add shift" });
  await dialog.getByLabel(/^Title/).fill(newShiftTitle);
  await dialog.getByLabel(/^Role/).fill("Arrivals");
  await dialog.getByLabel(/^People needed/).fill("1");
  await dialog.getByRole("button", { name: "Add shift" }).click();
  await expect(dialog).toBeHidden();
  const newCard = page.getByRole("listitem").filter({ hasText: newShiftTitle });
  await expect(newCard).toContainText("0 of 1");

  // Put the crew member on it; it overlaps their desk shift, so both are marked.
  await newCard.getByRole("button", { name: "Assign crew" }).click();
  const assign = page.getByRole("dialog", { name: `Assign crew to ${newShiftTitle}` });
  await expect(assign.getByRole("listitem").filter({ hasText: crewName })).toContainText("Clashes");
  await assign.getByRole("checkbox").first().check();
  await assign.getByRole("button", { name: "Assign 1" }).click();
  await expect(assign).toBeHidden();
  await expect(newCard).toContainText("1 of 1");
  await expect(newCard).toContainText("Clash");

  // Open sign-up for the crew.
  const signup = page.getByRole("switch", { name: /Crew can sign up for open shifts/ });
  await signup.click();
  await expect(signup).toBeChecked();
  expect(errors).toEqual([]);
  await context.close();

  // Take the clashing shift back off so the crew ticket's sign-up is clear.
  await prisma.crewShiftAssignment.updateMany({ where: { crewMemberId, shift: { title: newShiftTitle } }, data: { status: CrewShiftAssignmentStatus.CANCELLED } });
});

test("the crew ticket shows My shifts and signs up for an open shift", async ({ browser }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`/ticket/${crewToken}`);
  const section = page.getByRole("region", { name: "My shifts" });
  await expect(section.getByRole("list", { name: "My shifts" })).toContainText(`Welcome desk ${suffix}`);
  const open = section.getByRole("list", { name: "Open shifts" }).getByRole("listitem").filter({ hasText: openShiftTitle });
  await expect(open).toContainText("3 places left");
  // Nobody else on a shift is ever named on the ticket.
  await expect(section).not.toContainText("Shift Owner");
  await waitForHydration(page, `button[aria-label="Sign up for ${openShiftTitle}"]`);
  await open.getByRole("button", { name: `Sign up for ${openShiftTitle}` }).click();
  await expect(section.getByRole("status")).toContainText(`You're on ${openShiftTitle}.`);
  await expect(section.getByRole("list", { name: "My shifts" })).toContainText(openShiftTitle);
  expect(errors).toEqual([]);
  await context.close();
});

test("the desk's Crew shifts mode checks the crew member in to their current shift", async ({ browser }) => {
  const { context, page } = await ownerContext(browser);
  const errors = collectPageErrors(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  await page.getByRole("link", { name: "Crew shifts" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Crew shifts" })).toBeVisible();
  await waitForHydration(page, "#shift-check-in-manual");
  await page.getByLabel("Crew ticket URL or code").fill(crewToken);
  await page.getByRole("button", { name: "Check in to shift" }).click();
  const result = page.getByTestId("shift-result");
  await expect(result).toContainText(`Checked in to Welcome desk ${suffix}`);
  await expect(result).toContainText(crewName);
  await expect.poll(async () => (await prisma.crewShiftAssignment.findFirst({ where: { shiftId: deskShiftId, crewMemberId } }))?.checkedInAt != null).toBe(true);
  // Entry check-in is untouched.
  expect((await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: crewToken } })).checkedInAt).toBeNull();
  expect(errors).toEqual([]);
  await context.close();
});

test("the hours CSV is for shift managers only", async ({ browser }) => {
  const anonymous = await newContext(browser);
  const refused = await anonymous.request.get(`/api/exports/events/${eventId}/crew-hours`);
  expect(refused.status()).toBe(404);
  await anonymous.close();
  const { context } = await ownerContext(browser);
  const response = await context.request.get(`/api/exports/events/${eventId}/crew-hours`);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  const body = await response.text();
  expect(body).toContain(crewName);
  expect(body).not.toContain(crewToken);
  await context.close();
});
