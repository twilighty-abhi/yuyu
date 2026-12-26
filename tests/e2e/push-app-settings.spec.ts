import { createCipheriv, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import * as OTPAuth from "otpauth";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

/*
 * Push notifications, part 2 (docs/PUSH_NOTIFICATIONS.md): a super admin
 * sets up the Android (FCM) and iOS (APNs) channels in Settings, the keys
 * never come back to the page, and a person whose phone registered sees it
 * in Account → Notifications. No push is sent: the worker is not asked to
 * deliver anything here. Needs SUPER_ADMIN_EMAIL (set in CI); runs in the
 * instance-settings project because it turns instance switches on, and puts
 * the previous settings back when it is done.
 */
test.describe.configure({ mode: "serial", timeout: 180_000 });

const superAdminEmail = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase() ?? "";
const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = "push-app-settings-e2e-password";
const secret = new OTPAuth.Secret({ size: 20 });
const totp = new OTPAuth.TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 });
const memberEmail = `push-app-${suffix}@example.test`;
const rsaKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ecKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const projectId = `example-events-${suffix.slice(0, 6)}`;
const serviceAccount = JSON.stringify({ type: "service_account", project_id: projectId, private_key: rsaKey, client_email: `sender@${projectId}.iam.gserviceaccount.com` }, null, 2);

const settingColumns = { fcmEnabled: true, fcmProjectId: true, fcmServiceAccountEncrypted: true, apnsEnabled: true, apnsTeamId: true, apnsKeyId: true, apnsBundleId: true, apnsPrivateKeyEncrypted: true, apnsSandbox: true } as const;
let previous: Record<keyof typeof settingColumns, unknown> | null = null;
let adminId = "";
let createdAdmin = false;
let memberId = "";
let ipCounter = 30;

function encryptMfaSecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(process.env.MFA_ENCRYPTION_KEY!, "base64"), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

