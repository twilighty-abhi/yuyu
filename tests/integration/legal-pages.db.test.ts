import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real database, actions and resolvers. The super-admin MFA step-up is mocked
// to behave like the real guard for each kind of caller: it returns the
// super-admin session, or throws the redirect (signed out, missing step-up)
// or not-found (any other user) that the real one throws. The limiter is off.
const env = vi.hoisted(() => ({ superAdmin: { id: "", email: "" }, caller: "super-admin" as "super-admin" | "signed-out" | "other-user" | "no-step-up" }));
vi.mock("@/lib/permissions", () => ({
  requireSuperAdminMfa: async () => {
    if (env.caller === "signed-out") throw new Error("NEXT_REDIRECT;replace;/login;307;");
    if (env.caller === "other-user") throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
    if (env.caller === "no-step-up") throw new Error("NEXT_REDIRECT;replace;/super-admin-mfa;307;");
    return { user: env.superAdmin };
  },
}));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { BASE_PRIVACY_SECTIONS, BASE_PRIVACY_UPDATED } from "@/lib/privacyPolicy";
import { BASE_TERMS_SECTIONS, BASE_TERMS_UPDATED } from "@/lib/termsOfUse";
import { formatLegalDate } from "@/lib/legalPages";
import { getPrivacyPage, getPrivacyPolicy, invalidatePrivacyPolicy } from "@/lib/privacySettings";
import { getTermsPage, invalidateTermsPage } from "@/lib/termsSettings";
import { resetLegalPage, saveLegalPage } from "@/app/actions/legal-pages";
import { savePrivacySettings } from "@/app/actions/instance-settings";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const TERMS_BODY = `## Using this site ${suffix}\n\nBe kind. See [help](/help).\n\n- One\n- Two`;
const settingsRow = () => prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID } });
const audits = (action: string) => prisma.auditEvent.findMany({ where: { action, actorUserId: env.superAdmin.id }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  const user = await prisma.user.create({ data: { email: `legal-admin-${suffix}@example.test`, name: "Legal admin" } });
  env.superAdmin = { id: user.id, email: user.email! };
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
});

beforeEach(() => {
  env.caller = "super-admin";
  invalidatePrivacyPolicy();
  invalidateTermsPage();
});

afterAll(async () => {
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: env.superAdmin.id } });
  await prisma.user.deleteMany({ where: { id: env.superAdmin.id } });
  invalidatePrivacyPolicy();
  invalidateTermsPage();
});

