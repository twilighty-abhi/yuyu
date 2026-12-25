import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Follow an organisation in the browser (docs/FOLLOWERS.md): a guest asks to
 * follow from the organisation page and confirms from the emailed link (the
 * link is opened, then confirmed with a button); a signed-in owner follows at
 * once, and publishes a draft choosing to email followers, which happens once.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `followers-${suffix}`;
const eventSlug = `followers-event-${suffix}`;
const password = "followers-browser-password";
const ownerEmail = `followers-owner-${suffix}@example.test`;
const guestEmail = `followers-guest-${suffix}@example.test`;
const orgName = `Example Collective ${suffix.slice(0, 6)}`;
let organisationId = "";
let eventId = "";
let ownerId = "";

let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.52.${(ipCounter++ % 240) + 10}` });

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: orgName, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({
    data: {
      organisationId,
      title: `Open Evening ${suffix.slice(0, 6)}`,
      slug: eventSlug,
      startDateTime: new Date("2035-04-10T18:00:00.000Z"),
      endDateTime: new Date("2035-04-10T21:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.DRAFT,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: false } },
    },
  })).id;
  ownerId = (await prisma.user.create({
    data: { email: ownerEmail, name: "Followers Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
  })).id;
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.outboxMessage.deleteMany({ where: { organisationId } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test("a guest asks to follow, and only the emailed link makes it a follow", async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: clientAddress() });
  try {
    const page = await context.newPage();
    await page.goto(`/${orgSlug}`);
    await page.getByRole("button", { name: `Follow ${orgName}` }).click();
    await page.getByRole("textbox", { name: "Email address" }).fill(guestEmail);
    await page.getByRole("button", { name: "Send confirmation link" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Check your inbox" })).toBeVisible();

    const pending = await prisma.organisationFollower.findUniqueOrThrow({ where: { organisationId_email: { organisationId, email: guestEmail } } });
    expect(pending.confirmedAt).toBeNull();
    // The real token only exists in the email (the worker may already have
    // sent and deleted it); give the row a link this test knows instead.
    const raw = crypto.randomBytes(32).toString("base64url");
    await prisma.organisationFollower.update({ where: { id: pending.id }, data: { confirmTokenHash: crypto.createHash("sha256").update(raw).digest("hex") } });

    const response = await page.goto(`/follow/confirm/${raw}`);
    expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
    expect(response?.headers()["cache-control"]).toContain("no-store");
    await expect(page.getByRole("heading", { name: `Follow ${orgName}?` })).toBeVisible();
    // Opening the link changed nothing.
    expect((await prisma.organisationFollower.findUniqueOrThrow({ where: { id: pending.id } })).confirmedAt).toBeNull();
    await page.getByRole("button", { name: `Yes, follow ${orgName}` }).click();
    await expect(page.getByText(`You’re following ${orgName}.`)).toBeVisible();
    expect((await prisma.organisationFollower.findUniqueOrThrow({ where: { id: pending.id } })).confirmedAt).not.toBeNull();

    // The same link a second time: one answer for a used link.
    await page.goto(`/follow/confirm/${raw}`);
    await expect(page.getByText("This link has expired or has already been used")).toBeVisible();
  } finally {
    await context.close();
  }
});

test("an owner follows at once and chooses to email followers when publishing", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);

  await page.goto(`/${orgSlug}`);
  const follow = page.getByRole("button", { name: `Follow ${orgName}` });
  await follow.click();
  await expect(page.getByRole("button", { name: `Following ${orgName}` })).toHaveAttribute("aria-pressed", "true");
  expect(await prisma.organisationFollower.count({ where: { organisationId, confirmedAt: { not: null } } })).toBe(2);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}`);
  await page.getByRole("button", { name: "Publish event" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Publish this event?" });
  await expect(dialog).toBeVisible();
  const box = dialog.getByRole("checkbox", { name: "Email 2 followers about this event" });
  await expect(box).not.toBeChecked();
  await box.check();
  await dialog.getByRole("button", { name: "Publish event" }).click();
  await expect(page.getByText("Event published. Emailing 2 followers.")).toBeVisible();

  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
  expect(event.status).toBe(EventStatus.PUBLISHED);
  expect(event.followersNotifiedCount).toBe(2);

  // The Emails tab says it was sent and offers no second send.
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=emails`);
  await expect(page.getByTestId("announce-followers-status")).toContainText("Sent to 2 followers");
  await expect(page.getByRole("button", { name: /^Email \d+ followers?$/ })).toHaveCount(0);

  // Account → Organisations lists the follow, with a way to stop.
  await page.goto("/account/organisations");
  await expect(page.getByRole("heading", { name: "Organisations you follow" })).toBeVisible();
  await page.getByRole("button", { name: `Unfollow ${orgName}` }).click();
  await expect(page.getByText(`You no longer follow ${orgName}`)).toBeVisible();
  expect(await prisma.organisationFollower.count({ where: { organisationId, email: ownerEmail } })).toBe(0);
});
