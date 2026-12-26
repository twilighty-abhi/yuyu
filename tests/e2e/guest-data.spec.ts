import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test } from "@playwright/test";

/*
 * Guests' data requests in the browser (docs/ACCOUNT_DELETION.md#guests-without-an-account):
 * the /my-data form answers the same for any address; the emailed link's
 * page lists the address's registrations, cancels an upcoming one and removes
 * the details from a past one after confirming; an unknown link gets one
 * answer.
 *
 * The outbox worker may deliver (and so remove) the emailed link before the
 * test reads it, so the test stores a link whose raw value it knows: the
 * page and actions check only the digest.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const address = `guest-data-${suffix}@example.test`;
const DAY = 86_400_000;
let organisationId = "";
let ip = 120;

async function knownLink() {
  const token = randomBytes(32).toString("base64url");
  await prisma.verificationToken.create({ data: { identifier: `guest-data:${address}`, token: createHash("sha256").update(token).digest("hex"), expires: new Date(Date.now() + 3_600_000) } });
  return token;
}

async function event(title: string, startOffsetDays: number) {
  const start = new Date(Date.now() + startOffsetDays * DAY);
  return prisma.event.create({
    data: {
      organisationId,
      title,
      slug: `${title.toLowerCase().replaceAll(" ", "-")}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Riverside Makers ${suffix}`, slug: `riverside-${suffix}` } })).id;
  const upcoming = await event("Spring Workshop", 20);
  const past = await event("Winter Meetup", -20);
  for (const target of [upcoming, past]) {
    await prisma.rSVP.create({ data: { eventId: target.id, guestName: "Asha Guest", guestEmail: address, attendeeKey: `guest:${address}`, status: RsvpStatus.CONFIRMED } });
  }
});

test.afterAll(async () => {
  await prisma.verificationToken.deleteMany({ where: { identifier: `guest-data:${address}` } });
  await prisma.outboxMessage.deleteMany({ where: { kind: "guest-data-link", payload: { path: ["to"], equals: address } } });
  await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
  await prisma.auditEvent.deleteMany({ where: { organisationId } });
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.100.${ip++}` });
});

test("the request form answers the same whether or not the address has registrations", async ({ page }) => {
  for (const email of [address, `nobody-${suffix}@example.test`]) {
    await page.goto("/my-data");
    await expect(page.getByRole("heading", { name: "Your registrations without an account" })).toBeVisible();
    const input = page.getByRole("textbox", { name: "Email address" });
    await expect.poll(() => input.evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
    await input.fill(email);
    await page.getByRole("button", { name: "Email me a link" }).click();
    await expect(page.getByRole("status").filter({ hasText: "If there are registrations made with that address" })).toBeVisible();
  }
  await expect.poll(() => prisma.verificationToken.count({ where: { identifier: `guest-data:${address}` } })).toBe(1);
  expect(await prisma.verificationToken.count({ where: { identifier: `guest-data:nobody-${suffix}@example.test` } })).toBe(0);
});

test("the linked page cancels an upcoming registration and removes details from a past one", async ({ page }) => {
  const token = await knownLink();
  const response = await page.goto(`/my-data/${token}`);
  expect(response?.headers()["cache-control"] ?? "").toContain("no-store");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.getByRole("heading", { name: "Your registrations", exact: true })).toBeVisible();
  await expect(page.getByText(`g•••@example.test`)).toBeVisible();
  await expect(page.getByText("Spring Workshop")).toBeVisible();
  await expect(page.getByText("Winter Meetup")).toBeVisible();
  // Opening the page changed nothing.
  expect(await prisma.rSVP.count({ where: { event: { organisationId }, attendeeKey: `guest:${address}` } })).toBe(2);

  await page.getByRole("button", { name: "Cancel registration" }).click();
  const cancelDialog = page.getByRole("alertdialog");
  await expect(cancelDialog).toContainText("Spring Workshop");
  await cancelDialog.getByRole("button", { name: "Cancel it" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Your registration for Spring Workshop was cancelled." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel registration" })).toHaveCount(0);

  await page.getByRole("button", { name: "Remove my details" }).click();
  const removeDialog = page.getByRole("alertdialog");
  await expect(removeDialog).toContainText("Winter Meetup");
  await removeDialog.getByRole("button", { name: "Remove my details" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Your details were removed from 1 registration." })).toBeVisible();
  await expect(page.getByText("Nothing left to show")).toBeVisible();

  const remaining = await prisma.rSVP.findMany({ where: { event: { organisationId } }, select: { guestName: true, guestEmail: true } });
  expect(remaining).toHaveLength(1);
  expect(remaining[0]!.guestName).toBe("Deleted person");
  expect(remaining[0]!.guestEmail).toMatch(/@anonymised\.invalid$/);
});

test("an unknown link gets one answer and a way to ask again", async ({ page }) => {
  await page.goto(`/my-data/${randomBytes(32).toString("base64url")}`);
  await expect(page.getByText("This link has expired or doesn't work")).toBeVisible();
  await page.getByRole("link", { name: "Get a new link" }).click();
  await expect(page).toHaveURL(/\/my-data$/);
});
