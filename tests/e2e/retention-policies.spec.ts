import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/**
 * Retention policies in the browser (docs/RETENTION.md): the owner turns on a
 * policy in Settings and the event's Overview shows the removal date; an
 * admin sees the policy read-only and gives one event a shorter period from
 * its Settings tab.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `retention-${suffix.slice(0, 20)}`;
const password = "retention-browser-password";
const ownerEmail = `retention-owner-${suffix}@example.test`;
const adminEmail = `retention-admin-${suffix}@example.test`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
let organisationId = "";
let eventId = "";
let eventEnd = new Date();
const userIds: string[] = [];

/** The same calendar-month rule and date format the app uses (lib/retention/policy.ts, lib/format/datetime.ts). */
function addMonths(date: Date, months: number) {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}
function formatDate(date: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("day")} ${pick("month")} ${pick("year")}`;
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Harbour ${suffix.slice(0, 6)}`, slug: orgSlug } });
  organisationId = organisation.id;
  const passwordHash = await bcrypt.hash(password, 12);
  for (const [email, role] of [[ownerEmail, MembershipRole.OWNER], [adminEmail, MembershipRole.ADMIN]] as const) {
    const user = await prisma.user.create({
      data: { email, name: `Retention ${role.toLowerCase()}`, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } },
    });
    userIds.push(user.id);
  }
  // Ended yesterday, so a 12-month policy is due well after any notice period.
  eventEnd = new Date(Date.now() - 24 * 3_600_000);
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: "Harbour clean-up",
      slug: `harbour-${suffix.slice(0, 10)}`,
      startDateTime: new Date(eventEnd.getTime() - 4 * 3_600_000),
      endDateTime: eventEnd,
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      rsvps: { create: [{ attendeeKey: `guest:ada-${suffix}@example.test`, guestEmail: `ada-${suffix}@example.test`, guestName: "Ada Example" }] },
    },
  });
  eventId = event.id;
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function signIn(page: Page, email: string, ip: string) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": ip });
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

async function choose(page: Page, scope: ReturnType<Page["getByRole"]>, label: string, option: string) {
  await scope.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("the owner turns on a retention policy and the event shows when details will be removed", async ({ page }) => {
  await signIn(page, ownerEmail, `${ipBase}.21`);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}`);
  await expect(page.getByTestId("retention-notice")).toHaveCount(0);

  await page.goto(`/dashboard/${orgSlug}/settings`);
  const section = page.getByRole("region", { name: "Retention" });
  await expect(section.getByRole("combobox", { name: "Guests' personal details" })).toHaveText("Keep (off)");
  await choose(page, section, "Guests' personal details", "12 months after the event");
  await choose(page, section, "Registration answers", "3 months after the event");
  await section.getByRole("button", { name: "Save retention policy" }).click();
  await expect(section.getByText(/Retention policy saved/)).toBeVisible();
  expect(await prisma.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { retentionGuestMonths: true, retentionAnswerMonths: true } }))
    .toEqual({ retentionGuestMonths: 12, retentionAnswerMonths: 3 });

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}`);
  const notice = page.getByTestId("retention-notice");
  await expect(notice).toContainText(`Registration answers will be removed on ${formatDate(addMonths(eventEnd, 3))}`);
  await expect(notice).toContainText(`other personal details on ${formatDate(addMonths(eventEnd, 12))}`);
});

test("an admin sees the policy read-only and shortens one event", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.22`);
  await page.goto(`/dashboard/${orgSlug}/settings`);
  const section = page.getByRole("region", { name: "Retention" });
  await expect(section.getByText("Only the organisation's owner can change the retention policy.")).toBeVisible();
  await expect(section.getByRole("button", { name: "Save retention policy" })).toHaveCount(0);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=settings`);
  const card = page.getByRole("region", { name: "Retention" });
  await expect(card).toContainText("removes guests' personal details 12 months after an event ends");
  await choose(page, card, "Remove guests' personal details", "6 months after the event");
  await card.getByRole("button", { name: "Save retention period" }).click();
  await expect(card.getByText(/Retention period saved/)).toBeVisible();
  expect(await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { retentionMonths: true } })).toEqual({ retentionMonths: 6 });

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}`);
  await expect(page.getByTestId("retention-notice")).toContainText(`other personal details on ${formatDate(addMonths(eventEnd, 6))}`);
});
