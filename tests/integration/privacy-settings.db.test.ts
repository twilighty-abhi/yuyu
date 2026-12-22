import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real database, actions and resolver. The super-admin MFA step-up is mocked:
// it either returns the super-admin session or refuses like the real guard
// (which throws a not-found for anyone else), and the limiter is off.
const env = vi.hoisted(() => ({ superAdmin: { id: "", email: "" }, allowed: true }));
vi.mock("@/lib/permissions", () => ({
  requireSuperAdminMfa: async () => {
    if (!env.allowed) throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
    return { user: env.superAdmin };
  },
}));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { BASE_PRIVACY_SECTIONS, BASE_PRIVACY_UPDATED, BASE_PRIVACY_UPDATED_AT, DEFAULT_PRIVACY_CHILDREN_TEXT, privacyParagraphs } from "@/lib/privacyPolicy";
import { getPrivacyPolicy, invalidatePrivacyPolicy } from "@/lib/privacySettings";
import { resetPrivacySettings, savePrivacySettings, saveHostingCreditSettings } from "@/app/actions/instance-settings";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const settingsRow = () => prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID } });
const audits = (action: string) => prisma.auditEvent.findMany({ where: { action, actorUserId: env.superAdmin.id }, orderBy: { createdAt: "asc" } });
const children = async () => (await getPrivacyPolicy()).sections.find((section) => section.id === "children")!.body;

beforeAll(async () => {
  const user = await prisma.user.create({ data: { email: `privacy-admin-${suffix}@example.test`, name: "Privacy admin" } });
  env.superAdmin = { id: user.id, email: user.email! };
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
});

beforeEach(() => {
  env.allowed = true;
  invalidatePrivacyPolicy();
});

afterAll(async () => {
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: env.superAdmin.id } });
  await prisma.user.deleteMany({ where: { id: env.superAdmin.id } });
  invalidatePrivacyPolicy();
});

describe("privacy page instance settings", () => {
  it("is the built-in policy with no row, and still after another setting creates the row", async () => {
    expect(await settingsRow()).toBeNull();
    expect(await getPrivacyPolicy()).toMatchObject({ updated: BASE_PRIVACY_UPDATED, sections: BASE_PRIVACY_SECTIONS });

    await expect(saveHostingCreditSettings({ enabled: true, showLogo: true })).resolves.toEqual({ ok: true });
    invalidatePrivacyPolicy();
    expect(await settingsRow()).toMatchObject({ privacyOperatorName: null, privacyContactEmail: null, privacyChildrenEnabled: false, privacyChildrenText: null, privacyUpdatedAt: null });
    expect(await getPrivacyPolicy()).toMatchObject({ updated: BASE_PRIVACY_UPDATED, sections: BASE_PRIVACY_SECTIONS });
  });

  it("refuses anyone without the super-admin step-up, changing nothing", async () => {
    env.allowed = false;
    await expect(savePrivacySettings({ operatorName: "Intruder", contactEmail: "x@example.org", childrenEnabled: true })).rejects.toThrow();
    await expect(resetPrivacySettings()).rejects.toThrow();
    expect(await settingsRow()).toMatchObject({ privacyOperatorName: null, privacyContactEmail: null, privacyChildrenEnabled: false });
    expect(await audits("PRIVACY_SETTINGS_UPDATED")).toHaveLength(0);
  });

  it("saves the operator details, refreshes this process's copy, and audits without the values", async () => {
    expect(await children()).toBe(BASE_PRIVACY_SECTIONS.find((section) => section.id === "children")!.body);
    await expect(savePrivacySettings({ operatorName: "Riverside Events Trust", contactEmail: "Privacy@Riverside.example", childrenEnabled: true, childrenText: "" })).resolves.toEqual({ ok: true });

    const row = await settingsRow();
    expect(row).toMatchObject({ privacyOperatorName: "Riverside Events Trust", privacyContactEmail: "privacy@riverside.example", privacyChildrenEnabled: true, privacyChildrenText: null });
    expect(row!.privacyUpdatedAt).toBeInstanceOf(Date);
    expect(await children()).toEqual(privacyParagraphs(DEFAULT_PRIVACY_CHILDREN_TEXT));
    const policy = await getPrivacyPolicy();
    expect(policy.sections.find((section) => section.id === "contact")!.body).toContain("privacy@riverside.example");
    // A save after the built-in policy's date shows the save's date (UTC).
    const savedAt = row!.privacyUpdatedAt!;
    const savedLabel = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(savedAt);
    expect(policy.updated).toBe(savedAt.getTime() > BASE_PRIVACY_UPDATED_AT ? savedLabel : BASE_PRIVACY_UPDATED);

    const [audit] = await audits("PRIVACY_SETTINGS_UPDATED");
    expect(audit).toMatchObject({ targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
    expect(audit!.metadata).toEqual({ operatorName: true, contactEmail: true, childrenSection: true, customChildrenText: false });
    expect(JSON.stringify(audit!.metadata)).not.toMatch(/Riverside|riverside\.example/);
  });

  it("rejects unsafe values without changing the saved settings", async () => {
    await expect(savePrivacySettings({ operatorName: "Two\nlines", childrenEnabled: false })).resolves.toMatchObject({ ok: false });
    await expect(savePrivacySettings({ contactEmail: "Name <a@example.org>", childrenEnabled: false })).resolves.toMatchObject({ ok: false });
    await expect(savePrivacySettings({ childrenEnabled: true, childrenText: "Bell\u0007" })).resolves.toMatchObject({ ok: false });
    await expect(savePrivacySettings({ childrenEnabled: "yes" })).resolves.toMatchObject({ ok: false });
    expect(await settingsRow()).toMatchObject({ privacyOperatorName: "Riverside Events Trust", privacyChildrenEnabled: true });
  });

  it("stores the operator's own children's text as plain paragraphs", async () => {
    await savePrivacySettings({ operatorName: "Riverside Events Trust", childrenEnabled: true, childrenText: "First paragraph.\n\nSecond <i>paragraph</i>." });
    expect(await children()).toEqual(["First paragraph.", "Second <i>paragraph</i>."]);
  });

  it("resets to the built-in policy without touching other settings", async () => {
    await expect(resetPrivacySettings()).resolves.toEqual({ ok: true });
    expect(await settingsRow()).toMatchObject({
      hostingCreditEnabled: true,
      privacyOperatorName: null, privacyContactEmail: null, privacyChildrenEnabled: false, privacyChildrenText: null, privacyUpdatedAt: null,
    });
    expect(await getPrivacyPolicy()).toMatchObject({ updated: BASE_PRIVACY_UPDATED, sections: BASE_PRIVACY_SECTIONS });
    expect(await audits("PRIVACY_SETTINGS_RESET")).toHaveLength(1);
  });
});
