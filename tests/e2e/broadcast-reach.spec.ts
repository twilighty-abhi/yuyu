import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page, type Request } from "@playwright/test";

/*
 * Reach of a sent email (docs/FEATURES.md, "Emails"): the Emails tab's sent
 * list shows how many messages are still sending, then the delivery counts
 * the outbox worker keeps and the visits and sign-ups from the email's tagged
 * event links; the email's event link really carries its campaign; and the
 * Analytics tab adds them up in an "Emails" card.
 *
 * End-to-end runs have no SMTP server, so the worker's counting is covered by
 * tests/integration/broadcast-delivery-counts.db.test.ts. Here the counts and
 * the visit totals the minute flush would write are set in the database once
 * the real send has queued the email.
 */
test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `reach-${suffix}`;
const eventSlug = `reach-event-${suffix}`;
const password = "broadcast-reach-browser-password";
const ownerEmail = `reach-owner-${suffix}@example.test`;
const subject = `Doors open at nine ${suffix.slice(0, 6)}`;
let organisationId = "";
let eventId = "";
let ownerId = "";

// Each browser context gets its own client address in 198.18.35.x (CI trusts cf-connecting-ip).
let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.35.${(ipCounter++ % 240) + 10}` });

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Reach ${suffix}`, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({
    data: {
      organisationId,
      title: `Reach journey ${suffix}`,
      slug: eventSlug,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  })).id;
  for (const name of ["one", "two"]) {
    const guestEmail = `reach-guest-${name}-${suffix}@example.test`;
    await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${guestEmail}`, guestName: `Guest ${name}`, guestEmail, status: RsvpStatus.CONFIRMED } });
  }
  ownerId = (await prisma.user.create({
    data: {
      email: ownerEmail,
      name: "Reach Owner",
      passwordHash: await bcrypt.hash(password, 12),
      emailVerified: new Date(),
      memberships: { create: { organisationId, role: MembershipRole.OWNER } },
    },
  })).id;
  // An email from before delivery was counted.
  await prisma.eventBroadcast.create({
    data: { eventId, createdByUserId: ownerId, statuses: [RsvpStatus.CONFIRMED], subject: `Older note ${suffix.slice(0, 6)}`, body: "<p>Hello</p>", recipientCount: 2, createdAt: new Date(Date.now() - 86_400_000) },
  });
});

async function discardQueuedEmail() {
  if (organisationId) await prisma.outboxMessage.deleteMany({ where: { organisationId } });
}

test.afterAll(async () => {
  await discardQueuedEmail();
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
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

const sentList = (page: Page) => page.getByRole("region", { name: "Sent before" });
const isVisit = (request: Request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/visits";

test("a sent email shows its delivery and the visits its tagged links brought", async ({ page, browser, baseURL }) => {
  test.setTimeout(150_000);
  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=emails`);
  const subjectField = page.getByRole("textbox", { name: /^Subject/ });
  await expect(subjectField).toBeVisible({ timeout: 60_000 });
  const editor = page.getByRole("textbox", { name: "Message" });
  await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 60_000 });
  await subjectField.fill(subject);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("See you at the hall.");

  const send = page.getByRole("button", { name: "Send to 2 people" });
  await expect(send).toBeEnabled({ timeout: 30_000 });
  await send.click();
  const review = page.getByRole("dialog", { name: "Send to 2 people?" });
  await expect(review).toContainText("Ticket and feedback links are left as they are");
  await review.getByRole("checkbox", { name: /I've checked the preview/ }).check();
  await review.getByRole("button", { name: "Send to 2 people" }).click();
  await expect(page.getByText("Queued for 2 recipients")).toBeVisible({ timeout: 20_000 });

  const broadcast = await prisma.eventBroadcast.findFirstOrThrow({ where: { eventId, subject }, select: { id: true, deliveredCount: true, failedCount: true, skippedCount: true } });
  expect(broadcast).toMatchObject({ deliveredCount: 0, failedCount: 0, skippedCount: 0 });
  const campaign = `b-${broadcast.id}`;

  // Still queued (there is no SMTP server here): shown as sending.
  await page.reload();
  const row = sentList(page).getByRole("listitem").filter({ hasText: subject });
  await expect(row).toContainText(/0 delivered · 2 sending/, { timeout: 60_000 });
  await expect(row).toContainText(`utm_campaign=${campaign}`);
  await expect(sentList(page).getByRole("listitem").filter({ hasText: "Older note" })).toContainText("Delivery not tracked");

  // The email's event link carries the campaign, and the page reports it as the visit's source.
  const visitor = await browser.newContext({ baseURL, extraHTTPHeaders: clientAddress() });
  try {
    const visitorPage = await visitor.newPage();
    const beacon = visitorPage.waitForRequest(isVisit);
    await visitorPage.goto(`/${orgSlug}/${eventSlug}?utm_source=yuyu&utm_medium=email&utm_campaign=${campaign}`);
    expect(JSON.parse((await beacon).postData() ?? "{}")).toEqual({ e: eventId, s: "yuyu", m: "email", c: campaign });
  } finally {
    await visitor.close();
  }

  // What the worker and the minute flush would have written: one delivered,
  // one dropped as no longer eligible, and the visits from the email's links.
  await discardQueuedEmail();
  await prisma.eventBroadcast.update({ where: { id: broadcast.id }, data: { deliveredCount: 1, skippedCount: 1 } });
  await prisma.eventTrafficSource.create({ data: { eventId, day: new Date(new Date().toISOString().slice(0, 10)), source: "yuyu", medium: "email", campaign, views: 3, registrations: 1 } });

  await page.reload();
  const counted = sentList(page).getByRole("listitem").filter({ hasText: subject });
  await expect(counted).toContainText("1 delivered · 1 skipped", { timeout: 60_000 });
  await expect(counted).not.toContainText("sending");
  await expect(counted).toContainText("3 visits and 1 sign-up from this email's links");

  // The Analytics tab adds every email up.
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=analytics`);
  const card = page.getByRole("region", { name: "Emails", exact: true });
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card.getByText("Emails sent", { exact: true }).locator("..")).toContainText("2");
  await expect(card.getByText("Delivered of 2", { exact: true }).locator("..")).toContainText("1");
  await expect(card.getByText("Visits from emails", { exact: true }).locator("..")).toContainText("3");
  await expect(card.getByText("Sign-ups from emails", { exact: true }).locator("..")).toContainText("1");
  await expect(card).toContainText("1 older email was sent before delivery was counted.");
  await expect(card).toContainText(subject);
});
