import { createCipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/**
 * Connecting Google Sheets in the browser (docs/INTEGRATIONS.md, "Google
 * Sheets"). The spec turns the instance switch on with a placeholder Google
 * client (saved straight into the settings row, encrypted the way the app
 * does), so it runs in the "instance-settings" project, after the other specs,
 * and restores the row afterwards. Google itself is never contacted: the
 * browser's navigation to Google's consent screen is intercepted and checked,
 * and the spec plays Google's redirect back to the callback (a wrong state,
 * then a cancelled consent). A member and a cross-site request never reach
 * Google's consent screen.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `gsheets-${suffix}`;
const password = "google-sheets-browser-password";
const adminEmail = `gsheets-admin-${suffix}@example.test`;
const memberEmail = `gsheets-member-${suffix}@example.test`;
const clientId = `e2e-${suffix}.apps.googleusercontent.test`;
const SETTING_COLUMNS = ["googleClientId", "googleClientSecretEncrypted", "googleSheetsSyncEnabled"] as const;
let organisationId = "";
const userIds: string[] = [];
let previous: { googleClientId: string | null; googleClientSecretEncrypted: string | null; googleSheetsSyncEnabled: boolean } | null = null;
let ipCounter = 10;

/** lib/instanceConfigSecrets.ts: AES-256-GCM under the domain-separated subkey. */
function encryptSetting(value: string) {
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(process.env.MFA_ENCRYPTION_KEY!, "base64"), Buffer.alloc(0), "yuyu-instance-service-settings-v1", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.107.${ipCounter++}` });
  return context.newPage();
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signIn(page: Page, email: string) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  const emailInput = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(emailInput);
  await emailInput.fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);
}

/**
 * Follow the Connect link's start route without leaving for Google: the
 * request shares the browser context's cookies, so the sealed state cookie it
 * sets is used by the callback visits below. Returns Google's consent URL.
 */
async function consentUrl(page: Page, link: Locator) {
  const href = await link.getAttribute("href");
  expect(href).toBe(`/api/integrations/google-sheets/start?organisation=${orgSlug}`);
  const response = await page.request.get(href!, { maxRedirects: 0 });
  expect(response.status()).toBe(303);
  expect(response.headers()["cache-control"]).toContain("no-store");
  const location = new URL(response.headers().location!);
  expect(location.origin).toBe("https://accounts.google.com");
  const cookie = (await page.context().cookies()).find((item) => item.name === "yuyu-gsheets-oauth");
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.path).toBe("/api/integrations/google-sheets");
  // The cookie is sealed: neither the state nor the PKCE verifier can be read from it.
  expect(cookie?.value).not.toContain(location.searchParams.get("state")!);
  return location;
}

test.beforeAll(async () => {
  const passwordHash = await bcrypt.hash(password, 12);
  const organisation = await prisma.organisation.create({ data: { name: `Sheets ${suffix.slice(0, 8)}`, slug: orgSlug } });
  organisationId = organisation.id;
  for (const [email, role] of [[adminEmail, MembershipRole.ADMIN], [memberEmail, MembershipRole.MEMBER]] as const) {
    const user = await prisma.user.create({ data: { email, name: `Sheets ${role.toLowerCase()}`, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } } });
    userIds.push(user.id);
  }
  const row = await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { googleClientId: true, googleClientSecretEncrypted: true, googleSheetsSyncEnabled: true } });
  previous = row;
  const data = { googleClientId: clientId, googleClientSecretEncrypted: encryptSetting("e2e-client-secret"), googleSheetsSyncEnabled: true };
  await prisma.instanceSetting.upsert({ where: { id: "global" }, create: { id: "global", ...data }, update: data });
});

test.afterAll(async () => {
  const restore = previous ?? Object.fromEntries(SETTING_COLUMNS.map((column) => [column, column === "googleSheetsSyncEnabled" ? false : null]));
  await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: restore });
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

test("an admin is sent to Google's consent screen for drive.file only, and a wrong state or a cancelled consent saves nothing", async ({ browser }) => {
  const page = await newPage(browser);
  await signIn(page, adminEmail);
  await page.goto(`/dashboard/${orgSlug}/settings/integrations`);
  const connect = page.getByRole("link", { name: "Connect Google Sheets" });
  await expect(connect).toBeVisible();
  // Notion is always offered too, so no service says it is not available.
  await expect(page.getByText("Not available on this server", { exact: true })).toHaveCount(0);

  const consent = await consentUrl(page, connect);
  expect(consent.pathname).toBe("/o/oauth2/v2/auth");
  expect(consent.searchParams.get("client_id")).toBe(clientId);
  expect(consent.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.file");
  expect(consent.searchParams.get("code_challenge_method")).toBe("S256");
  expect(consent.searchParams.get("access_type")).toBe("offline");
  expect(consent.searchParams.has("include_granted_scopes")).toBe(false);
  expect(new URL(consent.searchParams.get("redirect_uri")!).pathname).toBe("/api/integrations/google-sheets/callback");
  const state = consent.searchParams.get("state")!;
  expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);

  // Google's redirect back with someone else's state is refused (and uses up the attempt).
  await page.goto(`/api/integrations/google-sheets/callback?state=${"A".repeat(43)}&code=4%2Fforged`);
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}/settings/integrations\\?google=failed$`));
  await expect(page.getByText("Google Sheets could not be connected")).toBeVisible();
  // The real state no longer works either: the cookie was cleared.
  await page.goto(`/api/integrations/google-sheets/callback?state=${state}&error=access_denied`);
  await expect(page).toHaveURL(/\/dashboard$/);

  // A cancelled consent: back to the page, nothing saved.
  await page.goto(`/dashboard/${orgSlug}/settings/integrations`);
  const second = await consentUrl(page, page.getByRole("link", { name: "Connect Google Sheets" }));
  await page.goto(`/api/integrations/google-sheets/callback?state=${second.searchParams.get("state")}&error=access_denied`);
  await expect(page).toHaveURL(new RegExp(`\\?google=cancelled$`));
  await expect(page.getByText("Google Sheets was not connected")).toBeVisible();
  expect(await prisma.integrationConnection.count({ where: { organisationId } })).toBe(0);
  // Nothing about the attempt is in the page.
  await expect(page.locator("body")).not.toContainText(state);
  await page.context().close();
});

