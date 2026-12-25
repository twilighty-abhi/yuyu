import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Call for speakers, part 3 (docs/SPEAKER_CALL.md, "Decisions"): the owner
 * accepts one proposal and rejects another (nothing reaches the speaker
 * yet), presses Send decisions, the speaker confirms through their private
 * proposal link (the acceptance email's own link opens the same page; its
 * token is read by the worker, so the receipt's manage link is used here),
 * and the owner places the confirmed talk
 * from the schedule's Unscheduled tray as a draft session with its speaker.
 */

test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `decisions-${suffix}`;
const password = "proposal-decisions-browser-password";
const ownerEmail = `decisions-owner-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
let acceptedId = "";
let rejectedId = "";
// The speaker's manage link from the receipt (only its digest is stored).
const manageToken = randomBytes(32).toString("base64url");
const userIds: string[] = [];

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Proposal decisions ${suffix}`, slug: orgSlug } })).id;
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Decisions owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } } });
  userIds.push(owner.id);
  const start = new Date(Date.now() + 30 * 86_400_000);
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: "Community repair conference",
      slug: `decisions-event-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 8 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      scheduleTracks: { create: { name: "Main hall" } },
      speakerCall: { create: { status: "CLOSED", formats: { create: { name: "Workshop", durationMinutes: 90 } } } },
    },
    include: { speakerCall: { include: { formats: true } } },
  });
  eventId = event.id;
  const call = event.speakerCall!;
  const base = { callId: call.id, formatId: call.formats[0]!.id, status: "SUBMITTED" as const, submittedAt: new Date() };
  acceptedId = (await prisma.speakerProposal.create({ data: { ...base, title: "Fixing bikes with spare parts", abstract: "A hands-on session.", submitterName: "Robin Example", submitterEmail: `robin-${suffix}@example.test`, manageTokenHash: createHash("sha256").update(manageToken, "utf8").digest("hex") } })).id;
  rejectedId = (await prisma.speakerProposal.create({ data: { ...base, title: "A talk we can't fit", abstract: "Maybe next time.", submitterName: "Kim Example", submitterEmail: `kim-${suffix}@example.test` } })).id;
});

test.afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { OR: [acceptedId, rejectedId].map((id) => ({ payload: { path: ["proposalId"], equals: id } })) } });
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function signIn(page: Page, callback: string, ip: string) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": ip });
  await page.request.get("/api/auth/csrf");
  await page.goto(`/login?callbackUrl=${encodeURIComponent(callback)}`);
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${callback.replaceAll("/", "\\/")}$`));
}

test("the owner decides privately, then sends every decision at once", async ({ page }) => {
  const listPath = `/dashboard/${orgSlug}/event/${eventId}/proposals`;
  await signIn(page, `${listPath}/${acceptedId}`, "192.0.2.171");
  await page.getByRole("radio", { name: "Accept" }).click();
  await page.getByRole("button", { name: "Save decision" }).click();
  await expect(page.getByText("Accepted, not sent yet").first()).toBeVisible();
  // Nothing reaches the speaker yet.
  expect((await prisma.speakerProposal.findUniqueOrThrow({ where: { id: acceptedId } })).status).toBe("SUBMITTED");

  await page.goto(`${listPath}/${rejectedId}`);
  await page.getByRole("radio", { name: "Reject" }).click();
  await page.getByRole("button", { name: "Save decision" }).click();
  await expect(page.getByText("Not selected, not sent yet").first()).toBeVisible();

  await page.goto(listPath);
  await expect(page.getByText("Ready to send: 1 accepted, 1 not selected.")).toBeVisible();
  await page.getByRole("button", { name: "Send 2 decisions" }).click();
  await page.getByRole("alertdialog", { name: "Send 2 decisions?" }).getByRole("button", { name: "Send decisions" }).click();
  await expect(page.getByText("2 decisions sent")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send decisions" })).toBeDisabled();

  const accepted = await prisma.speakerProposal.findUniqueOrThrow({ where: { id: acceptedId } });
  const rejected = await prisma.speakerProposal.findUniqueOrThrow({ where: { id: rejectedId } });
  expect(accepted.status).toBe("ACCEPTED");
  expect(rejected.status).toBe("REJECTED");
  // The acceptance got its own private link, stored only as a digest.
  expect(accepted.responseTokenHash).toMatch(/^[0-9a-f]{64}$/);
  expect(rejected.responseTokenHash).toBeNull();
});

test("the speaker confirms through their private proposal link", async ({ page }) => {
  const response = await page.goto(`/proposal/${manageToken}`);
  expect(response?.headers()["cache-control"]).toContain("no-store");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.getByText("Please confirm whether you can speak.")).toBeVisible();
  await page.getByRole("button", { name: "Confirm I'll speak" }).click();
  await expect(page.getByText("You confirmed.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm I'll speak" })).toHaveCount(0);
  const proposal = await prisma.speakerProposal.findUniqueOrThrow({ where: { id: acceptedId }, include: { eventSpeaker: true } });
  expect(proposal.status).toBe("CONFIRMED");
  expect(proposal.eventSpeaker).toMatchObject({ name: "Robin Example", visibility: "DRAFT" });
});

test("the owner places the confirmed talk from the Unscheduled tray", async ({ page }) => {
  const schedulePath = `/dashboard/${orgSlug}/event/${eventId}/schedule`;
  await signIn(page, schedulePath, "192.0.2.172");
  const tray = page.getByRole("region", { name: "Unscheduled" });
  await expect(tray.getByText("Fixing bikes with spare parts")).toBeVisible();
  await expect(tray.getByText("Speaker confirmed")).toBeVisible();
  await expect(tray.getByText("A talk we can't fit")).toHaveCount(0);
  await tray.getByRole("button", { name: "Place in schedule" }).click();
  await tray.getByRole("button", { name: "Place as draft session" }).click();
  await expect(tray.getByText("Nothing waiting: every accepted proposal is in the schedule.")).toBeVisible();
  const session = await prisma.eventSession.findFirstOrThrow({ where: { eventId }, include: { speakers: true } });
  expect(session).toMatchObject({ title: "Fixing bikes with spare parts", type: "Workshop", visibility: "DRAFT" });
  expect(session.endDateTime.getTime() - session.startDateTime.getTime()).toBe(90 * 60_000);
  expect(session.speakers).toHaveLength(1);
});
