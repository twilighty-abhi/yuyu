import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RegistrationFieldType } from "@prisma/client";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Settings → Integrations in the browser (docs/INTEGRATIONS.md). Google Sheets
 * sync is off on this server (its instance switch defaults to off; see
 * google-sheets-sync.spec.ts), so it shows "Not available on this server", and
 * Notion offers its connect page (checked up to the point where Notion would
 * be contacted); the spec seeds a Google Sheets connection row directly (its credentials are
 * a placeholder the page never decrypts) and drives the rest of the screen:
 * adding a sync behind the outside-retention acknowledgement, Resync,
 * stopping it and disconnecting. A member never reaches the page.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `integrations-${suffix.slice(0, 20)}`;
const password = "integrations-browser-password";
const adminEmail = `integrations-admin-${suffix}@example.test`;
const memberEmail = `integrations-member-${suffix}@example.test`;
// A fresh client address per run keeps per-IP limits independent of other runs.
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
const eventTitle = `Sync meetup ${suffix.slice(0, 6)}`;
let organisationId = "";
let connectionId = "";
const userIds: string[] = [];

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Integrations ${suffix.slice(0, 8)}`, slug: orgSlug } });
  organisationId = organisation.id;
  const passwordHash = await bcrypt.hash(password, 12);
  for (const [email, role] of [[adminEmail, MembershipRole.ADMIN], [memberEmail, MembershipRole.MEMBER]] as const) {
    const user = await prisma.user.create({
      data: { email, name: `Integrations ${role.toLowerCase()}`, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } },
    });
    userIds.push(user.id);
  }
  await prisma.event.create({
    data: {
      organisationId,
      title: eventTitle,
      slug: `sync-meetup-${suffix.slice(0, 12)}`,
      startDateTime: new Date("2031-09-01T10:00:00Z"),
      endDateTime: new Date("2031-09-01T12:00:00Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      registrationForm: { create: { fields: { create: [{ key: "dietary", label: "Dietary needs", type: RegistrationFieldType.TEXT, sortOrder: 1 }] } } },
    },
  });
  const connection = await prisma.integrationConnection.create({
    data: {
      organisationId,
      provider: "GOOGLE_SHEETS",
      accountLabel: "sheets@example.test",
      credentialsEncrypted: "v1.placeholder.not.decryptable",
      scopes: ["drive.file"],
      connectedByUserId: userIds[0],
    },
  });
  connectionId = connection.id;
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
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

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

test("an admin adds a sync behind the acknowledgement, resyncs, stops it and disconnects", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.21`);
  await page.goto(`/dashboard/${orgSlug}/settings`);
  const section = page.getByRole("region", { name: "Integrations" });
  await expect(section).toContainText("1 connected, no syncs");
  await section.getByRole("link", { name: "Manage integrations" }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}/settings/integrations$`));

  await expect(page.getByText("Copied data leaves Yuyu")).toBeVisible();
  // Notion is always offered (internal integration tokens need nothing from the instance).
  await expect(page.getByText("Not available on this server", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Connect Notion" })).toHaveAttribute("href", `/dashboard/${orgSlug}/settings/integrations/notion`);
  const connection = page.getByTestId("integration-connection").filter({ hasText: "sheets@example.test" });
  await expect(connection).toContainText("Connected by Integrations admin");
  // The stored credentials never reach the page.
  await expect(page.locator("body")).not.toContainText("placeholder.not.decryptable");

  const addSync = connection.getByRole("button", { name: "Add sync" });
  await hydrated(addSync);
  await addSync.click();
  const dialog = page.getByRole("dialog", { name: "Add a Google Sheets sync" });
  await dialog.getByRole("combobox", { name: /Event/ }).click();
  await page.getByRole("option", { name: new RegExp(eventTitle) }).click();
  await dialog.getByRole("checkbox", { name: "Name" }).click();
  await dialog.getByRole("checkbox", { name: "Dietary needs" }).click();
  await expect(dialog.getByText("Ticket and check-in links are never copied.")).toBeVisible();
  const start = dialog.getByRole("button", { name: "Start syncing" });
  // Nothing starts until the organiser acknowledges where the data goes.
  await expect(start).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /outside Yuyu's retention and deletion/ }).click();
  await start.click();
  await expect(dialog).toBeHidden();

  const row = page.getByTestId("integration-sync-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(eventTitle);
  await expect(row).toContainText("2 columns: Name, Dietary needs");
  // Google Sheets sync is off on this server: the sync waits, nothing is lost.
  await expect(row).toContainText("Waiting");
  const sync = await prisma.integrationSync.findFirstOrThrow({ where: { organisationId } });
  expect(sync.columns).toEqual(["name", `answer:${(await prisma.eventRegistrationField.findFirstOrThrow({ where: { form: { event: { organisationId } } } })).id}`]);
  const created = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_SYNC_CREATED", targetId: sync.id } });
  expect(created.metadata).toMatchObject({ columns: "Name, Dietary needs" });

  await prisma.integrationSync.update({ where: { id: sync.id }, data: { resyncRequestedAt: null } });
  await row.getByRole("button", { name: "Resync" }).click();
  await expect(page.getByText(/Resync requested/)).toBeVisible();
  await expect.poll(async () => (await prisma.integrationSync.findUniqueOrThrow({ where: { id: sync.id } })).resyncRequestedAt).not.toBeNull();

  await row.getByRole("button", { name: "Stop syncing" }).click();
  const stop = page.getByRole("alertdialog", { name: "Stop this sync?" });
  await stop.getByRole("button", { name: "Stop syncing" }).click();
  await expect(page.getByTestId("integration-sync-row")).toHaveCount(0);

  await connection.getByRole("button", { name: "Disconnect" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Disconnect this account?" });
  await confirm.getByRole("button", { name: "Disconnect" }).click();
  // The placeholder credentials cannot be revoked: the toast says to remove access there too.
  await expect(page.getByText(/didn't confirm the revocation/)).toBeVisible();
  await expect(page.getByText("No connected accounts yet")).toBeVisible();
  await expect.poll(() => prisma.integrationConnection.count({ where: { id: connectionId } })).toBe(0);
});

test("an admin opens Connect Notion: the page link is checked before Notion is contacted", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.23`);
  await page.goto(`/dashboard/${orgSlug}/settings/integrations`);
  await page.getByRole("link", { name: "Connect Notion" }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}/settings/integrations/notion$`));
  await expect(page.getByRole("heading", { name: "Connect Notion", exact: true })).toBeVisible();
  // No Notion app is saved on this server, so only the token form is offered.
  await expect(page.getByRole("button", { name: "Connect with Notion" })).toHaveCount(0);
  const submit = page.getByRole("button", { name: "Connect with token" });
  await hydrated(submit);
  await expect(submit).toBeDisabled();
  await page.getByRole("textbox", { name: /Notion page link/ }).fill("https://example.test/not-a-notion-page");
  await page.getByLabel(/Internal integration secret/).fill("ntn_fictional0000000000000000000000");
  await submit.click();
  await expect(page.getByRole("alert").filter({ hasText: "Paste the link of a Notion page" })).toBeVisible();
  // The token field is cleared after every attempt.
  await expect(page.getByLabel(/Internal integration secret/)).toHaveValue("");
  expect(await prisma.integrationConnection.count({ where: { organisationId, provider: "NOTION" } })).toBe(0);

  // An error code from the OAuth callback shows only its fixed message.
  await page.goto(`/dashboard/${orgSlug}/settings/integrations/notion?error=denied`);
  await expect(page.getByRole("alert").filter({ hasText: "Notion access was not granted" })).toBeVisible();
  await page.goto(`/dashboard/${orgSlug}/settings/integrations/notion?error=%3Cb%3Eforged%3C%2Fb%3E`);
  await expect(page.locator("body")).not.toContainText("forged");
});

test("the Notion callback without its state cookie connects nothing", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.24`);
  const response = await page.request.get("/api/integrations/notion/callback?code=fictional-code&state=fictional-state", { maxRedirects: 0 });
  expect(response.status()).toBe(303);
  expect(response.headers()["cache-control"]).toBe("no-store");
  expect(response.headers()["referrer-policy"]).toBe("no-referrer");
  // The one-use state cookie is cleared whatever happens.
  expect(response.headers()["set-cookie"] ?? "").toMatch(/yuyu\.notion-oauth\.v1=;/);
  expect(new URL(response.headers().location!).pathname).toBe("/dashboard");
  expect(await prisma.integrationConnection.count({ where: { organisationId, provider: "NOTION" } })).toBe(0);
});

test("a member does not reach the integrations settings", async ({ page }) => {
  await signIn(page, memberEmail, `${ipBase}.22`);
  await page.goto(`/dashboard/${orgSlug}/settings/integrations`);
  await expect(page).not.toHaveURL(/\/settings\/integrations$/);
  await page.goto(`/dashboard/${orgSlug}/settings/integrations/notion`);
  await expect(page).not.toHaveURL(/\/settings\/integrations\/notion/);
});
