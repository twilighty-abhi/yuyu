import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real database, permission checks (SUPER_ADMIN_EMAIL, MFA enrolment and the
// signed step-up cookie), actions, storage and resolver. Only the session,
// the cookie jar, Next's navigation throws and the action limiter are stubbed.
const env = vi.hoisted(() => {
  process.env.AUTH_SECRET ||= "integration-test-only-auth-secret-0123456789";
  // Store the logo in the database provider: CI sets S3_* for the build, with no bucket behind it.
  delete process.env.S3_BUCKET;
  delete process.env.S3_REGION;
  // The step-up proof is bound to the sign-in time of the session (lib/superAdminMfa.ts).
  return { userId: null as string | null, cookies: new Map<string, string>(), signedInAt: 1_800_000_000_000 };
});

class NotFoundError extends Error {}
class RedirectError extends Error {}

vi.mock("@/lib/auth", () => ({ auth: async () => (env.userId ? { user: { id: env.userId }, authenticatedAt: env.signedInAt } : null) }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (env.cookies.has(name) ? { name, value: env.cookies.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new NotFoundError("not found"); },
  redirect: (path: string) => { throw new RedirectError(path); },
}));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { createSuperAdminMfaProof, SUPER_ADMIN_MFA_COOKIE } from "@/lib/superAdminMfa";
import { DEFAULT_INSTANCE_BRANDING } from "@/lib/instanceBranding";
import { getInstanceBranding, getInstanceHomePath, invalidateInstanceBranding } from "@/lib/instanceBrandingSettings";
import { loadInstanceLogoPng } from "@/lib/instanceLogoImage";
import { removeInstanceLogo, saveInstanceBranding, uploadInstanceLogo } from "@/app/actions/instance-branding";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const adminEmail = `branding-admin-${suffix}@example.test`;
const ids = { admin: "", other: "" };
const settingsRow = () => prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID } });
const audits = (action: string) => prisma.auditEvent.findMany({ where: { action, actorUserId: { in: Object.values(ids) } }, orderBy: { createdAt: "asc" } });
const originalSuperAdmin = process.env.SUPER_ADMIN_EMAIL;

function signInAs(userId: string, stepUp: boolean) {
  env.userId = userId;
  env.cookies.clear();
  if (stepUp) env.cookies.set(SUPER_ADMIN_MFA_COOKIE, createSuperAdminMfaProof(userId, 0, env.signedInAt));
}

async function logoForm() {
  const png = await sharp({ create: { width: 400, height: 100, channels: 4, background: { r: 15, g: 118, b: 110, alpha: 1 } } }).png().toBuffer();
  const form = new FormData();
  form.set("file", new File([new Uint8Array(png)], "logo.png", { type: "image/png" }));
  return form;
}

beforeAll(async () => {
  process.env.SUPER_ADMIN_EMAIL = adminEmail;
  const now = new Date();
  const admin = await prisma.user.create({ data: { email: adminEmail, name: "Branding admin", emailVerified: now, mfaEnabledAt: now } });
  const other = await prisma.user.create({ data: { email: `branding-other-${suffix}@example.test`, name: "Organiser", emailVerified: now, mfaEnabledAt: now } });
  ids.admin = admin.id;
  ids.other = other.id;
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
});

beforeEach(() => invalidateInstanceBranding());

afterAll(async () => {
  if (originalSuperAdmin === undefined) delete process.env.SUPER_ADMIN_EMAIL;
  else process.env.SUPER_ADMIN_EMAIL = originalSuperAdmin;
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  await prisma.asset.deleteMany({ where: { key: { startsWith: "instance/instance-logos/" } } });
  await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: [ids.admin, ids.other] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ids.admin, ids.other] } } });
  invalidateInstanceBranding();
});

