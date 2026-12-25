import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Share kits (docs/FEATURES.md, "Share kits"): kits start off (no guest
 * panel, no image); an organiser turns them on, opens a speaker's
 * Share kit in Event page, sees the image and copies the tracked link; a
 * draft sponsor has none; turning kits off stops the image route; a guest
 * finds "Share that you're going" on their ticket; and the Analytics tab
 * lists sign-ups by speaker and sponsor links.
 */
test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `kits-${suffix}`;
const eventSlug = `kits-event-${suffix}`;
const password = "share-kits-browser-password";
const ownerEmail = `kits-owner-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
let ownerId = "";
let speakerId = "";
let sponsorId = "";
let ticketToken = "";

let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.36.${(ipCounter++ % 240) + 10}` });

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Example Makers ${suffix.slice(0, 6)}`, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({
    data: {
      organisationId,
      title: `Hardware Night ${suffix.slice(0, 6)}`,
      slug: eventSlug,
      startDateTime: new Date("2035-03-14T18:00:00.000Z"),
      endDateTime: new Date("2035-03-14T21:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  })).id;
  speakerId = (await prisma.eventSpeaker.create({ data: { eventId, name: "Ada Lovelace", slug: "ada-lovelace", visibility: ContentVisibility.PUBLISHED } })).id;
  sponsorId = (await prisma.eventSponsor.create({ data: { eventId, name: "Draft Sponsor Co", visibility: ContentVisibility.DRAFT } })).id;
  const guestEmail = `kits-guest-${suffix}@example.test`;
  ticketToken = (await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${guestEmail}`, guestName: "Grace Hopper", guestEmail, status: RsvpStatus.CONFIRMED } })).checkInToken;
  ownerId = (await prisma.user.create({
    data: {
      email: ownerEmail,
      name: "Kits Owner",
      passwordHash: await bcrypt.hash(password, 12),
      emailVerified: new Date(),
      memberships: { create: { organisationId, role: MembershipRole.OWNER } },
    },
  })).id;
});

