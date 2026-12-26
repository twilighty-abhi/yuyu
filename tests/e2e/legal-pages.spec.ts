import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import * as OTPAuth from "otpauth";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

// Editable legal pages (docs/CONFIGURATION.md#legal-pages): a super-admin
// replaces the terms of use, the public /terms page shows the new text, and
// a reset brings the built-in terms back. Needs SUPER_ADMIN_EMAIL (set for
// this run in CI); the spec creates that user with an authenticator and
// puts any saved terms text back when it is done.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const superAdminEmail = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase() ?? "";
const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = "legal-pages-e2e-password";
const secret = new OTPAuth.Secret({ size: 20 });
const totp = new OTPAuth.TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 });
const heading = `House rules ${suffix}`;
const customTerms = [
  `## ${heading}`,
  "",
  "Be **kind** to other guests. Read the [help centre](/help) for more.",
  "",
  "- No <script>alert(1)</script> here",
  "- Second rule",
  "",
  "## Contact",
  "",
  "Write to [the operator](mailto:operator@example.org).",
].join("\n");

let userId = "";
let createdUser = false;
let previous: { termsBody: string | null; termsUpdatedAt: Date | null } | null = null;
let ipCounter = 20;

function encryptMfaSecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(process.env.MFA_ENCRYPTION_KEY!, "base64"), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  // Dev server only: keep Turbopack's HMR socket from reloading pages mid-step.
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.104.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signInAsSuperAdmin(page: Page) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const email = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(email);
  await email.fill(superAdminEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const code = page.getByRole("textbox", { name: /Authenticator or recovery code/ });
  await expect(code).toBeVisible({ timeout: 60_000 });
  await code.fill(totp.generate());
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);

  // The separate super-admin step-up; each code works once, so use the next one.
  await page.goto("/super-admin-mfa");
  const stepUp = page.getByRole("textbox", { name: /Six-digit authenticator code/ });
  await hydrated(stepUp);
  await stepUp.fill(totp.generate({ timestamp: Date.now() + 30_000 }));
  await page.getByRole("button", { name: /Verify/ }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/super-admin") && !url.pathname.startsWith("/super-admin-mfa"), { timeout: 60_000 });
}

test.beforeAll(async () => {
  if (!superAdminEmail) return;
  previous = await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { termsBody: true, termsUpdatedAt: true } });
  const data = {
    name: "Legal pages admin",
    passwordHash: await bcrypt.hash(password, 12),
    emailVerified: new Date(),
    mfaSecretEncrypted: encryptMfaSecret(secret.base32),
    mfaEnabledAt: new Date(),
  };
  const existing = await prisma.user.findUnique({ where: { email: superAdminEmail }, select: { id: true } });
  if (existing) {
    userId = existing.id;
    await prisma.user.update({ where: { id: userId }, data: { ...data, sessionVersion: { increment: 1 } } });
  } else {
    userId = (await prisma.user.create({ data: { email: superAdminEmail, ...data } })).id;
    createdUser = true;
  }
  // Start from the built-in terms.
  await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: { termsBody: null, termsUpdatedAt: null } });
});

test.afterAll(async () => {
  if (superAdminEmail) {
    if (previous) await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: previous });
    if (userId) {
      await prisma.verificationToken.deleteMany({ where: { identifier: `mfa:${userId}` } });
      if (createdUser) await prisma.user.deleteMany({ where: { id: userId } });
      else await prisma.user.update({ where: { id: userId }, data: { mfaSecretEncrypted: null, mfaEnabledAt: null, sessionVersion: { increment: 1 } } });
    }
  }
  await prisma.$disconnect();
});

