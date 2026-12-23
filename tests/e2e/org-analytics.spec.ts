import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/*
 * Organisation analytics in a real browser (docs/FEATURES.md, "Organisation
 * analytics"): an owner picks a custom period with typed dates, the URL holds
 * it and a reload shows the same view; a tag filter becomes a removable chip;
 * the CSV link carries the filters and returns only matching rows; every tab
 * renders; the filter bar works from the keyboard; a plain member is sent
 * away and refused the CSV.
 */
test.describe.configure({ mode: "serial", timeout: 120_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = "org-analytics-password";
const ownerEmail = `org-analytics-owner-${suffix}@example.test`;
const memberEmail = `org-analytics-member-${suffix}@example.test`;
const orgSlug = `org-analytics-${suffix}`;
const DAY = 86_400_000;
let organisationId = "";
let userIds: string[] = [];
let ipCounter = 10;

async function newContext(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext(options);
  // Its own TEST-NET-2 block (198.18.30.x) so per-IP limits are not shared with other specs.
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.18.30.${(ipCounter++ % 240) + 10}` });
  return context;
}

async function signIn(page: Page, email: string) {
  await page.request.get("/api/auth/csrf");
  for (let attempt = 1; ; attempt++) {
    await page.goto("/login");
    const emailInput = page.getByRole("textbox", { name: /^Email/ });
    await expect.poll(() => emailInput.evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
    await emailInput.fill(email);
    await page.locator('input[type="password"]:visible').fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Invalid email or password" });
    await expect.poll(async () => !new URL(page.url()).pathname.startsWith("/login") || (await failed.count()) > 0, { timeout: 60_000 }).toBe(true);
    if (!new URL(page.url()).pathname.startsWith("/login")) return;
    if (attempt === 3) throw new Error("Sign-in failed three times");
  }
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
const sessions = new Map<string, StorageState>();

async function signedIn(browser: Browser, email: string) {
  if (!sessions.has(email)) {
    const signInContext = await newContext(browser);
    await signIn(await signInContext.newPage(), email);
    sessions.set(email, await signInContext.storageState());
    await signInContext.close();
  }
  const context = await newContext(browser, { storageState: sessions.get(email) });
  return { context, page: await context.newPage() };
}

const base = () => `/dashboard/${orgSlug}/analytics`;
const day = (at: Date) => at.toISOString().slice(0, 10);

test.beforeAll(async () => {
  const passwordHash = await bcrypt.hash(password, 12);
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Analytics Owner", passwordHash, emailVerified: new Date() } });
  const member = await prisma.user.create({ data: { email: memberEmail, name: "Analytics Member", passwordHash, emailVerified: new Date() } });
  userIds = [owner.id, member.id];
  organisationId = (
    await prisma.organisation.create({
      data: {
        name: `Analytics ${suffix}`,
        slug: orgSlug,
        memberships: {
          create: [
            { userId: owner.id, role: MembershipRole.OWNER },
            { userId: member.id, role: MembershipRole.MEMBER },
          ],
        },
      },
    })
  ).id;
  const make = async (title: string, daysAgo: number, tags: string[], guests: number) => {
    const start = new Date(Date.now() - daysAgo * DAY);
    const event = await prisma.event.create({
      data: {
        organisationId,
        title: `${title} ${suffix}`,
        slug: `${title.toLowerCase()}-${suffix}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 2 * 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        tags,
        page: { create: { isPublished: true } },
      },
    });
    for (let index = 0; index < guests; index += 1) {
      await prisma.rSVP.create({
        data: { eventId: event.id, status: RsvpStatus.CONFIRMED, attendeeKey: `guest:${title}-${index}-${suffix}@example.test`, guestName: "Guest", guestEmail: `${title}-${index}-${suffix}@example.test`, checkedInAt: index % 2 ? start : null, createdAt: new Date(start.getTime() - 2 * DAY) },
      });
    }
  };
  await make("Meetup", 10, ["meetup"], 6);
  await make("Workshop", 20, ["workshop"], 2);
  await make("Archive", 400, ["meetup"], 3);
});

test.afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId } });
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

const keyNumber = (page: Page, label: string) => page.getByRole("list", { name: "Key numbers" }).getByText(label, { exact: true }).locator("xpath=following-sibling::span[1]");

test("a custom period typed into the date fields is kept in the URL and survives a reload", async ({ browser }) => {
  const { context, page } = await signedIn(browser, ownerEmail);
  await page.goto(base());
  await expect(page.getByRole("heading", { name: "Analytics", level: 1 })).toBeVisible();
  await expect(keyNumber(page, "Events")).toHaveText("2");
  await expect(page.getByText("Crew are left out of every number.")).toBeVisible();

  const from = day(new Date(Date.now() - 15 * DAY));
  const to = day(new Date());
  await page.getByTestId("org-analytics-period").locator("> summary").click();
  await page.getByLabel("From", { exact: true }).fill(from);
  await page.getByLabel("To", { exact: true }).fill(to);
  await page.getByRole("button", { name: "Apply dates" }).click();
  await expect(page).toHaveURL(new RegExp(`from=${from}&to=${to}`));
  await expect(keyNumber(page, "Events")).toHaveText("1");

  await page.reload();
  await expect(keyNumber(page, "Events")).toHaveText("1");
  await expect(page.getByTestId("org-analytics-period").locator("> summary")).toContainText("–");
  await context.close();
});

