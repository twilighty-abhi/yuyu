import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Browser, type Locator } from "@playwright/test";

// Phone numbers from any country: the country-code picker on the event-group
// registration form, for a "Mobile number" question and a guardian's phone.
// Only Indian (+91) numbers are checked for format.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `phone-e2e-${suffix}`;
const groupSlug = `fair-${suffix}`;
const groupTitle = `Phone Fair ${suffix}`;
const mainTitle = `Fair entry ${suffix}`;

let organisationId = "";
let groupId = "";

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function openForm(browser: Browser, width: number, ip: string) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: "Asia/Kolkata" });
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": ip });
  const page = await context.newPage();
  await page.goto(`/${orgSlug}/g/${groupSlug}`);
  await expect(page.getByRole("heading", { name: groupTitle })).toBeVisible();
  const form = page.locator("form").filter({ has: page.getByLabel("Mobile number", { exact: true }) });
  await hydrated(form.getByLabel("Mobile number", { exact: true }));
  return { context, page, form, contact: form.locator('[data-person="contact"]') };
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Phone ${suffix}`, slug: orgSlug } });
  organisationId = organisation.id;
  const start = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const group = await prisma.eventGroup.create({
    data: {
      organisationId,
      title: groupTitle,
      slug: groupSlug,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 10 * 60 * 60 * 1000),
      timezone: "Asia/Kolkata",
      isPublished: true,
      collectMinorDetails: true,
      fields: { create: { key: "mobile", label: "Mobile number", type: RegistrationFieldType.PHONE, required: true, askPer: GroupQuestionScope.BOOKING, sortOrder: 1 } },
    },
  });
  groupId = group.id;
  await prisma.event.create({
    data: {
      organisationId,
      title: mainTitle,
      slug: `entry-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 8 * 60 * 60 * 1000),
      timezone: "Asia/Kolkata",
      location: "Kochi",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: 50,
      eventGroupId: groupId,
      groupRole: EventGroupRole.MAIN_ENTRY,
      page: { create: { isPublished: true } },
    },
  });
});

test.afterAll(async () => {
  if (groupId) {
    const bookings = await prisma.passBooking.findMany({ where: { eventGroupId: groupId }, select: { id: true } });
    const ids = new Set(bookings.map((row) => row.id));
    const messages = await prisma.outboxMessage.findMany({ where: { kind: "group-booking" }, select: { id: true, payload: true } });
    const queued = messages.filter((row) => ids.has(String((row.payload as { bookingId?: unknown } | null)?.bookingId ?? ""))).map((row) => row.id);
    if (queued.length) await prisma.outboxMessage.deleteMany({ where: { id: { in: queued } } });
  }
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

async function storedPhones(email: string) {
  const booking = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: groupId, contactEmail: email } }, include: { answers: true, passes: true } });
  return { mobile: booking.answers.find((row) => row.passId === null)?.valueText, guardian: booking.passes[0]?.guardianPhone ?? null };
}

test("on a phone, a person changes the country code and registers UK and US numbers", async ({ browser }) => {
  const { context, page, contact } = await openForm(browser, 390, "198.51.105.10");
  const email = `phone-uk-${suffix}@example.test`;
  await contact.getByLabel("Name", { exact: true }).fill("Asha Visitor");
  await contact.getByLabel("Email", { exact: true }).fill(email);

  // India is the default here, and only Indian numbers are checked for format.
  const country = contact.getByRole("button", { name: /^Country code for Mobile number:/ });
  await expect(country).toHaveAccessibleName("Country code for Mobile number: India +91");
  await expect(contact.getByText("Indian mobile numbers must be 10 digits and start with 6–9.").first()).toBeVisible();
  const mobile = contact.getByLabel("Mobile number", { exact: true });
  await mobile.fill("5876543210");
  await contact.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  await contact.getByRole("radio", { name: "No" }).check();
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(contact.getByText("Enter a valid 10-digit Indian mobile number.")).toBeVisible();

  // Search the picker and choose the United Kingdom; focus returns to the number.
  await country.click();
  const search = page.getByRole("combobox", { name: "Search countries or calling codes" });
  await expect(search).toBeFocused();
  await expect(page.getByRole("dialog", { name: "Choose country code for Mobile number" })).toBeVisible();
  await search.fill("united k");
  await page.getByRole("option", { name: /United Kingdom/ }).click();
  await expect(country).toHaveAccessibleName("Country code for Mobile number: United Kingdom +44");
  await expect(mobile).toBeFocused();
  await expect(contact.getByText("Enter the number without the country code.").first()).toBeVisible();
  await mobile.fill("");
  await mobile.pressSequentially("07700 900123");
  await expect(contact.getByText("Enter a valid 10-digit Indian mobile number.")).toHaveCount(0);

  // A minor's guardian: a complete US number typed key by key with + switches the country.
  await contact.getByRole("radio", { name: "Yes" }).check();
  await expect(mobile).toHaveValue("7700900123");
  await contact.getByLabel("Parent or guardian's name").fill("Ravi Guardian");
  const guardian = contact.getByLabel("Parent or guardian's phone", { exact: true });
  await guardian.pressSequentially("+1 (415) 555-0123");
  await expect(contact.getByRole("button", { name: "Country code for Parent or guardian's phone: United States +1" })).toBeVisible();
  await page.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();
  await expect(guardian).toHaveValue("4155550123");

  const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scroll).toBeLessThanOrEqual(390);

  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByText(/You're registered/)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => storedPhones(email)).toEqual({ mobile: "+447700900123", guardian: "+14155550123" });
  await context.close();
});

