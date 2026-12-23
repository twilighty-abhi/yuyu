import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { AttendanceResponse, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/*
 * The deeper event analytics in a real browser (docs/FEATURES.md, "Event
 * analytics" and "Feedback and certificates"): an owner opens an upcoming
 * event's Analytics tab and sees the sign-up heatmap as an accessible table,
 * lead time, the pace estimate, the comparison with three earlier events and
 * the attendance reply depth; on a finished event's Feedback tab the
 * Responses card shows the response rate, responses per day and choice
 * counts with a typed answer folded into "Other".
 */
test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `insights-${suffix}`;
const password = "event-analytics-insights-password";
const ownerEmail = `insights-owner-${suffix}@example.test`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let organisationId = "";
let ownerId = "";
let currentId = "";
let pastId = "";
let ownerSession: Awaited<ReturnType<BrowserContext["storageState"]>> | null = null;
let rsvpCounter = 0;

async function makeEvent(title: string, start: Date, capacity: number | null = null) {
  return (
    await prisma.event.create({
      data: {
        organisationId,
        title: `${title} ${suffix.slice(0, 6)}`,
        slug: `${title.toLowerCase().replaceAll(" ", "-")}-${suffix}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 3 * HOUR),
        timezone: "UTC",
        capacity,
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
      },
    })
  ).id;
}

async function addGuests(eventId: string, createdAt: Date[], extra: { checkedInAt?: Date } = {}) {
  const ids: string[] = [];
  for (const at of createdAt) {
    rsvpCounter += 1;
    const email = `insights-guest-${rsvpCounter}-${suffix}@example.test`;
    const rsvp = await prisma.rSVP.create({
      data: { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: `Guest ${rsvpCounter}`, status: RsvpStatus.CONFIRMED, createdAt: at, checkedInAt: extra.checkedInAt ?? null },
    });
    ids.push(rsvp.id);
  }
  return ids;
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Insights ${suffix}`, slug: orgSlug } })).id;
  ownerId = (
    await prisma.user.create({
      data: { email: ownerEmail, name: "Insights Owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
    })
  ).id;
  const now = Date.now();

  // Three finished events for "your usual"; the most recent one has a feedback form.
  for (const [index, daysAgo] of [90, 60, 30].entries()) {
    const start = new Date(now - daysAgo * DAY);
    const id = await makeEvent(`Past meetup ${index + 1}`, start);
    await addGuests(id, [20, 10, 6, 3, 1].map((days) => new Date(start.getTime() - days * DAY)), { checkedInAt: start });
    if (index === 2) pastId = id;
  }
  const form = await prisma.eventFeedbackForm.create({ data: { eventId: pastId, isOpen: true } });
  const heard = await prisma.eventFeedbackField.create({ data: { formId: form.id, key: "heard", label: "How did you hear about us?", type: "RADIO", options: ["Newsletter", "A friend"], sortOrder: 0 } });
  const pastStart = new Date(now - 30 * DAY);
  for (const [offset, value] of [[1, "Newsletter"], [1, "Newsletter"], [2, "A podcast I like"]] as const) {
    const response = await prisma.eventFeedbackResponse.create({ data: { formId: form.id, submittedAt: new Date(pastStart.getTime() + offset * DAY) } });
    await prisma.eventFeedbackAnswer.create({ data: { responseId: response.id, fieldId: heard.id, fieldKey: "heard", fieldLabel: heard.label, fieldType: "RADIO", valueText: value } });
  }

  // The upcoming event: 12 places taken over 5 of the last 7 days, and an attendance check.
  currentId = await makeEvent("Upcoming meetup", new Date(now + 10 * DAY), 100);
  const recent = [0.2, 0.3, 1.2, 1.4, 2.1, 3.3, 3.5, 4.2, 5.1, 5.2, 5.3, 6.4].map((days) => new Date(now - days * DAY));
  const ids = await addGuests(currentId, recent);
  const sent = new Date(now - DAY);
  for (const [index, response] of [AttendanceResponse.ATTENDING, AttendanceResponse.ATTENDING, AttendanceResponse.NOT_ATTENDING, null].entries()) {
    await prisma.attendanceCheck.create({
      data: {
        rsvpId: ids[index]!,
        eventId: currentId,
        tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
        sentAt: sent,
        response,
        respondedAt: response ? new Date(sent.getTime() + (index + 1) * HOUR) : null,
      },
    });
  }
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  await prisma.$disconnect();
});

/** Every context gets its own client address in this spec's 198.18.31.x block (CI trusts cf-connecting-ip). */
let ipCounter = 10;
async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  return browser.newContext({ ...options, extraHTTPHeaders: { "cf-connecting-ip": `198.18.31.${ipCounter++}` } });
}

