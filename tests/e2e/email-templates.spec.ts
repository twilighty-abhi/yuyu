import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/**
 * Organisation email templates in the browser (docs/EMAIL_TEMPLATES.md): an
 * admin designs the layout from a preset, edits one email, sees errors and
 * the clean-up notes for uploaded HTML, saves, and resets; a member is kept
 * out.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `emails-${suffix.slice(0, 20)}`;
const password = "email-templates-browser-password";
const adminEmail = `emails-admin-${suffix}@example.test`;
const memberEmail = `emails-member-${suffix}@example.test`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
let organisationId = "";
const userIds: string[] = [];

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Riverside ${suffix.slice(0, 6)}`, slug: orgSlug } });
  organisationId = organisation.id;
  const passwordHash = await bcrypt.hash(password, 12);
  for (const [email, role] of [[adminEmail, MembershipRole.ADMIN], [memberEmail, MembershipRole.MEMBER]] as const) {
    const user = await prisma.user.create({
      data: { email, name: `Emails ${role.toLowerCase()}`, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } },
    });
    userIds.push(user.id);
  }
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

const previewFrame = (page: Page) => page.frameLocator('iframe[title="Email preview"]');

test("an admin designs the layout from a preset", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.11`);
  await page.goto(`/dashboard/${orgSlug}/settings`);
  const card = page.getByRole("region", { name: "Email templates" });
  await expect(card).toContainText("Yuyu's designs");
  await card.getByRole("link", { name: "Design emails" }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}/settings/email-templates$`));
  await expect(page.getByRole("link", { name: /Registration confirmed/ })).toBeVisible();

  await page.getByRole("link", { name: /^Layout/ }).click();
  await expect(page.getByRole("heading", { name: "Layout", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Presets" }).click();
  await page.getByRole("dialog", { name: "Start from a preset" }).getByRole("button", { name: /Brand band/ }).click();
  await page.getByRole("button", { name: "Use #2563EB" }).click();
  await expect(previewFrame(page).getByText(`Riverside ${suffix.slice(0, 6)}`).first()).toBeVisible();
  await page.getByRole("button", { name: "Save and use" }).click();
  await expect(page.getByText("Saved. New emails use this design.")).toBeVisible();
  await expect(page.getByText("Customised", { exact: true })).toBeVisible();

  const layout = await prisma.organisationEmailTemplate.findUniqueOrThrow({ where: { organisationId_kind: { organisationId, kind: "layout" } } });
  expect(layout.accentColor).toBe("#2563EB");
});

test("an admin edits an email, sees errors and the clean-up of uploaded HTML, saves and resets", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.12`);
  await page.goto(`/dashboard/${orgSlug}/settings/email-templates/registration-confirmed`);
  const code = page.getByRole("textbox", { name: /^HTML/ });
  await expect(code).toHaveValue(/RSVP Status: Confirmed/);
  await expect(previewFrame(page).getByText("View Your Ticket & QR Code")).toBeVisible();

  await code.fill('<p>{{greeting}} {{nope}}</p>');
  const errors = page.getByText(/errors? to fix before saving/);
  await expect(errors).toBeVisible();
  await expect(page.getByText(/\{\{nope\}\} is not available/)).toBeVisible();
  await expect(page.getByText(/must include \{\{ticketUrl\}\}/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Save and use" })).toBeDisabled();

  await page.locator('input[type="file"]').setInputFiles({
    name: "ticket.html",
    mimeType: "text/html",
    buffer: Buffer.from('<h2 onclick="steal()">Welcome {{name}}</h2><script>alert(1)</script><p><a href="{{ticketUrl}}">Your ticket for {{event}}</a></p>'),
  });
  await expect(page.getByText("Cleaned up when saved")).toBeVisible();
  await expect(page.getByText(/Removed <script>/)).toBeVisible();
  await expect(errors).toBeHidden();
  await page.getByRole("textbox", { name: "Subject" }).fill("Welcome to {{event}}");
  await expect(page.getByText("Welcome to Community Tech Meetup")).toBeVisible();
  await expect(previewFrame(page).getByRole("link", { name: "Your ticket for Community Tech Meetup" })).toBeVisible();

  await page.getByRole("button", { name: "Save and use" }).click();
  await expect(page.getByText(/Saved\. Unsupported parts were removed/)).toBeVisible();
  await expect(code).not.toHaveValue(/script|onclick/);
  const saved = await prisma.organisationEmailTemplate.findUniqueOrThrow({ where: { organisationId_kind: { organisationId, kind: "registration-confirmed" } } });
  expect(saved.html).not.toMatch(/script|onclick/);
  expect(saved.subject).toBe("Welcome to {{event}}");

  await page.getByRole("button", { name: "Phone" }).click();
  await page.getByRole("tab", { name: "Plain text" }).click();
  await expect(page.getByText(/Your ticket for Community Tech Meetup \(https?:\/\//)).toBeVisible();

  await page.getByRole("button", { name: "Use Yuyu's email" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Reset" }).click();
  await expect(page.getByText("Back to Yuyu's design.")).toBeVisible();
  await expect(code).toHaveValue(/RSVP Status: Confirmed/);
  expect(await prisma.organisationEmailTemplate.count({ where: { organisationId, kind: "registration-confirmed" } })).toBe(0);
});

test("a member cannot open email templates", async ({ page }) => {
  await signIn(page, memberEmail, `${ipBase}.13`);
  await page.goto(`/dashboard/${orgSlug}/settings/email-templates/layout`);
  await expect(page).not.toHaveURL(/email-templates/);
});
