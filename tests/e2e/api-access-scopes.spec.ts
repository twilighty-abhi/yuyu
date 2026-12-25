import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Settings → API access in the browser (docs/API.md): every scope is listed
 * with what it allows, an owner creates a client with only programme:read,
 * and the credential shown once reads the published programme and nothing
 * else; a client given registrations and contact details reads those, and
 * not answers or check-ins.
 */

// The credential is read from the page; it must never land in a trace.
test.use({ trace: "off" });
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `api-scopes-${suffix.slice(0, 20)}`;
const password = "api-scopes-browser-password";
const ownerEmail = `api-scopes-owner-${suffix}@example.test`;
const guestEmail = `api-scopes-guest-${suffix}@example.test`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
let organisationId = "";
let userId = "";
let eventId = "";

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `API scopes ${suffix.slice(0, 8)}`, slug: orgSlug } });
  organisationId = organisation.id;
  const user = await prisma.user.create({
    data: { email: ownerEmail, name: "API scopes owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } },
  });
  userId = user.id;
  const event = await prisma.event.create({
    data: { organisationId, title: "API scopes event", slug: `api-scopes-event-${suffix}`, startDateTime: new Date("2030-04-01T09:00:00.000Z"), endDateTime: new Date("2030-04-01T17:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED },
  });
  eventId = event.id;
  const track = await prisma.eventScheduleTrack.create({ data: { eventId, name: "Main hall" } });
  await prisma.eventSession.create({ data: { eventId, trackId: track.id, title: "API scopes keynote", slug: "keynote", startDateTime: new Date("2030-04-01T09:00:00.000Z"), endDateTime: new Date("2030-04-01T10:00:00.000Z"), visibility: ContentVisibility.PUBLISHED } });
  await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${guestEmail}`, guestEmail, guestName: "Waitlisted Guest", status: RsvpStatus.WAITLISTED } });
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userId) await prisma.user.delete({ where: { id: userId } });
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

test("an owner creates a programme-only client whose credential reads the programme and nothing else", async ({ page }) => {
  await signIn(page, ownerEmail, `${ipBase}.21`);
  await page.goto(`/dashboard/${orgSlug}/settings/api`);

  const scopes = page.getByRole("group", { name: "Scopes" });
  for (const [scope, description] of [
    ["series:read", "Recurring series and their dates."],
    ["programme:read", "Published sessions and speakers, as on the event website."],
    ["teams:read", "Team names, status and size. No member details."],
    ["feedback:read", "Feedback totals per question. No written answers."],
  ] as const) {
    await expect(scopes.getByText(scope, { exact: true })).toBeVisible();
    await expect(scopes.getByText(description, { exact: true })).toBeVisible();
  }

  await page.getByRole("textbox", { name: /^Application name/ }).fill("Programme display");
  await page.getByRole("textbox", { name: /^Credential label/ }).fill("Lobby screen");
  // Swap the default events:read for programme:read.
  await scopes.getByRole("checkbox", { name: /^events:read/ }).click();
  await scopes.getByRole("checkbox", { name: /^programme:read/ }).click();
  await page.getByRole("button", { name: "Create client" }).click();

  const dialog = page.getByRole("dialog", { name: "Copy this credential now" });
  await expect(dialog).toBeVisible();
  const token = (await dialog.locator("code").innerText()).trim();
  expect(token.length).toBeGreaterThan(20);
  await dialog.getByRole("button", { name: "I have stored it" }).click();
  await expect(dialog).toBeHidden();

  const headers = { Authorization: `Bearer ${token}` };
  const sessions = await page.request.get(`/api/v1/events/${eventId}/sessions`, { headers });
  expect(sessions.status()).toBe(200);
  await expect(sessions.json()).resolves.toMatchObject({ data: [{ title: "API scopes keynote" }] });
  expect((await page.request.get(`/api/v1/events/${eventId}`, { headers })).status()).toBe(403);
  expect((await page.request.get(`/api/v1/events/${eventId}/feedback`, { headers })).status()).toBe(403);

  const stored = await prisma.apiClientScope.findMany({ where: { apiClient: { organisationId } }, select: { scope: true } });
  expect(stored.map((row) => row.scope)).toEqual(["programme:read"]);
});

test("an owner grants registrations with contact details, and the credential reads nothing more", async ({ page }) => {
  await signIn(page, ownerEmail, `${ipBase}.22`);
  await page.goto(`/dashboard/${orgSlug}/settings/api`);

  const scopes = page.getByRole("group", { name: "Scopes" });
  await expect(scopes.getByText(/send people’s details to this application/)).toBeVisible();
  for (const [scope, description] of [
    ["registrations:read", "Personal data: registrations in every status, with names."],
    ["participants:contact:read", "Personal data: with registrations:read, email addresses and a child's parent."],
    ["participants:answers:read", "Personal data: registration questions and each person's answers."],
    ["checkins:read", "Personal data: check-ins and undos as they happen, since a cursor."],
  ] as const) {
    await expect(scopes.getByText(scope, { exact: true })).toBeVisible();
    await expect(scopes.getByText(description, { exact: true })).toBeVisible();
  }

  await page.getByRole("textbox", { name: /^Application name/ }).fill("Badge printer");
  // The earlier test's client has its own "Credential label" field for a new credential; fill the create form's.
  await page.getByRole("textbox", { name: /^Credential label/ }).and(page.locator('input[name="credentialName"]')).fill("Print station");
  await scopes.getByRole("checkbox", { name: /^events:read/ }).click();
  await scopes.getByRole("checkbox", { name: /^registrations:read/ }).click();
  await scopes.getByRole("checkbox", { name: /^participants:contact:read/ }).click();
  await page.getByRole("button", { name: "Create client" }).click();

  const dialog = page.getByRole("dialog", { name: "Copy this credential now" });
  await expect(dialog).toBeVisible();
  const token = (await dialog.locator("code").innerText()).trim();
  await dialog.getByRole("button", { name: "I have stored it" }).click();
  await expect(dialog).toBeHidden();

  const headers = { Authorization: `Bearer ${token}` };
  const registrations = await page.request.get(`/api/v1/events/${eventId}/registrations?include=contact`, { headers });
  expect(registrations.status()).toBe(200);
  await expect(registrations.json()).resolves.toMatchObject({ data: [{ displayName: "Waitlisted Guest", status: "WAITLISTED", contact: { email: guestEmail } }] });
  expect((await page.request.get(`/api/v1/events/${eventId}/registrations?include=answers`, { headers })).status()).toBe(403);
  expect((await page.request.get(`/api/v1/events/${eventId}/registration-fields`, { headers })).status()).toBe(403);
  expect((await page.request.get(`/api/v1/events/${eventId}/check-ins`, { headers })).status()).toBe(403);
});