async function newContext(browser: Browser) {
  const context = await browser.newContext();
  await context.routeWebSocket(/\/_next\/.*hmr/, () => {});
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.105.${ipCounter++}` });
  return context;
}

async function hydrated(locator: Locator) {
  await expect.poll(() => locator.first().evaluate((node) => Object.keys(node).some((key) => key.startsWith("__reactFiber"))), { timeout: 60_000 }).toBe(true);
}

async function signIn(page: Page, email: string, withMfa: boolean) {
  await page.request.get("/api/auth/csrf");
  await page.goto("/login");
  const field = page.getByRole("textbox", { name: /^Email/ });
  await hydrated(field);
  await field.fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  if (withMfa) {
    const code = page.getByRole("textbox", { name: /Authenticator or recovery code/ });
    await expect(code).toBeVisible({ timeout: 60_000 });
    await code.fill(totp.generate());
    await page.getByRole("button", { name: "Verify and sign in" }).click();
  }
  await expect.poll(() => new URL(page.url()).pathname.startsWith("/login"), { timeout: 60_000 }).toBe(false);
}

async function signInAsSuperAdmin(page: Page) {
  await signIn(page, superAdminEmail, true);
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
  previous = await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: settingColumns });
  await prisma.instanceSetting.upsert({
    where: { id: "global" },
    create: { id: "global" },
    update: { fcmEnabled: false, fcmProjectId: null, fcmServiceAccountEncrypted: null, apnsEnabled: false, apnsTeamId: null, apnsKeyId: null, apnsBundleId: null, apnsPrivateKeyEncrypted: null, apnsSandbox: false },
  });
  const hash = await bcrypt.hash(password, 10);
  const admin = { name: "Push settings admin", passwordHash: hash, emailVerified: new Date(), mfaSecretEncrypted: encryptMfaSecret(secret.base32), mfaEnabledAt: new Date() };
  const existing = await prisma.user.findUnique({ where: { email: superAdminEmail }, select: { id: true } });
  if (existing) {
    adminId = existing.id;
    await prisma.user.update({ where: { id: adminId }, data: { ...admin, sessionVersion: { increment: 1 } } });
  } else {
    adminId = (await prisma.user.create({ data: { email: superAdminEmail, ...admin } })).id;
    createdAdmin = true;
  }
  memberId = (await prisma.user.create({ data: { email: memberEmail, name: "Phone Owner", passwordHash: hash, emailVerified: new Date() } })).id;
});

test.afterAll(async () => {
  if (superAdminEmail) {
    await prisma.pushSubscription.deleteMany({ where: { userId: memberId } });
    if (previous) await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: previous as never });
    if (adminId) {
      await prisma.verificationToken.deleteMany({ where: { identifier: `mfa:${adminId}` } });
      if (createdAdmin) await prisma.user.deleteMany({ where: { id: adminId } });
      else await prisma.user.update({ where: { id: adminId }, data: { mfaSecretEncrypted: null, mfaEnabledAt: null, sessionVersion: { increment: 1 } } });
    }
    if (memberId) await prisma.user.deleteMany({ where: { id: memberId } });
  }
  await prisma.$disconnect();
});

test("a super admin sets up the Android and iOS channels without the keys coming back", async ({ browser }) => {
  test.skip(!superAdminEmail, "SUPER_ADMIN_EMAIL is not set for this run.");
  const context = await newContext(browser);
  const page = await context.newPage();
  await signInAsSuperAdmin(page);
  await page.goto("/super-admin/settings");
  // The wallet settings have a service account field and a Team ID too: stay inside this card.
  const apps = page.getByRole("region", { name: "Push notifications in the Yuyu apps" });

  const android = apps.getByRole("switch", { name: /Android app notifications are/ });
  await hydrated(android);
  await expect(android).toBeDisabled();

  const keyFile = apps.getByRole("textbox", { name: /Service account key file/ });
  await keyFile.fill(serviceAccount);
  await apps.getByRole("button", { name: "Save service account" }).click();
  await expect(page.getByText("Firebase service account saved.")).toBeVisible();
  await expect(page.getByTestId("app-push-android-status")).toContainText(projectId);
  await expect(keyFile).toHaveValue("");
  await apps.getByRole("switch", { name: /Android app notifications are off/ }).click();
  await expect(apps.getByRole("switch", { name: /Android app notifications are on/ })).toBeChecked();

  await apps.getByRole("textbox", { name: "Team ID" }).fill("A1B2C3D4E5");
  await apps.getByRole("textbox", { name: "Key ID" }).fill("K1L2M3N4O5");
  await apps.getByRole("textbox", { name: "Bundle ID" }).fill("org.example.events");
  await apps.getByRole("textbox", { name: /Signing key \(\.p8/ }).fill(ecKey);
  await apps.getByRole("button", { name: "Save APNs settings" }).click();
  await expect(page.getByText("APNs settings saved.")).toBeVisible();
  await expect(page.getByTestId("app-push-ios-status")).toContainText("org.example.events");
  await apps.getByRole("switch", { name: /iOS app notifications are off/ }).click();
  await expect(apps.getByRole("switch", { name: /iOS app notifications are on/ })).toBeChecked();

  // After a reload the page holds identifiers only.
  await page.reload();
  await expect(page.getByTestId("app-push-ios-status")).toContainText("team A1B2C3D4E5");
  const html = await page.content();
  for (const part of [rsaKey.split("\n")[1]!, ecKey.split("\n")[1]!, `sender@${projectId}`]) expect(html).not.toContain(part);
  const row = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: "global" }, select: settingColumns });
  expect(row).toMatchObject({ fcmEnabled: true, fcmProjectId: projectId, apnsEnabled: true, apnsBundleId: "org.example.events" });
  expect(JSON.stringify(row)).not.toContain(ecKey.split("\n")[1]!);
  await context.close();
});

test("a person sees the phone their app registered in Account → Notifications", async ({ browser }) => {
  test.skip(!superAdminEmail, "SUPER_ADMIN_EMAIL is not set for this run.");
  // A phone the app registered (its token is ciphertext the page never reads).
  await prisma.pushSubscription.create({ data: { userId: memberId, platform: "android", endpointHash: randomBytes(32).toString("hex"), endpointEncrypted: "v1.placeholder.placeholder.placeholder", label: "Pixel 8 (Android app)" } });
  const context = await newContext(browser);
  const page = await context.newPage();
  await signIn(page, memberEmail, false);
  await page.goto("/account/notifications");
  const device = page.getByTestId("push-device").filter({ hasText: "Pixel 8 (Android app)" });
  await expect(device).toBeVisible();
  await hydrated(device.getByRole("button", { name: "Remove" }));
  await device.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Notifications are off on that device")).toBeVisible();
  await expect.poll(() => prisma.pushSubscription.count({ where: { userId: memberId } })).toBe(0);
  await context.close();
});
