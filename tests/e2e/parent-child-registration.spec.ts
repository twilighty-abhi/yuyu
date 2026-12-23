import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Locator } from "@playwright/test";

// Registering children on a single event (docs/FEATURES.md, "Registering
// children"). With "Allow registering children" on, a guest parent ticks
// "I'm also registering my child(ren)", adds two children and agrees to the
// consent once: three registrations, the parent's email, one email, and the
// usual "Check your email" answer (no tickets on screen). An event with the
// setting off offers no such option. Runs at phone and desktop widths.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const orgSlug = `children-e2e-${suffix}`;
const onSlug = `family-lab-${suffix}`;
const offSlug = `adult-talk-${suffix}`;
const onTitle = `Family robot lab ${suffix}`;
const offTitle = `Evening talk ${suffix}`;
let organisationId = "";
const emails: string[] = [];

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Children ${suffix}`, slug: orgSlug } })).id;
  const start = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
  const base = {
    organisationId,
    startDateTime: start,
    endDateTime: new Date(start.getTime() + 2 * 60 * 60 * 1000),
    timezone: "UTC",
    location: "Maker Hall",
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    capacity: 20,
  };
  await prisma.event.create({ data: { ...base, title: onTitle, slug: onSlug, allowChildren: true, maxChildrenPerRegistration: 3, page: { create: { isPublished: true, aboutHtml: "<p>Bring the family.</p>" } } } });
  await prisma.event.create({ data: { ...base, title: offTitle, slug: offSlug, page: { create: { isPublished: true, aboutHtml: "<p>Grown-ups only.</p>" } } } });
});

test.afterAll(async () => {
  const messages = await prisma.outboxMessage.findMany({ select: { id: true, payload: true } });
  const ids = messages.filter((row) => emails.includes(String((row.payload as { to?: unknown } | null)?.to ?? ""))).map((row) => row.id);
  if (ids.length) await prisma.outboxMessage.deleteMany({ where: { id: { in: ids } } });
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

for (const viewport of [{ name: "phone", width: 390, height: 844, ip: "198.51.106.10" }, { name: "desktop", width: 1280, height: 800, ip: "198.51.106.11" }]) {
  test(`a guest parent registers two children on a ${viewport.name}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
    await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
    await context.setExtraHTTPHeaders({ "cf-connecting-ip": viewport.ip });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const email = `children-${viewport.name}-${suffix}@example.test`;
    emails.push(email);

    await page.goto(`/${orgSlug}/${onSlug}`);
    const open = page.getByRole("button", { name: /^Register/ }).first();
    await hydrated(open);
    await open.click();
    const dialog = page.getByRole("dialog", { name: `Register for ${onTitle}` });
    await expect(dialog).toBeVisible();
    // A short note near the top, so parents see it even with the description folded.
    await expect(dialog.getByText("You can register your own children in this form (up to 3).")).toBeVisible();
    await dialog.getByRole("textbox", { name: /^Name/ }).fill("Priya Parent");
    await dialog.getByRole("textbox", { name: /^Email/ }).fill(email);
    await dialog.getByRole("checkbox", { name: /^I'm also registering my child/ }).check();
    await dialog.getByLabel("Child 1's name").fill("Kiran Parent");
    await dialog.getByRole("button", { name: "Add another child" }).click();
    await dialog.getByLabel("Child 2's name").fill("Meera Parent");
    // The parent is the guardian from the details already given: nothing is asked twice.
    await expect(dialog.getByText("You're recorded as their parent or guardian.")).toBeVisible();
    // The consent is needed once, before registering.
    await dialog.getByRole("button", { name: "Register me and 2 children" }).click();
    await expect(dialog.getByText("Agree to registering your children before you register.")).toBeVisible();
    await dialog.getByRole("checkbox", { name: /I am the parent or guardian/ }).check();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`event-children-form-${viewport.name}.png`) });
    await dialog.getByRole("button", { name: "Register me and 2 children" }).click();

    await expect(dialog.getByText("Check your email.", { exact: true })).toBeVisible({ timeout: 60_000 });
    // The same words whether or not the address was already registered: the email says what was issued.
    await expect(dialog.getByText("If you added children, the email says which tickets were issued.")).toBeVisible();
    // A guest's tickets go only to the email address.
    await expect(dialog.getByRole("link", { name: /View ticket/ })).toHaveCount(0);

    const rows = await prisma.rSVP.findMany({ where: { event: { slug: onSlug, organisationId }, guestEmail: email }, orderBy: { attendeeKey: "asc" } });
    expect(rows.map((row) => [row.guestName, row.status])).toEqual([
      ["Kiran Parent", RsvpStatus.CONFIRMED],
      ["Meera Parent", RsvpStatus.CONFIRMED],
      ["Priya Parent", RsvpStatus.CONFIRMED],
    ]);
    const parent = rows.find((row) => row.guestName === "Priya Parent")!;
    expect(rows.filter((row) => row.guardianRsvpId === parent.id)).toHaveLength(2);
    expect(errors).toEqual([]);
    await context.close();
  });
}

test("an event with the setting off offers no children option", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": "198.51.106.12" });
  const page = await context.newPage();
  await page.goto(`/${orgSlug}/${offSlug}`);
  const open = page.getByRole("button", { name: /^Register/ }).first();
  await hydrated(open);
  await open.click();
  const dialog = page.getByRole("dialog", { name: `Register for ${offTitle}` });
  await expect(dialog.getByRole("textbox", { name: /^Email/ })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: /registering my child/ })).toHaveCount(0);
  await context.close();
});
