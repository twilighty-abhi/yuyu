import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Super admin → Email: bounce and complaint actions (docs/EMAIL_BOUNCES.md).
 * Each needs the fresh super-admin step-up before anything else, is rate
 * limited and validated, and audits without the address or its key. The
 * database behaviour is in tests/integration/email-bounces.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  requireSuperAdminMfa: vi.fn(),
  rateLimit: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  lookup: vi.fn(),
  addManual: vi.fn(),
  remove: vi.fn(),
  settingUpsert: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: mocks.requireSuperAdminMfa }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/db", () => ({ prisma: { instanceSetting: { upsert: mocks.settingUpsert } } }));
vi.mock("@/lib/email/suppressions", () => ({ lookupAddress: mocks.lookup }));
vi.mock("@/lib/core/emailSuppressions", () => ({ addManualSuppression: mocks.addManual, removeSuppression: mocks.remove }));

import { lookupEmailSuppressions, removeEmailSuppression, saveEmailAlertThresholds, suppressEmailAddress } from "@/app/actions/email-suppressions";

const ADDRESS = "Guest@Example.test";

beforeAll(() => {
  vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSuperAdminMfa.mockResolvedValue({ user: { id: "admin_1" } });
  mocks.rateLimit.mockResolvedValue(false);
  mocks.audit.mockResolvedValue({});
  mocks.lookup.mockResolvedValue({
    recentSoftBounces: 1,
    suppressions: [{ id: "sup_1", reason: "HARD_BOUNCE", source: "SMTP", organisation: null, createdAt: new Date("2030-01-01T00:00:00Z"), updatedAt: new Date("2030-01-02T00:00:00Z"), expiresAt: null, active: true }],
  });
  mocks.addManual.mockResolvedValue({ id: "sup_2", created: true });
  mocks.remove.mockResolvedValue({ reason: "HARD_BOUNCE" });
  mocks.settingUpsert.mockResolvedValue({});
});

/** Nothing an audit row holds may contain the address. */
function expectAuditWithoutAddress() {
  const recorded = JSON.stringify(mocks.audit.mock.calls).toLowerCase();
  expect(recorded).not.toContain(ADDRESS.toLowerCase());
  expect(recorded).not.toContain("example.test");
}

