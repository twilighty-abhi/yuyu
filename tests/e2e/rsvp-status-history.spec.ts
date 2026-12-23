import { randomInt, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser } from "@playwright/test";

/*
 * Registration status history (docs/FEATURES.md, "Event analytics"): a guest
 * cancels from their ticket, the waitlist moves, and the organiser's
 * Analytics tab counts the cancellation and the promotion, though the
 * cancelled registration itself is gone.
 */

test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `history-${suffix}`;
const password = "history-browser-password";
const ownerEmail = `history-owner-${suffix}@example.test`;
const leaving = { name: "Lena Leaving", email: `history-leaving-${suffix}@example.test` };
const waiting = { name: "Wes Waiting", email: `history-waiting-${suffix}@example.test` };
let organisationId = "";
let eventId = "";
let ownerId = "";
let leavingToken = "";

// Each browser context gets its own client address in this spec's block, so
// per-address limits never couple it to another spec or run.
async function newContext(browser: Browser) {
  return browser.newContext({ extraHTTPHeaders: { "cf-connecting-ip": `198.18.34.${randomInt(1, 255)}` } });
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `History ${suffix}`, slug: orgSlug } })).id;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `History ${suffix}`,
      slug: `history-event-${suffix}`,
      startDateTime: new Date("2035-03-01T10:00:00.000Z"),
      endDateTime: new Date("2035-03-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: 1,
      page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  const first = await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${leaving.email}`, guestEmail: leaving.email, guestName: leaving.name, status: RsvpStatus.CONFIRMED } });
  leavingToken = first.checkInToken;
  await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${waiting.email}`, guestEmail: waiting.email, guestName: waiting.name, status: RsvpStatus.WAITLISTED } });
  ownerId = (await prisma.user.create({
    data: { email: ownerEmail, name: "History owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
  })).id;
});

test.afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { OR: [leaving, waiting].map((guest) => ({ payload: { path: ["to"], equals: guest.email } })) } });
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  await prisma.$disconnect();
});

test("a guest's cancellation and the promotion it causes are counted on the Analytics tab", async ({ browser }) => {
  const guestContext = await newContext(browser);
  const guest = await guestContext.newPage();
  await guest.goto(`/ticket/${leavingToken}`);
  await guest.getByRole("button", { name: /Cancel registration/ }).click();
  await guest.getByRole("alertdialog").getByRole("button", { name: "Yes, cancel" }).click();
  await expect.poll(() => prisma.rSVP.count({ where: { eventId, guestEmail: leaving.email } })).toBe(0);
  await expect.poll(() => prisma.rSVP.findFirstOrThrow({ where: { eventId, guestEmail: waiting.email } }).then((rsvp) => rsvp.status)).toBe(RsvpStatus.CONFIRMED);
  await guestContext.close();

  const ownerContext = await newContext(browser);
  const page = await ownerContext.newPage();
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=analytics`);

  const section = page.getByRole("region", { name: "Sign-ups, cancellations and the waitlist" });
  await expect(section).toBeVisible();
  const summary = section.locator("dl").first();
  await expect(summary).toContainText("Sign-ups recorded");
  await expect(summary.locator("div").filter({ hasText: /^Cancelled or removed/ }).getByRole("definition")).toHaveText("1");
  await expect(summary.locator("div").filter({ hasText: /^Registered now/ }).getByRole("definition")).toHaveText("1");

  const cancellations = section.getByRole("region", { name: "Cancellations" });
  await expect(cancellations.getByText("Cancelled by the guest", { exact: true })).toBeVisible();
  await expect(cancellations.getByRole("row", { name: /15 or more days before/ })).toContainText("1");

  const waitlist = section.getByRole("region", { name: "Waitlist" });
  await expect(waitlist.locator("div").filter({ hasText: /^Got a place/ }).getByRole("definition")).toHaveText("1");
  await expect(waitlist).toContainText("1 automatically, 0 by an organiser");
  await ownerContext.close();
});
