import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Custom roles in the browser (docs/PERMISSIONS.md#custom-roles): the owner
 * creates a role, assigns it on the Members page after seeing the diff, the
 * member's access follows it on the next request, editing shows who gains
 * what, archiving takes it away, and a co-organiser preset fills in the
 * invite form.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `custom-roles-${suffix}`;
const password = "custom-roles-browser-password";
const ownerEmail = `roles-owner-${suffix}@example.test`;
const memberEmail = `roles-member-${suffix}@example.test`;
const memberName = `Ada Door ${suffix.slice(0, 4)}`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
let organisationId = "";
let eventId = "";
const userIds: string[] = [];

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Custom roles ${suffix.slice(0, 6)}`, slug: orgSlug } })).id;
  eventId = (
    await prisma.event.create({
      data: {
        organisationId,
        title: `Role night ${suffix.slice(0, 6)}`,
        slug: `role-night-${suffix}`,
        startDateTime: new Date("2035-01-01T10:00:00.000Z"),
        endDateTime: new Date("2035-01-01T12:00:00.000Z"),
        timezone: "UTC",
        status: EventStatus.DRAFT,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: false } },
      },
    })
  ).id;
  const passwordHash = await bcrypt.hash(password, 12);
  for (const [email, name, role] of [
    [ownerEmail, "Roles owner", MembershipRole.OWNER],
    [memberEmail, memberName, MembershipRole.MEMBER],
  ] as const) {
    const user = await prisma.user.create({ data: { email, name, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } } });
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

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Organisation" });

test("the owner creates a role and assigns it with a diff; the member's access follows", async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  await signIn(owner, ownerEmail, `${ipBase}.10`);

  await owner.goto(`/dashboard/${orgSlug}/settings`);
  await owner.getByRole("link", { name: "Manage roles" }).click();
  await expect(owner.getByRole("heading", { name: "Roles", level: 1 })).toBeVisible();
  await owner.getByRole("button", { name: "New role" }).click();
  const editor = owner.getByRole("form", { name: "New role" });
  await editor.getByRole("textbox", { name: "Name" }).fill("Door manager");
  await editor.getByRole("checkbox", { name: /Manage guests on every event/ }).check();
  // Owner-only and escalating permissions are listed but can't be ticked.
  await expect(editor.getByRole("checkbox", { name: /Manage API access/ })).toBeDisabled();
  await expect(editor.getByRole("checkbox", { name: /Manage co-organisers/ })).toBeDisabled();
  await editor.getByRole("button", { name: "Create role" }).click();
  await expect(owner.getByRole("heading", { name: "Door manager", level: 3 })).toBeVisible();

  await owner.goto(`/dashboard/${orgSlug}/members`);
  // The app's Dropdown (components/ui/select.tsx) is a listbox: open it, then pick the option.
  await owner.getByRole("combobox", { name: `Role for ${memberName}` }).click();
  await owner.getByRole("option", { name: "Member: Door manager", exact: true }).click();
  const confirm = owner.getByRole("alertdialog");
  await expect(confirm.getByText(`${memberName} will gain`)).toBeVisible();
  await expect(confirm.getByText("Manage guests on every event")).toBeVisible();
  await confirm.getByRole("button", { name: "Change role" }).click();
  await expect(owner.getByText("Role updated")).toBeVisible();

  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  await signIn(member, memberEmail, `${ipBase}.11`);
  await member.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  await expect(member).toHaveURL(new RegExp(`/event/${eventId}/check-in`));
  await expect(member.getByRole("heading", { name: "Page not found" })).toHaveCount(0);
  await member.goto(`/dashboard/${orgSlug}`);
  await expect(sidebar(member).getByRole("link", { name: "Settings" })).toHaveCount(0);
  await expect(sidebar(member).getByRole("link", { name: "Analytics" })).toHaveCount(0);
  await member.goto(`/dashboard/${orgSlug}/settings/roles`);
  await expect(member).toHaveURL(new RegExp(`/dashboard/${orgSlug}$`));

  // Editing shows who gains what before it is saved.
  await owner.goto(`/dashboard/${orgSlug}/settings/roles`);
  await owner.getByRole("button", { name: "Edit Door manager" }).click();
  const edit = owner.getByRole("form", { name: "Edit Door manager" });
  await edit.getByRole("checkbox", { name: /View analytics/ }).check();
  await expect(edit.getByText(/Saving changes access for 1 person/)).toBeVisible();
  await edit.getByRole("button", { name: "Save role" }).click();
  const saveDialog = owner.getByRole("alertdialog");
  await expect(saveDialog.getByText("View analytics")).toBeVisible();
  await saveDialog.getByRole("button", { name: "Save role" }).click();
  await expect(owner.getByText("Role saved")).toBeVisible();

  await member.goto(`/dashboard/${orgSlug}`);
  await expect(sidebar(member).getByRole("link", { name: "Analytics" })).toBeVisible();
  await expect(member.getByText("Door manager").first()).toBeVisible();

  // Archiving returns the member to the plain Member role at once.
  await owner.getByRole("button", { name: "Archive Door manager" }).click();
  await owner.getByRole("alertdialog").getByRole("button", { name: "Archive role" }).click();
  await expect(owner.getByText("Role archived")).toBeVisible();
  const response = await member.goto(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
  expect(response?.status()).toBe(404);

  await ownerContext.close();
  await memberContext.close();
});

test("a co-organiser preset fills in the invite form", async ({ page }) => {
  await signIn(page, ownerEmail, `${ipBase}.12`);
  await page.goto(`/dashboard/${orgSlug}/settings/roles`);
  await page.getByRole("button", { name: "New preset" }).click();
  const editor = page.getByRole("form", { name: "New preset" });
  await editor.getByRole("textbox", { name: "Name" }).fill("Door volunteer");
  await editor.getByRole("button", { name: "Save preset" }).click();
  await expect(page.getByText("Preset saved")).toBeVisible();

  await page.goto(`/dashboard/${orgSlug}/event/${eventId}?tab=settings`);
  const invite = page.getByRole("form", { name: "Invite someone" });
  await invite.getByRole("combobox", { name: "Start from a preset" }).click();
  await page.getByRole("option", { name: "Door volunteer", exact: true }).click();
  const permissions = invite.getByRole("group", { name: "What they can do" });
  await expect(permissions.getByRole("button", { name: /Check-in/ })).toHaveAttribute("aria-pressed", "true");
  await expect(permissions.getByRole("button", { name: /Edit details/ })).toHaveAttribute("aria-pressed", "false");
});
