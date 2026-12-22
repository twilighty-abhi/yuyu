import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real database, actions and resolver. Only the super-admin MFA step-up and
// the per-admin action limiter are mocked.
const env = vi.hoisted(() => ({ superAdmin: { id: "", email: "" } }));
vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: async () => ({ user: env.superAdmin }) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { DEFAULT_HOSTING_CREDIT } from "@/lib/hostingCredit";
import { getHostingCredit, invalidateHostingCredit } from "@/lib/hostingCreditSettings";
import { resetHostingCreditSettings, saveHostingCreditSettings, setNewUserRegistrationEnabled } from "@/app/actions/instance-settings";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const settingsRow = () => prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID } });
const audits = (action: string) => prisma.auditEvent.findMany({ where: { action, actorUserId: env.superAdmin.id }, orderBy: { createdAt: "asc" } });
const defaultCredit = { enabled: true, name: DEFAULT_HOSTING_CREDIT.name, url: DEFAULT_HOSTING_CREDIT.url, logo: DEFAULT_HOSTING_CREDIT.logo, description: DEFAULT_HOSTING_CREDIT.description };

beforeAll(async () => {
  const user = await prisma.user.create({ data: { email: `hosting-admin-${suffix}@example.test`, name: "Hosting admin" } });
  env.superAdmin = { id: user.id, email: user.email! };
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
});

beforeEach(() => invalidateHostingCredit());

afterAll(async () => {
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: env.superAdmin.id } });
  await prisma.user.deleteMany({ where: { id: env.superAdmin.id } });
  invalidateHostingCredit();
});

describe("hosting credit instance setting", () => {
  it("is the built-in credit with no row, and still after another setting creates the row", async () => {
    expect(await settingsRow()).toBeNull();
    expect(await getHostingCredit()).toEqual(defaultCredit);

    await expect(setNewUserRegistrationEnabled({ allowNewUserSignups: true })).resolves.toEqual({ ok: true });
    invalidateHostingCredit();
    expect(await settingsRow()).toMatchObject({ hostingCreditEnabled: true, hostingCreditName: null, hostingCreditUrl: null, hostingCreditDescription: null, hostingCreditShowLogo: true });
    expect(await getHostingCredit()).toEqual(defaultCredit);
  });

  it("saves a custom provider, refreshes this process's copy, and audits without the values", async () => {
    // Prime the cache with the default, then save: the action must clear it.
    expect(await getHostingCredit()).toMatchObject({ name: DEFAULT_HOSTING_CREDIT.name });
    await expect(saveHostingCreditSettings({ enabled: true, name: "Example Cloud", url: "https://cloud.example.test/yuyu", description: "Hosted by volunteers.", showLogo: true })).resolves.toEqual({ ok: true });

    expect(await settingsRow()).toMatchObject({ hostingCreditEnabled: true, hostingCreditName: "Example Cloud", hostingCreditUrl: "https://cloud.example.test/yuyu", hostingCreditDescription: "Hosted by volunteers." });
    expect(await getHostingCredit()).toEqual({ enabled: true, name: "Example Cloud", url: "https://cloud.example.test/yuyu", logo: null, description: ["Hosted by volunteers."] });

    const [audit] = await audits("HOSTING_CREDIT_UPDATED");
    expect(audit).toMatchObject({ targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
    expect(audit!.metadata).toEqual({ enabled: true, customName: true, customUrl: true, customDescription: true, showLogo: true });
    expect(JSON.stringify(audit!.metadata)).not.toContain("example.test");
  });

  it("rejects an unsafe link without changing the saved credit", async () => {
    await expect(saveHostingCreditSettings({ enabled: true, name: "Other", url: "http://cloud.example.test", showLogo: false })).resolves.toMatchObject({ ok: false });
    expect(await settingsRow()).toMatchObject({ hostingCreditName: "Example Cloud", hostingCreditUrl: "https://cloud.example.test/yuyu" });
  });

  it("hides the credit and keeps the saved provider for when it is shown again", async () => {
    await saveHostingCreditSettings({ enabled: false, name: "Example Cloud", url: "https://cloud.example.test/yuyu", description: "", showLogo: true });
    expect(await getHostingCredit()).toEqual({ enabled: false });
    expect(await settingsRow()).toMatchObject({ hostingCreditEnabled: false, hostingCreditName: "Example Cloud", hostingCreditDescription: null });
  });

  it("resets to the built-in credit without touching other settings", async () => {
    await expect(setNewUserRegistrationEnabled({ allowNewUserSignups: false })).resolves.toEqual({ ok: true });
    await expect(resetHostingCreditSettings()).resolves.toEqual({ ok: true });

    expect(await settingsRow()).toMatchObject({
      allowNewUserSignups: false,
      hostingCreditEnabled: true, hostingCreditName: null, hostingCreditUrl: null, hostingCreditDescription: null, hostingCreditShowLogo: true,
    });
    expect(await getHostingCredit()).toEqual(defaultCredit);
    expect(await audits("HOSTING_CREDIT_RESET")).toHaveLength(1);
  });
});