test("a super-admin edits the terms, the public page shows them, a reset restores the built-in terms, and Adoption opens from the top bar", async ({ browser }) => {
  test.skip(!superAdminEmail, "SUPER_ADMIN_EMAIL is not set for this run.");
  const errors: string[] = [];
  const admin = await newContext(browser);
  const page = await admin.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await signInAsSuperAdmin(page);

  // Settings links to the legal pages editor.
  await page.goto("/super-admin/settings");
  await page.getByRole("link", { name: /Legal pages/ }).click();
  await expect(page.getByRole("heading", { name: "Legal pages", level: 1 })).toBeVisible();

  // The editor starts from the built-in terms.
  const editor = page.getByRole("textbox", { name: "Terms of use text" });
  await hydrated(editor);
  await expect(editor).toHaveValue(/^## About these terms\n\nThese terms apply when you use this Yuyu instance/);

  // Preview renders the text without HTML.
  await editor.fill(customTerms);
  const terms = page.getByRole("region", { name: "Terms of use", exact: true });
  await terms.getByRole("radio", { name: "Preview" }).click();
  const preview = page.getByRole("region", { name: "Terms of use preview" });
  await expect(preview.getByRole("heading", { name: heading })).toBeVisible();
  await expect(preview.getByText("No <script>alert(1)</script> here")).toBeVisible();
  await terms.getByRole("radio", { name: "Edit" }).click();

  // An unsafe link is refused and nothing is saved.
  await page.getByRole("textbox", { name: "Terms of use text" }).fill(`${customTerms}\n\n[bad](javascript:alert(1))`);
  await page.getByRole("button", { name: "Save terms of use" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "This link is not allowed" })).toBeVisible({ timeout: 30_000 });
  expect((await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { termsBody: true } }))?.termsBody ?? null).toBeNull();

  await page.getByRole("textbox", { name: "Terms of use text" }).fill(customTerms);
  await page.getByRole("button", { name: "Save terms of use" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Terms of use saved." })).toBeVisible({ timeout: 30_000 });
  const saved = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: "global" }, select: { termsBody: true, termsUpdatedAt: true } });
  expect(saved.termsBody).toBe(customTerms);
  const today = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(saved.termsUpdatedAt!);

  // A visitor sees the new terms.
  const visitor = await newContext(browser);
  const publicPage = await visitor.newPage();
  await publicPage.goto("/terms");
  await expect(publicPage.getByRole("heading", { name: "Terms of use", level: 1 })).toBeVisible();
  await expect(publicPage.getByRole("heading", { name: heading, level: 2 })).toBeVisible();
  await expect(publicPage.getByText(`Last updated ${today}`)).toBeVisible();
  await expect(publicPage.getByText("No <script>alert(1)</script> here")).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "help centre" })).toHaveAttribute("href", "/help");
  await expect(publicPage.getByRole("link", { name: "the operator" })).toHaveAttribute("href", "mailto:operator@example.org");
  await expect(publicPage.getByRole("heading", { name: "Free events only" })).toHaveCount(0);
  await expect(publicPage.getByText("These terms are a starting point for any Yuyu instance.")).toHaveCount(0);

  // Reset brings the built-in terms and date back.
  await page.getByRole("button", { name: "Reset to built-in text" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Reset the terms of use?" });
  await dialog.getByRole("button", { name: "Reset to built-in text" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Terms of use reset to the built-in text." })).toBeVisible({ timeout: 30_000 });
  expect(await prisma.instanceSetting.findUniqueOrThrow({ where: { id: "global" }, select: { termsBody: true, termsUpdatedAt: true } })).toEqual({ termsBody: null, termsUpdatedAt: null });

  await publicPage.goto("/terms");
  await expect(publicPage.getByRole("heading", { name: "Free events only" })).toBeVisible();
  await expect(publicPage.getByText("Last updated 26 December 2026")).toBeVisible();
  await expect(publicPage.getByRole("heading", { name: heading })).toHaveCount(0);

  // Super admin → Adoption (lib/featureAdoption.ts), while still signed in:
  // each authenticator code works once, so a second sign-in here would wait a minute.
  await page.getByRole("link", { name: "Adoption", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Adoption", level: 1 })).toBeVisible();
  const adoption = page.getByRole("region", { name: "Feature adoption" });
  await expect(adoption.getByRole("cell", { name: "Team registration" })).toBeVisible();
  await expect(adoption.getByRole("cell", { name: "Recurring series" })).toBeVisible();
  await expect(adoption.getByRole("cell", { name: "Page visits counted" })).toBeVisible();
  // The page says whether page visit counting is on and links to the switch in Settings.
  await expect(page.getByText(/Page visit counting is (on|off) on this instance/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Settings → Count page visits and registration form use" })).toHaveAttribute("href", "/super-admin/settings");
  // The bounce mailbox line (docs/EMAIL_BOUNCES.md, source 2) links to its settings.
  await expect(page.getByText(/The bounce mailbox is (on|off)/)).toBeVisible();
  await page.getByRole("link", { name: "Email → Bounce mailbox" }).click();

  // Super admin → Email → Bounce mailbox: the IMAP password is write-only.
  // Saved switched off, so no scheduler pass tries the fictional server.
  await expect(page.getByRole("heading", { name: "Email", level: 1 })).toBeVisible();
  const mailboxForm = page.getByRole("form", { name: "Bounce mailbox settings" });
  await hydrated(mailboxForm.getByRole("button", { name: "Save bounce mailbox" }));
  await mailboxForm.getByLabel("Bounce address").fill("bounces@mail.example.org");
  await mailboxForm.getByLabel("IMAP host").fill("imap.example.org");
  await mailboxForm.getByLabel("Username").fill("bounces");
  await mailboxForm.getByLabel("Password", { exact: true }).fill("e2e-imap-password");
  await mailboxForm.getByRole("button", { name: "Save bounce mailbox" }).click();
  await expect(mailboxForm.getByRole("status").filter({ hasText: "Bounce mailbox settings saved. It is off." })).toBeVisible({ timeout: 30_000 });
  const mailbox = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: "global" }, select: { bounceMailboxEnabled: true, bounceMailboxAddress: true, bounceImapPasswordEncrypted: true } });
  expect(mailbox.bounceMailboxEnabled).toBe(false);
  expect(mailbox.bounceMailboxAddress).toBe("bounces@mail.example.org");
  expect(mailbox.bounceImapPasswordEncrypted).toMatch(/^v1\./);
  expect(mailbox.bounceImapPasswordEncrypted).not.toContain("e2e-imap-password");
  await page.reload();
  const reloaded = page.getByRole("form", { name: "Bounce mailbox settings" });
  await expect(reloaded.getByLabel("Password (leave blank to keep current)")).toHaveValue("");
  expect(await page.content()).not.toContain("e2e-imap-password");
  await hydrated(reloaded.getByRole("button", { name: "Check now" }));
  await reloaded.getByRole("button", { name: "Check now" }).click();
  await expect(reloaded.getByRole("alert").filter({ hasText: "Turn the bounce mailbox on and save its settings first." })).toBeVisible({ timeout: 30_000 });
  await prisma.instanceSetting.update({ where: { id: "global" }, data: { bounceMailboxAddress: null, bounceImapHost: null, bounceImapUser: null, bounceImapPasswordEncrypted: null } });

  expect(errors).toEqual([]);
  await visitor.close();
  await admin.close();
});