test("on a desktop, the picker works from the keyboard and Indian numbers still save", async ({ browser }) => {
  const { context, page, contact } = await openForm(browser, 1280, "198.51.105.11");
  const email = `phone-ae-${suffix}@example.test`;
  await contact.getByLabel("Name", { exact: true }).fill("Meera Visitor");
  await contact.getByLabel("Email", { exact: true }).fill(email);
  // Typed with the country code repeated: the extra 91 is dropped.
  await contact.getByLabel("Mobile number", { exact: true }).pressSequentially("91 98765 43210");
  await contact.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();

  // Keyboard only: open the picker, search by calling code, choose with Enter.
  await contact.getByRole("radio", { name: "Yes" }).check();
  await contact.getByLabel("Parent or guardian's name").fill("Fatima Guardian");
  await expect(contact.getByLabel("Mobile number", { exact: true })).toHaveValue("9876543210");
  const guardianCountry = contact.getByRole("button", { name: /^Country code for Parent or guardian's phone:/ });
  await guardianCountry.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type("971");
  await expect(page.getByRole("option", { name: /United Arab Emirates/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(guardianCountry).toHaveAccessibleName("Country code for Parent or guardian's phone: United Arab Emirates +971");
  await expect(contact.getByLabel("Parent or guardian's phone", { exact: true })).toBeFocused();
  await page.keyboard.type("50 123 4567");
  await page.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();

  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByText(/You're registered/)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => storedPhones(email)).toEqual({ mobile: "+919876543210", guardian: "+971501234567" });
  await context.close();
});

test("a full number typed key by key with + or 00 never repeats the country code", async ({ browser }) => {
  const { context, page, contact } = await openForm(browser, 390, "198.51.105.12");
  const email = `phone-typed-${suffix}@example.test`;
  await contact.getByLabel("Name", { exact: true }).fill("Kiran Visitor");
  await contact.getByLabel("Email", { exact: true }).fill(email);
  const country = contact.getByRole("button", { name: /^Country code for Mobile number:/ });

  // UK already chosen, then "+44 …" typed: stored once, not +4444….
  await country.click();
  await page.getByRole("combobox", { name: "Search countries or calling codes" }).fill("united kingdom");
  await page.keyboard.press("Enter");
  const mobile = contact.getByLabel("Mobile number", { exact: true });
  await mobile.pressSequentially("+44 7700 900123");
  await expect(country).toHaveAccessibleName("Country code for Mobile number: United Kingdom +44");

  // India default, guardian typed with 0044.
  await contact.getByRole("radio", { name: "Yes" }).check();
  await expect(mobile).toHaveValue("7700900123");
  await contact.getByLabel("Parent or guardian's name").fill("Sam Guardian");
  const guardian = contact.getByLabel("Parent or guardian's phone", { exact: true });
  await expect(contact.getByRole("button", { name: /^Country code for Parent or guardian's phone:/ })).toHaveAccessibleName("Country code for Parent or guardian's phone: India +91");
  await guardian.pressSequentially("0044 7700 900124");
  await expect(contact.getByRole("button", { name: /^Country code for Parent or guardian's phone:/ })).toHaveAccessibleName("Country code for Parent or guardian's phone: United Kingdom +44");
  await contact.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  await page.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByText(/You're registered/)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => storedPhones(email)).toEqual({ mobile: "+447700900123", guardian: "+447700900124" });
  await context.close();
});

test("an Indian number typed with +91 while another country is chosen saves once", async ({ browser }) => {
  const { context, page, contact } = await openForm(browser, 1280, "198.51.105.13");
  const email = `phone-in-${suffix}@example.test`;
  await contact.getByLabel("Name", { exact: true }).fill("Nila Visitor");
  await contact.getByLabel("Email", { exact: true }).fill(email);
  const country = contact.getByRole("button", { name: /^Country code for Mobile number:/ });
  await country.click();
  await page.getByRole("combobox", { name: "Search countries or calling codes" }).fill("+1");
  await page.getByRole("option", { name: /United States/ }).click();
  await expect(country).toHaveAccessibleName("Country code for Mobile number: United States +1");
  await contact.getByLabel("Mobile number", { exact: true }).pressSequentially("+91 98765 43210");
  await expect(country).toHaveAccessibleName("Country code for Mobile number: India +91");
  await contact.getByRole("radio", { name: "No" }).check();
  await contact.getByRole("checkbox", { name: new RegExp(mainTitle) }).check();
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByText(/You're registered/)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => storedPhones(email)).toEqual({ mobile: "+919876543210", guardian: null });
  await context.close();
});