test.afterAll(async () => {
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

test("kits start off; an organiser turns them on, opens a speaker's share kit, and a draft sponsor has none", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(120_000);
  // Off by default: the guest sees no share option and the image route is a 404.
  const guest = await browser.newContext({ baseURL, extraHTTPHeaders: clientAddress() });
  try {
    const guestPage = await guest.newPage();
    await guestPage.goto(`/ticket/${ticketToken}`);
    await expect(guestPage.getByText(/You.re in/)).toBeVisible({ timeout: 60_000 });
    await expect(guestPage.getByTestId("ticket-share-kit")).toHaveCount(0);
  } finally {
    await guest.close();
  }
  expect((await page.request.get(`/api/share-kit/speaker/${speakerId}?format=landscape`)).status()).toBe(404);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=page&sub=page`);
  const settings = page.getByTestId("share-kit-settings");
  await expect(settings).toBeVisible({ timeout: 60_000 });

  // While off, the dialog points to the switch instead of showing a kit.
  await page.getByRole("button", { name: "Share kit for Ada Lovelace" }).click();
  const dialog = page.getByRole("dialog", { name: "Share kit: Ada Lovelace" });
  await expect(dialog).toContainText("Turn on Offer share kits");
  await expect(dialog.getByTestId("share-kit-preview")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const offerSwitch = settings.getByRole("switch", { name: /Offer share kits/ });
  await expect(offerSwitch).not.toBeChecked();
  await offerSwitch.click();
  await expect(page.getByText("Share kits saved")).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await prisma.eventPage.findUniqueOrThrow({ where: { eventId } })).shareKitsEnabled).toBe(true);
  await expect(offerSwitch).toBeChecked();

  await page.getByRole("button", { name: "Share kit for Ada Lovelace" }).click();
  await expect(dialog).toBeVisible();
  const preview = dialog.getByTestId("share-kit-preview");
  await expect(preview).toHaveAttribute("src", `/api/share-kit/speaker/${speakerId}?format=square`);
  // The image really loads.
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 30_000 }).toBe(1080);
  await dialog.getByRole("radio", { name: /Story/ }).click();
  await expect(preview).toHaveAttribute("src", `/api/share-kit/speaker/${speakerId}?format=story`);
  await expect(dialog.getByRole("link", { name: /Download story image/ })).toHaveAttribute("href", `/api/share-kit/speaker/${speakerId}?format=story&download=1`);
  const link = dialog.getByRole("textbox", { name: "Link" });
  await expect(link).toHaveValue(new RegExp(`/${orgSlug}/${eventSlug}\\?utm_source=speaker&utm_medium=social&utm_campaign=sp-${speakerId}$`));
  await expect(dialog.getByRole("textbox", { name: "Post text" })).toHaveValue(/^I’m speaking at Hardware Night/);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Share kit for Draft Sponsor Co" }).click();
  const sponsorDialog = page.getByRole("dialog", { name: "Share kit: Draft Sponsor Co" });
  await expect(sponsorDialog).toContainText("Publish this sponsor to share their kit");
  await expect(sponsorDialog.getByTestId("share-kit-preview")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // The public image route answers the draft sponsor with the shared 404.
  const draft = await page.request.get(`/api/share-kit/sponsor/${sponsorId}`);
  expect(draft.status()).toBe(404);
});

test("turning kits off stops the images and hides the guest's share option", async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  // A guest sees "Share that you're going" on their ticket while kits are on.
  const guest = await browser.newContext({ baseURL, extraHTTPHeaders: clientAddress() });
  try {
    const guestPage = await guest.newPage();
    await guestPage.goto(`/ticket/${ticketToken}`);
    const share = guestPage.getByTestId("ticket-share-kit");
    await expect(share).toBeVisible({ timeout: 60_000 });
    await share.getByRole("button", { name: "Show" }).click();
    const preview = share.getByTestId("share-kit-preview");
    await expect(preview).toHaveAttribute("src", `/api/ticket/${ticketToken}/share-card?format=square`);
    await share.getByRole("checkbox", { name: /Show my name \(Grace Hopper\)/ }).click();
    await expect(preview).toHaveAttribute("src", `/api/ticket/${ticketToken}/share-card?format=square&name=1`);
    await expect(share.getByRole("textbox", { name: "Link" })).toHaveValue(new RegExp(`/${orgSlug}/${eventSlug}\\?utm_source=attendee&utm_medium=social$`));
    const card = await guestPage.request.get(`/api/ticket/${ticketToken}/share-card?format=landscape`);
    expect(card.status()).toBe(200);
    expect(card.headers()["cache-control"]).toBe("private, no-store");
  } finally {
    await guest.close();
  }

  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=page&sub=page`);
  const settings = page.getByTestId("share-kit-settings");
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.getByRole("switch", { name: /Offer share kits/ }).click();
  await expect(page.getByText("Share kits saved")).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await prisma.eventPage.findUniqueOrThrow({ where: { eventId } })).shareKitsEnabled).toBe(false);

  expect((await page.request.get(`/api/share-kit/speaker/${speakerId}?format=landscape`)).status()).toBe(404);
  const after = await browser.newContext({ baseURL, extraHTTPHeaders: clientAddress() });
  try {
    const guestPage = await after.newPage();
    await guestPage.goto(`/ticket/${ticketToken}`);
    await expect(guestPage.getByText(/You.re in/)).toBeVisible({ timeout: 60_000 });
    await expect(guestPage.getByTestId("ticket-share-kit")).toHaveCount(0);
  } finally {
    await after.close();
  }
  await prisma.eventPage.update({ where: { eventId }, data: { shareKitsEnabled: true } });
});

test("Analytics lists sign-ups by speaker and sponsor links", async ({ page }) => {
  test.setTimeout(120_000);
  // What the minute flush writes for visits through Ada's link.
  await prisma.eventTrafficSource.create({
    data: { eventId, day: new Date(new Date().toISOString().slice(0, 10)), source: "speaker", medium: "social", campaign: `sp-${speakerId}`, views: 6, registrations: 2 },
  });
  await signIn(page);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=analytics`);
  const card = page.getByTestId("share-kit-reach-card");
  await expect(card).toBeVisible({ timeout: 60_000 });
  const row = card.getByRole("row", { name: /Ada Lovelace/ });
  await expect(row).toContainText("Speaker");
  await expect(row).toContainText("6");
  await expect(row).toContainText("2");
});