describe("editable legal pages", () => {
  it("shows the built-in text with no settings row", async () => {
    expect(await settingsRow()).toBeNull();
    expect(await getTermsPage()).toMatchObject({ updated: BASE_TERMS_UPDATED, sections: BASE_TERMS_SECTIONS });
    expect(await getPrivacyPage()).toMatchObject({ updated: BASE_PRIVACY_UPDATED, sections: BASE_PRIVACY_SECTIONS });
  });

  it.each(["signed-out", "other-user", "no-step-up"] as const)("refuses a caller who is %s, saving and auditing nothing", async (caller) => {
    env.caller = caller;
    await expect(saveLegalPage({ page: "terms", body: TERMS_BODY })).rejects.toThrow();
    await expect(saveLegalPage({ page: "privacy", body: "## Hijacked" })).rejects.toThrow();
    await expect(resetLegalPage({ page: "terms" })).rejects.toThrow();
    expect(await settingsRow()).toBeNull();
    expect(await prisma.auditEvent.count({ where: { action: { in: ["LEGAL_PAGE_UPDATED", "LEGAL_PAGE_RESET"] } , actorUserId: env.superAdmin.id } })).toBe(0);
    expect((await getTermsPage()).sections).toEqual(BASE_TERMS_SECTIONS);
  });

  it("rejects unsafe or invalid input without saving", async () => {
    for (const input of [
      { page: "terms", body: "## Terms\n\n[click](javascript:alert(1))" },
      { page: "terms", body: "[x](//evil.example)" },
      { page: "terms", body: "   " },
      { page: "terms", body: "Bell\u0007" },
      { page: "terms", body: "a".repeat(60_001) },
      { page: "terms", body: "a".repeat(500_000) },
      { page: "cookies", body: "## Cookies" },
      { page: "terms" },
      "not an object",
    ]) {
      await expect(saveLegalPage(input)).resolves.toMatchObject({ ok: false });
    }
    await expect(resetLegalPage({ page: "about" })).resolves.toMatchObject({ ok: false });
    expect(await settingsRow()).toBeNull();
  });

  it("saves the terms, refreshes this process's copy at once and audits without the text", async () => {
    expect((await getTermsPage()).sections).toEqual(BASE_TERMS_SECTIONS); // cached now
    await expect(saveLegalPage({ page: "terms", body: `\r\n${TERMS_BODY.replace(/\n/g, "\r\n")}\r\n` })).resolves.toEqual({ ok: true });

    const row = await settingsRow();
    expect(row!.termsBody).toBe(TERMS_BODY);
    expect(row!.termsUpdatedAt).toBeInstanceOf(Date);
    expect(row!.privacyPolicyBody).toBeNull();
    const page = await getTermsPage();
    expect(page.notice).toBeUndefined();
    expect(page.updated).toBe(formatLegalDate(row!.termsUpdatedAt!));
    expect(page.sections.map((section) => section.title)).toEqual([`Using this site ${suffix}`]);
    // The privacy page is untouched.
    expect((await getPrivacyPage()).sections).toEqual(BASE_PRIVACY_SECTIONS);

    const [audit] = await audits("LEGAL_PAGE_UPDATED");
    expect(audit).toMatchObject({ targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
    expect(audit!.metadata).toEqual({ page: "terms", length: TERMS_BODY.length, sections: 1, dateChanged: true });
    expect(JSON.stringify(audit!.metadata)).not.toContain(suffix);
  });

  it("keeps the date for a minor correction of a saved text", async () => {
    const before = (await settingsRow())!.termsUpdatedAt!;
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { termsUpdatedAt: new Date("2027-01-05T10:00:00Z") } });
    await expect(saveLegalPage({ page: "terms", body: `${TERMS_BODY}\n- Three`, keepDate: true })).resolves.toEqual({ ok: true });
    const row = await settingsRow();
    expect(row!.termsUpdatedAt).toEqual(new Date("2027-01-05T10:00:00Z"));
    expect((await getTermsPage()).updated).toBe("5 January 2027");
    expect(before).toBeInstanceOf(Date);
    expect((await audits("LEGAL_PAGE_UPDATED")).at(-1)!.metadata).toMatchObject({ dateChanged: false });
  });

  it("saves a privacy body that wins over the privacy settings", async () => {
    await expect(savePrivacySettings({ operatorName: "Riverside Events Trust", contactEmail: "privacy@riverside.example", childrenEnabled: false })).resolves.toEqual({ ok: true });
    expect(JSON.stringify((await getPrivacyPage()).sections)).toContain("Riverside Events Trust");

    // keepDate is ignored while no privacy body was saved: the first save dates the page.
    await expect(saveLegalPage({ page: "privacy", body: "## Our policy\n\nWe keep very little.", keepDate: true })).resolves.toEqual({ ok: true });
    const row = await settingsRow();
    expect(row!.privacyPolicyBodyUpdatedAt).toBeInstanceOf(Date);
    const page = await getPrivacyPage();
    expect(page.sections.map((section) => section.title)).toEqual(["Our policy"]);
    expect(JSON.stringify(page)).not.toContain("Riverside Events Trust");
    // The built-in policy with settings is still what the settings resolve to.
    expect(JSON.stringify((await getPrivacyPolicy()).sections)).toContain("Riverside Events Trust");
    // The terms are untouched.
    expect(row!.termsBody).toContain("- Three");
  });

  it("resets one page to its built-in text and date without touching the other", async () => {
    await expect(resetLegalPage({ page: "privacy" })).resolves.toEqual({ ok: true });
    const row = await settingsRow();
    expect(row).toMatchObject({ privacyPolicyBody: null, privacyPolicyBodyUpdatedAt: null, privacyOperatorName: "Riverside Events Trust" });
    expect(row!.termsBody).not.toBeNull();
    expect(JSON.stringify((await getPrivacyPage()).sections)).toContain("Riverside Events Trust");

    await expect(resetLegalPage({ page: "terms" })).resolves.toEqual({ ok: true });
    expect(await settingsRow()).toMatchObject({ termsBody: null, termsUpdatedAt: null });
    expect(await getTermsPage()).toMatchObject({ updated: BASE_TERMS_UPDATED, sections: BASE_TERMS_SECTIONS });
    expect((await audits("LEGAL_PAGE_RESET")).map((audit) => audit.metadata)).toEqual([{ page: "privacy" }, { page: "terms" }]);
  });
});