describe("instance branding super-admin actions", () => {
  it("refuses a signed-out visitor, a non-super-admin and a super-admin without the step-up, changing nothing", async () => {
    env.userId = null;
    env.cookies.clear();
    await expect(saveInstanceBranding({ name: "Example Events", homePath: "/example-org" })).rejects.toBeInstanceOf(RedirectError);

    signInAs(ids.other, true);
    await expect(saveInstanceBranding({ name: "Example Events", homePath: "/example-org" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(uploadInstanceLogo(await logoForm())).rejects.toBeInstanceOf(NotFoundError);
    await expect(removeInstanceLogo()).rejects.toBeInstanceOf(NotFoundError);

    signInAs(ids.admin, false);
    await expect(saveInstanceBranding({ name: "Example Events", homePath: "/example-org" })).rejects.toThrow("/super-admin-mfa");
    await expect(uploadInstanceLogo(await logoForm())).rejects.toThrow("/super-admin-mfa");

    // A step-up proof for another session version (e.g. after sign-out everywhere) is not enough.
    env.cookies.set(SUPER_ADMIN_MFA_COOKIE, createSuperAdminMfaProof(ids.admin, 1, env.signedInAt));
    await expect(saveInstanceBranding({ name: "Example Events", homePath: "/example-org" })).rejects.toThrow("/super-admin-mfa");

    expect(await settingsRow()).toBeNull();
    expect(await audits("INSTANCE_BRANDING_UPDATED")).toHaveLength(0);
    expect(await prisma.asset.count({ where: { key: { startsWith: "instance/instance-logos/" } } })).toBe(0);
  });

  it("saves the name and home path, refreshes this process's copy, and audits without the values", async () => {
    signInAs(ids.admin, true);
    expect(await getInstanceBranding()).toEqual(DEFAULT_INSTANCE_BRANDING);
    await expect(saveInstanceBranding({ name: "  Example Events  ", homePath: " /example-org " })).resolves.toEqual({ ok: true });

    expect(await settingsRow()).toMatchObject({ instanceName: "Example Events", instanceHomePath: "/example-org", instanceLogoKey: null });
    expect(await getInstanceBranding()).toMatchObject({ name: "Example Events", customName: true, homePath: "/example-org" });
    expect(await getInstanceHomePath()).toBe("/example-org");

    const [audit] = await audits("INSTANCE_BRANDING_UPDATED");
    expect(audit).toMatchObject({ actorUserId: ids.admin, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
    expect(audit!.metadata).toEqual({ customName: true, homePathSet: true });
    expect(JSON.stringify(audit!.metadata)).not.toContain("example");
  });

  it.each(["//example.com", "https://example.com", "/\\example.com", "/%2F/example.com", "/", "javascript:alert(1)"])(
    "refuses the home path %s without changing the saved settings",
    async (homePath) => {
      signInAs(ids.admin, true);
      await expect(saveInstanceBranding({ name: "Other", homePath })).resolves.toMatchObject({ ok: false });
      expect(await settingsRow()).toMatchObject({ instanceName: "Example Events", instanceHomePath: "/example-org" });
    },
  );

  it("refuses a name with line breaks", async () => {
    signInAs(ids.admin, true);
    await expect(saveInstanceBranding({ name: "Example\nEvents" })).resolves.toMatchObject({ ok: false });
    expect(await settingsRow()).toMatchObject({ instanceName: "Example Events" });
  });

  it("uploads a re-encoded WebP logo, serves it as PNG, and removes it", async () => {
    signInAs(ids.admin, true);
    await expect(uploadInstanceLogo(await logoForm())).resolves.toEqual({ ok: true });
    const row = await settingsRow();
    expect(row?.instanceLogoKey).toMatch(/^instance\/instance-logos\/[0-9a-f-]{36}\.webp$/);
    const asset = await prisma.asset.findUnique({ where: { key: row!.instanceLogoKey! } });
    expect(asset).toMatchObject({ contentType: "image/webp", organisationId: null });

    const branding = await getInstanceBranding();
    expect(branding.logo?.src).toBe(`/api/uploads/${row!.instanceLogoKey}`);
    const id = row!.instanceLogoKey!.slice("instance/instance-logos/".length, -".webp".length);
    const png = await loadInstanceLogoPng(id);
    expect(png).toMatchObject({ width: 400, height: 100 });
    expect(png!.body.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(await audits("INSTANCE_LOGO_UPLOADED")).toHaveLength(1);

    await expect(removeInstanceLogo()).resolves.toEqual({ ok: true });
    expect((await settingsRow())?.instanceLogoKey).toBeNull();
    expect((await getInstanceBranding()).logo).toBeNull();
    expect(await audits("INSTANCE_LOGO_REMOVED")).toHaveLength(1);
  });

  it("refuses a file that is not an image", async () => {
    signInAs(ids.admin, true);
    const form = new FormData();
    form.set("file", new File([new TextEncoder().encode("<svg onload=alert(1)>")], "logo.svg", { type: "image/svg+xml" }));
    await expect(uploadInstanceLogo(form)).resolves.toMatchObject({ ok: false });
    expect((await settingsRow())?.instanceLogoKey).toBeNull();
  });

  it("clears everything back to Yuyu's branding with blank fields", async () => {
    signInAs(ids.admin, true);
    await expect(saveInstanceBranding({ name: "", homePath: "" })).resolves.toEqual({ ok: true });
    expect(await settingsRow()).toMatchObject({ instanceName: null, instanceHomePath: null });
    expect(await getInstanceBranding()).toEqual(DEFAULT_INSTANCE_BRANDING);
    expect(await getInstanceHomePath()).toBeNull();
    expect((await audits("INSTANCE_BRANDING_UPDATED")).at(-1)!.metadata).toEqual({ customName: false, homePathSet: false });
  });
});