test("a tag filter becomes a removable chip, and the CSV link carries the filters", async ({ browser }) => {
  const { context, page } = await signedIn(browser, ownerEmail);
  await page.goto(`${base()}?range=all`);
  await expect(keyNumber(page, "Events")).toHaveText("3");

  await page.getByTestId("org-analytics-filters").locator("> summary").click();
  await page.getByRole("checkbox", { name: "meetup" }).check();
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/tag=meetup/);
  const chip = page.getByRole("link", { name: "Remove filter Tag: meetup" });
  await expect(chip).toBeVisible();
  await expect(keyNumber(page, "Events")).toHaveText("2");
  await expect(page.getByText("Series dates are left out")).toBeVisible();

  const csv = page.getByRole("link", { name: "Download CSV" });
  const href = (await csv.getAttribute("href")) ?? "";
  expect(href).toContain(`/api/exports/orgs/${orgSlug}/analytics?`);
  expect(href).toContain("range=all");
  expect(href).toContain("tag=meetup");
  const response = await page.request.get(href);
  expect(response.status()).toBe(200);
  const lines = (await response.text()).replace(/^﻿/, "").trim().split("\n");
  expect(lines).toHaveLength(3);
  expect(lines.slice(1).every((line) => line.includes("meetup"))).toBe(true);

  await chip.click();
  await expect(page).not.toHaveURL(/tag=/);
  await expect(page.getByRole("link", { name: "Remove filter Tag: meetup" })).toHaveCount(0);
  await expect(keyNumber(page, "Events")).toHaveText("3");
  await context.close();
});

test("every tab renders, and the filter bar works from the keyboard", async ({ browser }) => {
  const { context, page } = await signedIn(browser, ownerEmail);
  await page.goto(`${base()}?range=12m`);
  const tabs = page.getByRole("navigation", { name: "Analytics sections" });
  await tabs.getByRole("link", { name: "Audience" }).click();
  await expect(page.getByRole("heading", { name: "Who took a place" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "New and returning people" })).toBeVisible();
  await tabs.getByRole("link", { name: "Timing" }).click();
  await expect(page.getByRole("heading", { name: "When people sign up" })).toBeVisible();
  await expect(page.getByRole("table", { name: /Registrations by weekday and hour/ })).toHaveCount(1);
  await tabs.getByRole("link", { name: "Events" }).click();
  await expect(page.getByRole("heading", { name: "Every event" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "By tag" })).toBeVisible();
  await tabs.getByRole("link", { name: "Page visits" }).click();
  await expect(page.getByText("No page visits counted")).toBeVisible();
  await expect(page).toHaveURL(/view=traffic/);

  // Keyboard: open Compare with Enter and choose "Previous period".
  await page.getByTestId("org-analytics-compare").locator("> summary").focus();
  await page.keyboard.press("Enter");
  await page.getByRole("link", { name: "Previous period" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/compare=previous/);
  await expect(page).toHaveURL(/view=traffic/);

  // Switching basis keeps the other filters.
  await page.getByRole("navigation", { name: "Count by" }).getByRole("link", { name: "Activity in" }).click();
  await expect(page).toHaveURL(/basis=activity/);
  await page.getByRole("navigation", { name: "Analytics sections" }).getByRole("link", { name: "Overview" }).click();
  await expect(page.getByText("Registrations made", { exact: true })).toBeVisible();
  await context.close();
});

test("an invalid hand-edited period falls back with a notice instead of failing", async ({ browser }) => {
  const { context, page } = await signedIn(browser, ownerEmail);
  const response = await page.goto(`${base()}?from=2026-02-30&to=2026-03-01`);
  expect(response?.status()).toBe(200);
  await expect(page.getByText("Choose valid calendar dates. Showing the last 12 months instead.")).toBeVisible();
  await expect(page.getByTestId("org-analytics-period").locator("> summary")).toContainText("Last 12 months");
  await context.close();
});

test("a plain member is sent away from analytics and refused the CSV", async ({ browser }) => {
  const { context, page } = await signedIn(browser, memberEmail);
  const response = await page.request.get(base(), { maxRedirects: 0 });
  expect([307, 308, 404]).toContain(response.status());
  const csv = await page.request.get(`/api/exports/orgs/${orgSlug}/analytics?range=all`, { maxRedirects: 0 });
  expect(csv.status()).toBe(404);
  expect(await csv.text()).toBe("");
  await context.close();
});
