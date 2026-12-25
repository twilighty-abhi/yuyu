import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Call for speakers, part 2 (docs/SPEAKER_CALL.md, "Reviewing proposals"):
 * a reviewer holding only the REVIEW_PROPOSALS grant sees the review link
 * and nothing else of the event, never their own proposal, no names under
 * anonymous review and no CSV; they score a proposal. The owner then sees
 * the names, the average, the comment and downloads the CSV.
 */

test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `review-${suffix}`;
const password = "proposal-review-browser-password";
const ownerEmail = `review-owner-${suffix}@example.test`;
const reviewerEmail = `review-reviewer-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
let openId = "";
let ownId = "";
const userIds: string[] = [];

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Proposal review ${suffix}`, slug: orgSlug } })).id;
  const hash = await bcrypt.hash(password, 12);
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Review owner", passwordHash: hash, emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } } });
  const reviewer = await prisma.user.create({ data: { email: reviewerEmail, name: "Kim Reviewer", passwordHash: hash, emailVerified: new Date() } });
  userIds.push(owner.id, reviewer.id);
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: "Community repair conference",
      slug: `review-event-${suffix}`,
      startDateTime: new Date(Date.now() + 30 * 86_400_000),
      endDateTime: new Date(Date.now() + 30 * 86_400_000 + 6 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      collaborators: { create: { userId: reviewer.id, permissions: [EventPermission.REVIEW_PROPOSALS] } },
      speakerCall: { create: { status: "OPEN", anonymousReview: true, formats: { create: { name: "Talk", durationMinutes: 30 } } } },
    },
    include: { speakerCall: { include: { formats: true } } },
  });
  eventId = event.id;
  const call = event.speakerCall!;
  const base = { callId: call.id, formatId: call.formats[0]!.id, status: "SUBMITTED" as const, submittedAt: new Date() };
  openId = (await prisma.speakerProposal.create({ data: { ...base, title: "Fixing bikes with spare parts", abstract: "A practical session.", submitterName: "Robin Visible", submitterEmail: `robin-${suffix}@example.test` } })).id;
  ownId = (await prisma.speakerProposal.create({ data: { ...base, title: "The reviewer's own talk", abstract: "Mine.", submitterName: "Kim Reviewer", submitterEmail: reviewerEmail } })).id;
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function signIn(page: Page, email: string, callback: string, ip: string) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": ip });
  await page.request.get("/api/auth/csrf");
  await page.goto(`/login?callbackUrl=${encodeURIComponent(callback)}`);
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${callback.replaceAll("/", "\\/")}$`));
}

test("a reviewer sees only the review link, scores a proposal and never sees their own", async ({ page }) => {
  const eventPath = `/dashboard/${orgSlug}/event/${eventId}`;
  await signIn(page, reviewerEmail, eventPath, "192.0.2.161");
  await expect(page.getByRole("heading", { name: "Proposals to review" })).toBeVisible();
  await expect(page.getByText("1 proposal waiting for your review.")).toBeVisible();
  // Nothing else of the event: no tab bar.
  await expect(page.getByRole("tab", { name: /Guests/ })).toHaveCount(0);

  await page.getByRole("link", { name: "Review proposals" }).click();
  await expect(page).toHaveURL(new RegExp(`${eventPath}/proposals$`));
  await expect(page.getByText("Anonymous review")).toBeVisible();
  await expect(page.getByRole("link", { name: "Fixing bikes with spare parts" })).toBeVisible();
  await expect(page.getByText("The reviewer's own talk")).toHaveCount(0);
  await expect(page.getByText("Robin Visible")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Download CSV" })).toHaveCount(0);

  await page.getByRole("link", { name: "Fixing bikes with spare parts" }).click();
  await expect(page.getByRole("heading", { name: "Fixing bikes with spare parts", level: 1 })).toBeVisible();
  await expect(page.getByText("Hidden: this call uses anonymous review.")).toBeVisible();
  await page.getByRole("radio", { name: /^4/ }).click();
  await page.getByLabel("Comment for the organisers").fill("Clear plan and a useful topic.");
  await page.getByRole("button", { name: "Save review" }).click();
  await expect(page.getByText("Review saved")).toBeVisible();
  await expect(page.getByRole("button", { name: "Update review" })).toBeVisible();
  const review = await prisma.proposalReview.findFirstOrThrow({ where: { proposalId: openId } });
  expect(review).toMatchObject({ score: 4, comment: "Clear plan and a useful topic." });

  // Their own proposal is not found, and so is the organiser CSV.
  expect((await page.goto(`${eventPath}/proposals/${ownId}`))?.status()).toBe(404);
  expect((await page.request.get(`/api/exports/events/${eventId}/proposals`)).status()).toBe(404);
  // Other parts of the event stay closed.
  expect((await page.goto(`${eventPath}/speaker-call`))?.status()).toBe(404);
});

test("the owner sees names, the average and the comment, and downloads the CSV", async ({ page }) => {
  const listPath = `/dashboard/${orgSlug}/event/${eventId}/proposals`;
  await signIn(page, ownerEmail, listPath, "192.0.2.162");
  const row = page.getByRole("row", { name: /Fixing bikes with spare parts/ });
  await expect(row).toContainText("Robin Visible");
  await expect(row).toContainText("4.0");
  await expect(page.getByRole("link", { name: "The reviewer's own talk" })).toBeVisible();

  await page.getByRole("link", { name: "Fixing bikes with spare parts" }).click();
  await expect(page.getByText("Clear plan and a useful topic.")).toBeVisible();
  await expect(page.getByText(/Kim Reviewer · 4\/5/)).toBeVisible();

  const csv = await page.request.get(`/api/exports/events/${eventId}/proposals`);
  expect(csv.status()).toBe(200);
  expect(csv.headers()["content-type"]).toContain("text/csv");
  const body = await csv.text();
  expect(body).toContain("Kim Reviewer (4): Clear plan and a useful topic.");
  expect(body).toContain(`robin-${suffix}@example.test`);
});