async function waitForHydration(page: Page, selector: string) {
  await expect.poll(() => page.locator(selector).filter({ visible: true }).first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function ownerPage(browser: Browser) {
  if (!ownerSession) {
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.request.get("/api/auth/csrf");
    await page.goto("/login?callbackUrl=%2Fdashboard");
    await waitForHydration(page, "input[type=password]");
    await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    ownerSession = await context.storageState();
    await context.close();
  }
  const context = await newContext(browser, { storageState: ownerSession });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, page, errors };
}

test("the Analytics tab shows sign-up timing, the comparison and attendance reply depth", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  try {
    await page.goto(`/dashboard/${orgSlug}/event/${currentId}?tab=analytics`);
    const panel = page.getByRole("tabpanel", { name: "Analytics", exact: true });

    const heatmap = panel.getByRole("region", { name: "Day and hour of sign-ups" });
    await expect(heatmap).toBeVisible();
    await expect(heatmap.getByText(/^The busiest hour was /)).toBeVisible();
    const grid = heatmap.getByRole("table", { name: /Sign-ups by weekday/ });
    await expect(grid.getByRole("rowheader")).toHaveCount(7);
    await expect(grid.getByRole("columnheader", { name: "12 AM" })).toHaveCount(1);
    await expect(heatmap).toContainText("Current registrations only");

    const lead = panel.getByRole("region", { name: "How far ahead people sign up" });
    await expect(lead).toContainText("Half of the sign-ups came at least");
    await expect(lead).toContainText("More than 30 days");

    const pace = panel.getByRole("region", { name: "Sign-up pace" });
    await expect(pace.getByText("Estimate", { exact: true })).toBeVisible();
    await expect(pace).toContainText("At this pace");

    const compare = panel.getByRole("region", { name: "Compared with your other events" });
    await expect(compare.getByRole("columnheader", { name: /Your usual/ })).toBeVisible();
    await expect(compare.getByRole("columnheader", { name: /Last event/ })).toContainText("Past meetup 3");
    await expect(compare.getByRole("rowheader", { name: /Registrations at this point \(10 days before\)/ })).toBeVisible();
    await expect(compare).toContainText("your usual at this point (10 days before the start)");

    const attendance = panel.getByRole("region", { name: "Are you still coming?" });
    await expect(attendance).toContainText("Replied · 3 of 4");
    await expect(attendance).toContainText("75%");
    await expect(attendance).toContainText("Typical reply time");
    await expect(attendance).toContainText("2 h");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("a finished event's Feedback tab shows the response rate, responses by day and choice counts", async ({ browser }) => {
  const { context, page, errors } = await ownerPage(browser);
  try {
    await page.goto(`/dashboard/${orgSlug}/event/${pastId}?tab=feedback`);
    const responses = page.getByRole("region", { name: "Responses" });
    await expect(responses).toContainText("Response rate 60%: 3 responses for 5 people checked in.");
    await expect(responses.getByRole("heading", { name: "Responses by day" })).toBeVisible();
    await expect(responses.getByRole("table", { name: /Feedback responses per day/ }).getByRole("row")).toHaveCount(3);
    await expect(responses.getByRole("heading", { name: /How did you hear about us\?/ })).toBeVisible();
    await expect(responses.getByText("Newsletter", { exact: true })).toBeVisible();
    await expect(responses.getByText("Other", { exact: true })).toBeVisible();
    await expect(responses).not.toContainText("A podcast I like");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("the comparison stays with owners and admins", async ({ browser }) => {
  // A co-organiser with the registrations grant sees the timing cards but not other events.
  const collaboratorEmail = `insights-collab-${suffix}@example.test`;
  const collaborator = await prisma.user.create({ data: { email: collaboratorEmail, name: "Insights Collaborator", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  try {
    await prisma.eventCollaborator.create({ data: { eventId: currentId, userId: collaborator.id, permissions: ["MANAGE_REGISTRATIONS"] } });
    const context = await newContext(browser);
    const page = await context.newPage();
    try {
      await page.request.get("/api/auth/csrf");
      await page.goto("/login?callbackUrl=%2Fdashboard");
      await waitForHydration(page, "input[type=password]");
      await page.getByRole("textbox", { name: /^Email/ }).fill(collaboratorEmail);
      await page.locator('input[type="password"]:visible').fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/dashboard/);
      await page.goto(`/dashboard/${orgSlug}/event/${currentId}?tab=analytics`);
      const panel = page.getByRole("tabpanel", { name: "Analytics", exact: true });
      await expect(panel.getByRole("region", { name: "Day and hour of sign-ups" })).toBeVisible();
      await expect(panel.getByRole("region", { name: "Compared with your other events" })).toHaveCount(0);
      await expect(panel).not.toContainText("Past meetup");
    } finally {
      await context.close();
    }
  } finally {
    await prisma.user.delete({ where: { id: collaborator.id } });
  }
});
