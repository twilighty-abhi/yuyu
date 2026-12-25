import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Call for speakers, part 1 (docs/SPEAKER_CALL.md): the owner starts and
 * opens the call, a speaker sends a proposal signed out, then edits and
 * withdraws it through the private link from the receipt.
 */

test.describe.configure({ mode: "serial" });
test.use({ extraHTTPHeaders: { "cf-connecting-ip": "198.18.44.10" } });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `cfs-${suffix}`;
const eventSlug = `cfs-event-${suffix}`;
const password = "speaker-call-browser-password";
const ownerEmail = `cfs-owner-${suffix}@example.test`;
const speakerEmail = `cfs-speaker-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
const userIds: string[] = [];

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Speaker call ${suffix}`, slug: orgSlug } })).id;
  eventId = (
    await prisma.event.create({
      data: {
        organisationId,
        title: "Community repair meetup",
        slug: eventSlug,
        startDateTime: new Date(Date.now() + 30 * 86_400_000),
        endDateTime: new Date(Date.now() + 30 * 86_400_000 + 6 * 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
      },
    })
  ).id;
  const user = await prisma.user.create({
    data: { email: ownerEmail, name: "Call owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
  });
  userIds.push(user.id);
});

test.afterAll(async () => {
  const proposals = await prisma.speakerProposal.findMany({ where: { call: { eventId } }, select: { id: true } });
  await prisma.outboxMessage.deleteMany({ where: { kind: "proposal-received", OR: proposals.map((proposal) => ({ payload: { path: ["proposalId"], equals: proposal.id } })) } });
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": "192.0.2.144" });
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test("a public call page is not found before a call exists", async ({ page }) => {
  const response = await page.goto(`/${orgSlug}/${eventSlug}/call-for-speakers`);
  expect(response?.status()).toBe(404);
});

test("the owner starts the call as a draft and opens it", async ({ page }) => {
  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}/speaker-call`);
  await page.getByRole("button", { name: "Start a call for speakers" }).click();
  await expect(page.getByRole("heading", { name: /Call status/ })).toBeVisible();
  await expect(page.getByText("Draft", { exact: true }).first()).toBeVisible();
  for (const name of ["Talk", "Workshop", "Lightning talk"]) await expect(page.getByRole("button", { name: `Edit ${name}`, exact: true })).toBeVisible();

  // A draft call is hidden from the public.
  const anonymous = await page.context().browser()!.newContext();
  expect((await (await anonymous.newPage()).goto(`/${orgSlug}/${eventSlug}/call-for-speakers`))?.status()).toBe(404);
  await anonymous.close();

  await page.getByLabel("Introduction").fill("We'd love talks about fixing and reusing things.");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.getByRole("button", { name: "Open the call" }).click();
  await expect(page.getByText("Taking proposals").first()).toBeVisible();
  await expect(page.getByTestId("speaker-call-url")).toContainText(`/${orgSlug}/${eventSlug}/call-for-speakers`);

  // A question for speakers, as the question builder stores it.
  const call = await prisma.speakerCall.findUniqueOrThrow({ where: { eventId } });
  await prisma.speakerCallField.create({ data: { callId: call.id, key: "spoken_before", label: "Have you spoken before?", type: RegistrationFieldType.RADIO, required: true, options: ["Yes", "No"], sortOrder: 1 } });
});

test("a speaker sends a proposal by email, then edits and withdraws it from the private link", async ({ page }) => {
  await page.goto(`/${orgSlug}/${eventSlug}/call-for-speakers`);
  await expect(page.getByRole("heading", { name: "Call for speakers", level: 1 })).toBeVisible();
  await expect(page.getByText("We'd love talks about fixing and reusing things.")).toBeVisible();
  await page.getByLabel("Your name").fill("Robin Example");
  await page.getByLabel("Email", { exact: true }).fill(speakerEmail);
  await page.getByLabel("Title").fill("Repairing everyday electronics");
  await page.getByRole("radio", { name: /Workshop/ }).click();
  await page.getByLabel("Abstract").fill("A hands-on session on fixing common gadgets.");
  await page.getByRole("button", { name: "Send proposal" }).click();
  // The required question is checked before anything is sent.
  await expect(page.getByTestId("proposal-sent")).toHaveCount(0);
  await page.getByRole("radio", { name: "Yes" }).click();
  await page.getByRole("button", { name: "Send proposal" }).click();
  await expect(page.getByTestId("proposal-sent")).toContainText(speakerEmail);

  const proposal = await prisma.speakerProposal.findFirstOrThrow({ where: { call: { eventId } } });
  expect(proposal).toMatchObject({ title: "Repairing everyday electronics", submitterEmail: speakerEmail, status: "SUBMITTED" });
  const receipt = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "proposal-received", payload: { path: ["proposalId"], equals: proposal.id } } });
  const token = (receipt.payload as { manageToken: string }).manageToken;

  const response = await page.goto(`/proposal/${token}`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["cache-control"]).toContain("no-store");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.getByRole("heading", { name: "Your proposal" })).toBeVisible();
  await expect(page.getByText(speakerEmail)).toHaveCount(0);

  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Title").fill("Fixing things together");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("heading", { name: "Fixing things together" })).toBeVisible();

  await page.getByRole("button", { name: "Withdraw" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Withdraw" }).click();
  await expect(page.getByText("Withdrawn", { exact: true })).toBeVisible();
  expect((await prisma.speakerProposal.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe("WITHDRAWN");

  // A made-up link shows the "no longer valid" page.
  await page.goto(`/proposal/${"x".repeat(43)}`);
  await expect(page.getByText("This link is no longer valid")).toBeVisible();
});