describe("super-admin email suppression actions", () => {
  it("require the super-admin step-up before reading or changing anything", async () => {
    mocks.requireSuperAdminMfa.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(lookupEmailSuppressions({ address: ADDRESS })).rejects.toThrow("NEXT_REDIRECT");
    await expect(removeEmailSuppression({ id: "sup_1" })).rejects.toThrow("NEXT_REDIRECT");
    await expect(suppressEmailAddress({ address: ADDRESS })).rejects.toThrow("NEXT_REDIRECT");
    await expect(saveEmailAlertThresholds({ bounceBasisPoints: 500, complaintBasisPoints: 30 })).rejects.toThrow("NEXT_REDIRECT");
    for (const mock of [mocks.lookup, mocks.remove, mocks.addManual, mocks.settingUpsert, mocks.audit, mocks.rateLimit]) expect(mock).not.toHaveBeenCalled();
  });

  it("are rate limited per super-admin", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(lookupEmailSuppressions({ address: ADDRESS })).resolves.toEqual({ ok: false, error: "Too many requests. Try again shortly." });
    await expect(removeEmailSuppression({ id: "sup_1" })).resolves.toMatchObject({ ok: false });
    expect(mocks.rateLimit).toHaveBeenCalledWith("action", "admin_1");
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("look up a typed address and audit only how many rows were found", async () => {
    const result = await lookupEmailSuppressions({ address: ` ${ADDRESS} ` });
    expect(result).toEqual({
      ok: true,
      data: {
        recentSoftBounces: 1,
        suppressions: [{ id: "sup_1", reason: "HARD_BOUNCE", source: "SMTP", organisationName: null, createdAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-02T00:00:00.000Z", expiresAt: null, active: true }],
      },
    });
    expect(mocks.lookup).toHaveBeenCalledWith(expect.anything(), ADDRESS);
    expect(mocks.audit).toHaveBeenCalledWith({ action: "EMAIL_SUPPRESSION_LOOKED_UP", actorUserId: "admin_1", metadata: { found: 1 } });
    expectAuditWithoutAddress();
  });

  it("refuse anything that is not one email address", async () => {
    for (const input of [{ address: "not an address" }, { address: "" }, { address: `${"a".repeat(320)}@example.test` }, { address: ADDRESS, extra: true }, null, "x"]) {
      await expect(lookupEmailSuppressions(input)).resolves.toMatchObject({ ok: false });
      await expect(suppressEmailAddress(input)).resolves.toMatchObject({ ok: false });
    }
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.addManual).not.toHaveBeenCalled();
  });

  it("explain that bounce handling needs the email key material", async () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", "");
    await expect(lookupEmailSuppressions({ address: ADDRESS })).resolves.toEqual({ ok: false, error: "Bounce handling needs MFA_ENCRYPTION_KEY on this server." });
    vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
  });

  it("remove a suppression and audit its id and reason", async () => {
    await expect(removeEmailSuppression({ id: "sup_1" })).resolves.toEqual({ ok: true });
    expect(mocks.remove).toHaveBeenCalledWith("sup_1");
    expect(mocks.audit).toHaveBeenCalledWith({ action: "EMAIL_SUPPRESSION_REMOVED", actorUserId: "admin_1", targetType: "EmailSuppression", targetId: "sup_1", metadata: { reason: "HARD_BOUNCE" } });
    expect(mocks.revalidate).toHaveBeenCalledWith("/super-admin/email");
  });

  it("say so when the suppression was already gone, without an audit row", async () => {
    mocks.remove.mockResolvedValue(null);
    await expect(removeEmailSuppression({ id: "sup_1" })).resolves.toEqual({ ok: false, error: "That suppression was already removed." });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("suppress a typed address by its key, auditing a new suppression only", async () => {
    await expect(suppressEmailAddress({ address: ADDRESS })).resolves.toEqual({ ok: true, data: { created: true } });
    expect(mocks.addManual).toHaveBeenCalledWith(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    expect(mocks.audit).toHaveBeenCalledWith({ action: "EMAIL_SUPPRESSION_ADDED", actorUserId: "admin_1", targetType: "EmailSuppression", targetId: "sup_2", metadata: { reason: "MANUAL" } });
    expectAuditWithoutAddress();

    mocks.audit.mockClear();
    mocks.addManual.mockResolvedValue({ id: "sup_2", created: false });
    await expect(suppressEmailAddress({ address: ADDRESS })).resolves.toEqual({ ok: true, data: { created: false } });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("save the alert thresholds in basis points, null meaning the default", async () => {
    await expect(saveEmailAlertThresholds({ bounceBasisPoints: 250, complaintBasisPoints: null })).resolves.toEqual({ ok: true });
    expect(mocks.settingUpsert).toHaveBeenCalledWith({
      where: { id: "global" },
      create: { id: "global", bounceAlertBasisPoints: 250, complaintAlertBasisPoints: null },
      update: { bounceAlertBasisPoints: 250, complaintAlertBasisPoints: null },
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EMAIL_ALERT_THRESHOLDS_UPDATED", metadata: { bounceAlertBasisPoints: 250, complaintAlertBasisPoints: null } }));
    for (const input of [{ bounceBasisPoints: 0, complaintBasisPoints: 30 }, { bounceBasisPoints: 10_001, complaintBasisPoints: 30 }, { bounceBasisPoints: 2.5, complaintBasisPoints: 30 }, { bounceBasisPoints: "500", complaintBasisPoints: 30 }, {}]) {
      await expect(saveEmailAlertThresholds(input)).resolves.toMatchObject({ ok: false });
    }
  });
});
