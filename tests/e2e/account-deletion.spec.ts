import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Account deletion and email change in the browser (docs/ACCOUNT_DELETION.md):
 * Account → Security → Delete account after a fresh sign-in, signed out with
 * the notice, sign-in refused while pending, the Keep my account page restores
 * the account; a new email address is confirmed from its page and becomes the
 * sign-in address.
 *
 * The outbox worker may deliver (and so remove) the emailed links before the
 * test reads them, so each link's stored digest is replaced with one for a
 * value the test knows: the pages and actions check only the digest.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const password = "account-deletion-browser-password";
let email = `deleter-${suffix}@example.test`;
let userId = "";
let ip = 40;

async function signIn(page: Page, address: string) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const emailInput = page.getByRole("textbox", { name: /^Email/ });
  await expect.poll(() => emailInput.evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
  await emailInput.fill(address);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function knownLink(identifier: string) {
  const token = randomBytes(32).toString("hex");
  await prisma.verificationToken.updateMany({ where: { identifier }, data: { token: createHash("sha256").update(token).digest("hex") } });
  return token;
}

test.beforeAll(async () => {
  userId = (await prisma.user.create({ data: { email, name: "Deletion browser test", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } })).id;
});

test.afterAll(async () => {
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: [`keep-account:${userId}`, `email-change:${userId}`] } } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.100.${ip++}` });
});

test("delete account, refused sign-in while pending, keep it with the emailed link", async ({ page }) => {
  await signIn(page, email);
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto("/account/security");
  await page.getByRole("link", { name: "Delete account" }).click();
  await expect(page).toHaveURL(/\/account\/security\/delete$/);
  await expect(page.getByRole("heading", { name: "What happens" })).toBeVisible();
  const submit = page.getByRole("button", { name: "Delete my account" });
  await expect(submit).toBeDisabled();
  await page.getByRole("checkbox", { name: /I understand/ }).click();
  await submit.click();
  await expect(page).toHaveURL(/\/login\?notice=deletion-scheduled/);
  await expect(page.getByText("Your account is scheduled for deletion")).toBeVisible();
  expect(await (await page.request.get("/api/auth/session")).json()).toBeNull();
  const pending = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { deleteScheduledAt: true } });
  expect(pending.deleteScheduledAt).not.toBeNull();

  await signIn(page, email);
  await expect(page.getByRole("alert").filter({ hasText: "scheduled for deletion" })).toBeVisible();

  const token = await knownLink(`keep-account:${userId}`);
  // Opening the page changes nothing; the button does.
  await page.goto(`/keep-account?token=${token}`);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { deleteScheduledAt: true } })).deleteScheduledAt).not.toBeNull();
  await page.getByRole("button", { name: "Keep my account" }).click();
  await expect(page).toHaveURL(/\/login\?notice=account-kept/);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { deleteScheduledAt: true } })).deleteScheduledAt).toBeNull();

  await signIn(page, email);
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto(`/keep-account?token=${token}`);
  await page.getByRole("button", { name: "Keep my account" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "invalid or has expired" })).toBeVisible();
});

test("change the account email from its confirmation link", async ({ page }) => {
  await signIn(page, email);
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto("/account");
  await page.getByRole("button", { name: "Change email address" }).click();
  const next = `changed-${suffix}@example.test`;
  await page.getByRole("textbox", { name: "New email address" }).fill(next);
  await page.getByRole("button", { name: "Send confirmation link" }).click();
  await expect(page.getByText(`Waiting for you to confirm ${next}`)).toBeVisible();

  const token = await knownLink(`email-change:${userId}`);
  await page.goto(`/confirm-email?token=${token}`);
  await page.getByRole("button", { name: "Confirm new email" }).click();
  await expect(page).toHaveURL(/\/login\?notice=email-changed/);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })).email).toBe(next);
  email = next;
  await signIn(page, email);
  await expect(page).not.toHaveURL(/\/login/);
});
