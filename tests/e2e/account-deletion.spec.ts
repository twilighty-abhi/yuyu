import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Account deletion and email change in the browser (docs/ACCOUNT_DELETION.md):
 * Account → Security → Delete account after a fresh sign-in, signed out with
 * the notice, sign-in refused while pending, the Keep my account page restores
 * the account; a new email address is confirmed from its page, only while
 * signed in to the account that asked, and becomes the sign-in address.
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
const otherEmail = `bystander-${suffix}@example.test`;
let otherUserId = "";
let ip = 40;

async function signIn(page: Page, address: string) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  await fillSignIn(page, address);
}

/** Fills the sign-in form on the page as it is, so a `callbackUrl` in its address is kept. */
async function fillSignIn(page: Page, address: string) {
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
  otherUserId = (await prisma.user.create({ data: { email: otherEmail, name: "Email change bystander", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } })).id;
});

test.afterAll(async () => {
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: [`keep-account:${userId}`, `email-change:${userId}`] } } });
  await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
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
  // A password account confirms with its current password (lib/accountProof.ts).
  await expect(submit).toBeDisabled();
  await page.getByLabel("Current password").fill(password);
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

test("change the account email from its confirmation link", async ({ page, browser }) => {
  await signIn(page, email);
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto("/account");
  await page.getByRole("button", { name: "Change email address" }).click();
  const next = `changed-${suffix}@example.test`;
  await page.getByRole("textbox", { name: "New email address" }).fill(next);
  await page.getByLabel("Current password").fill(password);
  await page.getByRole("button", { name: "Send confirmation link" }).click();
  await expect(page.getByText(`Waiting for you to confirm ${next}`)).toBeVisible();

  const token = await knownLink(`email-change:${userId}`);
  const stillPending = async () => {
    expect(await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, pendingEmail: true } })).toEqual({ email, pendingEmail: next });
    expect(await prisma.verificationToken.count({ where: { identifier: `email-change:${userId}` } })).toBe(1);
  };

  // The link alone is not enough: a signed-out visitor is asked to sign in and gets no confirm button.
  const context = await browser.newContext({ extraHTTPHeaders: { "cf-connecting-ip": `198.51.100.${ip++}` } });
  const visitor = await context.newPage();
  try {
    await visitor.goto(`/confirm-email?token=${token}`);
    await expect(visitor.getByRole("button", { name: "Confirm new email" })).toHaveCount(0);
    await visitor.getByRole("link", { name: "Sign in to continue" }).click();
    await expect(visitor).toHaveURL(/\/login\?callbackUrl=/);

    // Another account comes back to the page after signing in, is refused, and the link stays usable.
    await fillSignIn(visitor, otherEmail);
    await expect(visitor).toHaveURL(/\/confirm-email\?token=/);
    await visitor.getByRole("button", { name: "Confirm new email" }).click();
    const refusal = visitor.getByRole("alert").filter({ hasText: "not requested from the account you are signed in to" });
    await expect(refusal).toBeVisible();
    await expect(refusal).not.toContainText(suffix);
    await stillPending();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: otherUserId }, select: { email: true } })).email).toBe(otherEmail);

    // "Use a different account" signs out and comes back here after the next sign-in.
    await visitor.getByRole("button", { name: "Use a different account" }).click();
    await expect(visitor).toHaveURL(/\/login\?callbackUrl=/);
    expect(await (await visitor.request.get("/api/auth/session")).json()).toBeNull();
    await fillSignIn(visitor, email);
    await expect(visitor).toHaveURL(/\/confirm-email\?token=/);
    await expect(visitor.getByText(/signed in as/)).toContainText(email);
    await stillPending();
  } finally {
    await context.close();
  }

  // The account that asked, still signed in, confirms.
  await page.goto(`/confirm-email?token=${token}`);
  await expect(page.getByText(/signed in as/)).toContainText(email);
  await page.getByRole("button", { name: "Confirm new email" }).click();
  await expect(page).toHaveURL(/\/login\?notice=email-changed/);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })).email).toBe(next);
  email = next;
  await signIn(page, email);
  await expect(page).not.toHaveURL(/\/login/);
});
