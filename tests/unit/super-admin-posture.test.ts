import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
  requireSuperAdmin: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { user: { findMany: mocks.findMany, findUnique: mocks.findUnique } } }));
vi.mock("@/lib/permissions", () => ({ requireSuperAdmin: mocks.requireSuperAdmin }));
vi.mock("@/app/actions/super-admin-mfa", () => ({ verifySuperAdminMfa: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));

import { getSuperAdminAuthenticatorState, warnIfSuperAdminHasNoAuthenticator } from "@/lib/superAdminPosture";
import SuperAdminMfaPage from "@/app/super-admin-mfa/page";
import { SuperAdminMfaPrompt } from "@/components/super-admin/SuperAdminMfaPrompt";

const ADDRESS = "Owner@Example.test";
const saved = { email: process.env.SUPER_ADMIN_EMAIL, nodeEnv: process.env.NODE_ENV };
const env = process.env as Record<string, string | undefined>;

beforeEach(() => {
  vi.clearAllMocks();
  env.SUPER_ADMIN_EMAIL = ADDRESS;
});

afterEach(() => {
  for (const [name, value] of [["SUPER_ADMIN_EMAIL", saved.email], ["NODE_ENV", saved.nodeEnv]] as const) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  vi.restoreAllMocks();
});

describe("super-admin authenticator posture", () => {
  it("reports whether the SUPER_ADMIN_EMAIL account has an authenticator", async () => {
    mocks.findMany.mockResolvedValue([{ mfaEnabledAt: null }]);
    await expect(getSuperAdminAuthenticatorState()).resolves.toBe("missing");
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { email: { equals: ADDRESS, mode: "insensitive" } }, select: { mfaEnabledAt: true } }));

    mocks.findMany.mockResolvedValue([{ mfaEnabledAt: new Date() }]);
    await expect(getSuperAdminAuthenticatorState()).resolves.toBe("enrolled");

    mocks.findMany.mockResolvedValue([]);
    await expect(getSuperAdminAuthenticatorState()).resolves.toBe("no-account");
  });

  it("does not query when no super-admin is configured", async () => {
    env.SUPER_ADMIN_EMAIL = "  ";
    await expect(getSuperAdminAuthenticatorState()).resolves.toBe("not-configured");
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("warns once per production start while the authenticator is missing, without the address", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    env.NODE_ENV = "production";

    mocks.findMany.mockResolvedValue([{ mfaEnabledAt: null }]);
    await warnIfSuperAdminHasNoAuthenticator();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/^\[security\] The SUPER_ADMIN_EMAIL account has no authenticator/);

    mocks.findMany.mockResolvedValue([]);
    await warnIfSuperAdminHasNoAuthenticator();
    expect(warn.mock.calls[1]![0]).toMatch(/^\[security\] No account exists yet for SUPER_ADMIN_EMAIL/);
    expect(JSON.stringify(warn.mock.calls).toLowerCase()).not.toContain("owner@");
  });

  it("stays silent when enrolled, outside production, and when the database is unreachable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    env.NODE_ENV = "production";
    mocks.findMany.mockResolvedValue([{ mfaEnabledAt: new Date() }]);
    await warnIfSuperAdminHasNoAuthenticator();
    mocks.findMany.mockRejectedValue(new Error("connection refused"));
    await expect(warnIfSuperAdminHasNoAuthenticator()).resolves.toBeUndefined();

    env.NODE_ENV = "test";
    mocks.findMany.mockResolvedValue([{ mfaEnabledAt: null }]);
    await warnIfSuperAdminHasNoAuthenticator();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("/super-admin-mfa step-up page", () => {
  const render = async () => renderToStaticMarkup((await SuperAdminMfaPage()) as ReactElement);

  beforeEach(() => {
    mocks.requireSuperAdmin.mockResolvedValue({ user: { id: "admin_1", email: ADDRESS } });
  });

  it("warns that the account is unprotected and links to enrolment when it has no authenticator", async () => {
    mocks.findUnique.mockResolvedValue({ mfaEnabledAt: null });
    const html = await render();
    expect(mocks.requireSuperAdmin).toHaveBeenCalled();
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { id: "admin_1" }, select: { mfaEnabledAt: true } });
    expect(html).toContain("Set up an authenticator first");
    expect(html).toContain("anyone who can sign in to this account can add their own");
    expect(html).toContain('role="alert"');
    expect(html).toContain('href="/account/security"');
    expect(html).not.toContain("Six-digit authenticator code");
  });

  it("asks for a code when the account has an authenticator", async () => {
    mocks.findUnique.mockResolvedValue({ mfaEnabledAt: new Date() });
    const html = await render();
    expect(html).toContain("Six-digit authenticator code");
    expect(html).not.toContain("Set up an authenticator first");
    expect(renderToStaticMarkup(createElement(SuperAdminMfaPrompt))).toContain("Six-digit authenticator code");
  });
});