test("a member and a cross-site request never reach Google's consent screen", async ({ browser }) => {
  const page = await newPage(browser);
  await signIn(page, memberEmail);
  const start = `/api/integrations/google-sheets/start?organisation=${orgSlug}`;
  const asMember = await page.request.get(start, { maxRedirects: 0 });
  expect(asMember.status()).toBe(303);
  expect(asMember.headers().location).not.toContain("accounts.google.com");
  expect(asMember.headers().location).toContain("google=denied");
  expect(asMember.headers()["set-cookie"] ?? "").not.toContain("yuyu-gsheets-oauth");
  await page.goto(`/dashboard/${orgSlug}/settings/integrations`);
  await expect(page).not.toHaveURL(/\/settings\/integrations/);

  const crossSite = await page.request.get(start, { maxRedirects: 0, headers: { "sec-fetch-site": "cross-site" } });
  expect(crossSite.status()).toBe(403);
  await page.context().close();
});

test("switching Google Sheets sync off hides Connect", async ({ browser }) => {
  await prisma.instanceSetting.update({ where: { id: "global" }, data: { googleSheetsSyncEnabled: false } });
  try {
    const page = await newPage(browser);
    await signIn(page, adminEmail);
    await page.goto(`/dashboard/${orgSlug}/settings/integrations`);
    // Only Google Sheets: Notion is always offered.
    await expect(page.getByText("Not available on this server", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Connect Google Sheets" })).toHaveCount(0);
    const start = await page.request.get(`/api/integrations/google-sheets/start?organisation=${orgSlug}`, { maxRedirects: 0 });
    expect(start.headers().location).toContain("google=unavailable");
    await page.context().close();
  } finally {
    await prisma.instanceSetting.update({ where: { id: "global" }, data: { googleSheetsSyncEnabled: true } });
  }
});
