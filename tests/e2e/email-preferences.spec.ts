import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Browser, type Page } from "@playwright/test";

/*
 * Email preferences, part 2 (docs/EMAIL_PREFERENCES.md), in the browser:
 * the page behind the link in every non-essential email, Account → Email
 * preferences, and what organisers see (the guest-row marker and the skipped
 * count on the broadcast confirmation step).
 *
 * Tokens are built from their documented format (see email-unsubscribe.spec.ts).
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `prefs-e2e-${suffix}`;
const orgName = `Fictional Makers ${suffix.slice(0, 6)}`;
const eventTitle = `Spring Build Night ${suffix.slice(0, 6)}`;
const password = "email-preferences-browser-password";
const ownerEmail = `prefs-owner-${suffix}@example.test`;
const attendeeEmail = `prefs-attendee-${suffix}@example.test`;
const optedOutGuest = `prefs-guest-out-${suffix}@example.test`;
const keptGuest = `prefs-guest-kept-${suffix}@example.test`;
const visitorEmail = `prefs-visitor-${suffix}@example.test`;
const rootKey = process.env.MFA_ENCRYPTION_KEY ?? "";
let organisationId = "";
let eventId = "";
const userIds: string[] = [];

function subkey(label: string) {
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rootKey, "base64"), Buffer.alloc(0), label, 32));
}

function emailKey(address: string) {
  return crypto.createHmac("sha256", subkey("yuyu-email-key-v1")).update(address.trim().normalize("NFC").toLowerCase(), "utf8").digest("base64url");
}

function token(payload: Record<string, unknown>) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey("yuyu-email-unsubscribe-token-v1"), iv);
  cipher.setAAD(Buffer.from("yuyu-unsubscribe-token:u1", "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return `u1.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url")}`;
}

async function createUser(email: string, name: string, membership?: MembershipRole) {
  const user = await prisma.user.create({
    data: {
      email,
      name,
      passwordHash: await bcrypt.hash(password, 12),
      emailVerified: new Date(),
      ...(membership ? { memberships: { create: { organisationId, role: membership } } } : {}),
    },
  });
  userIds.push(user.id);
  return user.id;
}

test.beforeAll(async () => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  organisationId = (await prisma.organisation.create({ data: { name: orgName, slug: orgSlug } })).id;
  eventId = (await prisma.event.create({
    data: { organisationId, title: eventTitle, slug: `spring-${suffix}`, startDateTime: new Date("2035-03-01T10:00:00.000Z"), endDateTime: new Date("2035-03-01T12:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
  await createUser(ownerEmail, "Prefs Owner", MembershipRole.OWNER);
  const attendeeId = await createUser(attendeeEmail, "Prefs Attendee");
  await prisma.rSVP.create({ data: { eventId, userId: attendeeId, attendeeKey: `user:${attendeeId}`, status: RsvpStatus.CONFIRMED } });
  for (const [email, name] of [[optedOutGuest, "Opted Out Guest"], [keptGuest, "Kept Guest"]] as const) {
    await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${email}`, guestName: name, guestEmail: email, status: RsvpStatus.CONFIRMED } });
  }
  await prisma.emailPreference.create({ data: { emailKey: emailKey(optedOutGuest), organisationId, eventId, category: "event_messages" } });
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

let ipCounter = 20;
async function signedIn(browser: Browser, baseURL: string | undefined, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { "cf-connecting-ip": `192.0.2.${ipCounter++}` } });
  const page = await context.newPage();
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  return page;
}

const rowsFor = (email: string) => prisma.emailPreference.findMany({ where: { emailKey: emailKey(email) }, select: { eventId: true, category: true }, orderBy: [{ category: "asc" }, { eventId: "asc" }] });

test("the link in an email opens the preferences page, which changes nothing until a button is pressed", async ({ page }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": "198.18.42.10" });
  const link = token({ k: emailKey(visitorEmail), o: organisationId, e: eventId, c: "e", t: Math.floor(Date.now() / 1000) });
  const response = await page.goto(`/email/preferences/${link}`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["cache-control"]).toContain("no-store");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.getByRole("heading", { level: 1, name: "Email preferences" })).toBeVisible();
  await expect(page.getByText(`Emails about ${eventTitle}`)).toBeVisible();
  await expect(page.getByText(`All emails from ${orgName}`)).toBeVisible();
  await expect(page.getByText(visitorEmail)).toHaveCount(0);
  expect(await rowsFor(visitorEmail)).toEqual([]);

  await page.getByRole("button", { name: `Unsubscribe from ${eventTitle} emails` }).click();
  await expect(page.getByRole("status")).toContainText(`You won't get any more emails about ${eventTitle}.`);
  await expect.poll(() => rowsFor(visitorEmail)).toEqual([{ eventId, category: "event_messages" }]);

  await page.getByRole("button", { name: `Unsubscribe from all ${orgName} emails` }).click();
  await expect(page.getByRole("status")).toContainText(`You won't get any more emails from ${orgName}.`);
  await expect(page.getByText(`Stopped while you're unsubscribed from all emails from ${orgName}.`)).toBeVisible();
  await expect.poll(async () => (await rowsFor(visitorEmail)).length).toBe(3);

  // A reload shows the saved state.
  await page.reload();
  await page.getByRole("button", { name: `Subscribe again to all ${orgName} emails` }).click();
  await expect(page.getByRole("status")).toContainText(`You'll get emails from ${orgName} again.`);
  await expect.poll(() => rowsFor(visitorEmail)).toEqual([{ eventId, category: "event_messages" }]);
  await page.getByRole("button", { name: `Subscribe again to ${eventTitle} emails` }).click();
  await expect.poll(() => rowsFor(visitorEmail)).toEqual([]);
});

test("a malformed or altered link is a plain not-found page", async ({ request }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  const valid = token({ k: emailKey(visitorEmail), o: organisationId, e: eventId, c: "e", t: 1 });
  const altered = `${valid.slice(0, -3)}${valid.endsWith("AAA") ? "BBB" : "AAA"}`;
  for (const value of ["nonsense", altered]) {
    const response = await request.get(`/email/preferences/${value}`, { headers: { "cf-connecting-ip": "198.18.42.11" } });
    expect(response.status()).toBe(404);
  }
});

test("a signed-in guest manages their emails from Account → Email preferences", async ({ browser, baseURL }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  const page = await signedIn(browser, baseURL, attendeeEmail);
  await page.goto("/account/email-preferences");
  await expect(page.getByRole("link", { name: "Email preferences" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText(`All emails from ${orgName}`)).toBeVisible();
  await expect(page.getByText(eventTitle)).toBeVisible();
  await page.getByRole("button", { name: `Unsubscribe from ${eventTitle} emails` }).click();
  await expect(page.getByText(`You won't get emails about ${eventTitle}.`)).toBeVisible();
  await expect.poll(() => rowsFor(attendeeEmail)).toEqual([{ eventId, category: "event_messages" }]);
  await expect(page.getByRole("button", { name: `Subscribe again to ${eventTitle} emails` })).toBeVisible();
  await page.getByRole("button", { name: `Subscribe again to ${eventTitle} emails` }).click();
  await expect.poll(() => rowsFor(attendeeEmail)).toEqual([]);
  await page.context().close();
});

test("organisers see who unsubscribed on the guest list and on the send confirmation, never how to resubscribe them", async ({ browser, baseURL }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  const page = await signedIn(browser, baseURL, ownerEmail);
  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=guests&sub=people`);
  const optedOutRow = page.getByRole("listitem").filter({ hasText: "Opted Out Guest" });
  await expect(optedOutRow).toContainText("Unsubscribed from event emails", { timeout: 30_000 });
  await expect(page.getByRole("listitem").filter({ hasText: "Kept Guest" })).not.toContainText("Unsubscribed from event emails");
  await expect(page.getByRole("button", { name: /Subscribe again/ })).toHaveCount(0);

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=emails`);
  const subjectField = page.getByRole("textbox", { name: /^Subject/ });
  await expect(subjectField).toBeVisible({ timeout: 60_000 });
  const editor = page.getByRole("textbox", { name: "Message" });
  await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 60_000 });
  await subjectField.fill(`Parking ${suffix.slice(0, 6)}`);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("Use the north entrance.");
  const send = page.getByRole("button", { name: "Send to 3 people" });
  await expect(send).toBeEnabled({ timeout: 30_000 });
  await send.click();
  const review = page.getByRole("dialog", { name: "Send to 3 people?" });
  await expect(review.getByTestId("broadcast-unsubscribed")).toContainText("1 of them has unsubscribed from this event's emails and will be skipped.");
  await review.getByRole("checkbox", { name: "This is an essential notice" }).check();
  await expect(review.getByTestId("broadcast-unsubscribed")).toContainText("As an essential notice, it reaches them too.");
  // Nothing is sent from this test.
  await review.getByRole("button", { name: "Cancel" }).click();
  await page.context().close();
});
