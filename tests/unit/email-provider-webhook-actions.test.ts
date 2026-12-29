import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Super admin → Email → Provider webhooks (docs/EMAIL_BOUNCES.md). Each
 * action needs the fresh super-admin step-up before anything else, is rate
 * limited and validated, encrypts secrets, and audits the provider only:
 * never the secret.
 */

const mocks = vi.hoisted(() => ({
  requireSuperAdminMfa: vi.fn(),
  rateLimit: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: mocks.requireSuperAdminMfa }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/db", () => ({ prisma: { emailProviderWebhook: { upsert: mocks.upsert, deleteMany: mocks.deleteMany } } }));

import crypto from "node:crypto";
import { removeEmailProviderWebhook, saveEmailProviderWebhook } from "@/app/actions/email-provider-webhooks";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";

const SECRET = "a-long-random-webhook-secret-0123456789";

beforeAll(() => vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 4).toString("base64")));
afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSuperAdminMfa.mockResolvedValue({ user: { id: "admin_1" } });
  mocks.rateLimit.mockResolvedValue(false);
  mocks.audit.mockResolvedValue({});
  mocks.upsert.mockResolvedValue({});
  mocks.deleteMany.mockResolvedValue({ count: 1 });
});

describe("saveEmailProviderWebhook", () => {
  it("checks the step-up before anything else", async () => {
    mocks.requireSuperAdminMfa.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(saveEmailProviderWebhook({ provider: "POSTMARK", value: SECRET })).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("is rate limited", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(saveEmailProviderWebhook({ provider: "POSTMARK", value: SECRET })).resolves.toEqual({ ok: false, error: expect.stringContaining("Too many") });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("encrypts a secret, never audits it, and stores no public value", async () => {
    await expect(saveEmailProviderWebhook({ provider: "POSTMARK", value: `  ${SECRET}  ` })).resolves.toEqual({ ok: true });
    const data = mocks.upsert.mock.calls[0]![0].create;
    expect(data).toMatchObject({ provider: "POSTMARK", publicValue: null });
    expect(data.secretEncrypted).not.toContain(SECRET);
    expect(decryptInstanceConfigSecret(data.secretEncrypted, "emailProviderWebhookSecret:POSTMARK")).toBe(SECRET);
    // Bound to its provider: it does not read as another provider's secret.
    expect(() => decryptInstanceConfigSecret(data.secretEncrypted, "emailProviderWebhookSecret:BREVO")).toThrow();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EMAIL_PROVIDER_WEBHOOK_SAVED", targetId: "POSTMARK", metadata: { provider: "POSTMARK" } }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(SECRET);
    expect(mocks.revalidate).toHaveBeenCalledWith("/super-admin/email");
  });

  it("stores the SES topic and SendGrid key as public values, normalising the key", async () => {
    await expect(saveEmailProviderWebhook({ provider: "SES", value: "arn:aws:sns:eu-west-1:123456789012:yuyu-email-events" })).resolves.toEqual({ ok: true });
    expect(mocks.upsert.mock.calls[0]![0].create).toEqual({ provider: "SES", publicValue: "arn:aws:sns:eu-west-1:123456789012:yuyu-email-events", secretEncrypted: null });
    const { publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    await expect(saveEmailProviderWebhook({ provider: "SENDGRID", value: publicKey.export({ format: "pem", type: "spki" }).toString() })).resolves.toEqual({ ok: true });
    expect(mocks.upsert.mock.calls[1]![0].create.publicValue).toBe(publicKey.export({ format: "der", type: "spki" }).toString("base64"));
  });

  it("refuses weak secrets, malformed topics and keys, and unknown providers", async () => {
    for (const input of [
      { provider: "POSTMARK", value: "short" },
      { provider: "BREVO", value: "has spaces in it which are not url safe" },
      { provider: "MAILGUN", value: "tiny" },
      { provider: "SES", value: "arn:aws:sqs:eu-west-1:123456789012:queue" },
      { provider: "SENDGRID", value: "not a key" },
      { provider: "OTHER", value: SECRET },
      { provider: "POSTMARK" },
      { provider: "POSTMARK", value: SECRET, extra: true },
    ]) {
      expect(await saveEmailProviderWebhook(input)).toMatchObject({ ok: false });
    }
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("needs email keys on the server", async () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", "");
    try {
      await expect(saveEmailProviderWebhook({ provider: "POSTMARK", value: SECRET })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("MFA_ENCRYPTION_KEY") });
    } finally {
      vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 4).toString("base64"));
    }
  });
});

describe("removeEmailProviderWebhook", () => {
  it("turns a webhook off and audits it once", async () => {
    await expect(removeEmailProviderWebhook({ provider: "MAILGUN" })).resolves.toEqual({ ok: true });
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { provider: "MAILGUN" } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EMAIL_PROVIDER_WEBHOOK_REMOVED", targetId: "MAILGUN" }));
    mocks.deleteMany.mockResolvedValue({ count: 0 });
    mocks.audit.mockClear();
    await expect(removeEmailProviderWebhook({ provider: "MAILGUN" })).resolves.toEqual({ ok: true });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("checks the step-up first and validates the provider", async () => {
    mocks.requireSuperAdminMfa.mockRejectedValueOnce(new Error("NEXT_REDIRECT"));
    await expect(removeEmailProviderWebhook({ provider: "MAILGUN" })).rejects.toThrow("NEXT_REDIRECT");
    expect(await removeEmailProviderWebhook({ provider: "nope" })).toMatchObject({ ok: false });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });
});
