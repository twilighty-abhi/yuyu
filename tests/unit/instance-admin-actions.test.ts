import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSuperAdminMfa: vi.fn(),
  rateLimit: vi.fn(),
  findSetting: vi.fn(),
  upsertSetting: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  deliver: vi.fn(),
  tokenDelete: vi.fn(),
  requeueFailed: vi.fn(),
  getTransport: vi.fn(),
  sendMail: vi.fn(),
  closeTransport: vi.fn(),
  reportOpsAlert: vi.fn(),
  bounceEnvelope: vi.fn(),
  clearRefusal: vi.fn(),
  postWebhook: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: mocks.requireSuperAdminMfa }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/db", () => ({ prisma: {
  instanceSetting: { findUnique: mocks.findSetting, upsert: mocks.upsertSetting },
  verificationToken: { deleteMany: mocks.tokenDelete },
} }));
vi.mock("@/lib/outbox", () => ({ requeueFailedOutboxMessages: mocks.requeueFailed }));
vi.mock("@/lib/instanceConfigSecrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instanceConfigSecrets")>()),
  encryptInstanceConfigSecret: mocks.encrypt, decryptInstanceConfigSecret: mocks.decrypt,
}));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/outboxWorker", () => ({ drainOutbox: mocks.deliver }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/email/transporter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/transporter")>()),
  getEmailTransport: mocks.getTransport,
  bounceTestEnvelope: mocks.bounceEnvelope,
  clearVerpSenderRefusal: mocks.clearRefusal,
}));
vi.mock("@/lib/opsWebhookTransport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/opsWebhookTransport")>()),
  postOpsWebhook: mocks.postWebhook,
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/opsAlerts")>()),
  reportOpsAlert: mocks.reportOpsAlert,
}));

import { resetHostingCreditSettings, saveHostingCreditSettings, saveInstanceServiceSettings, saveOpsWebhookSettings, sendInstanceTestEmail, sendOpsWebhookTest } from "@/app/actions/instance-settings";
import { EmailTransportUnavailableError } from "@/lib/email/transporter";
import { InstanceSecretUnreadableError } from "@/lib/instanceConfigSecrets";
import {
  deliverInstanceOutbox,
  purgeExpiredVerificationTokens,
  recordBackupRestoreVerification,
  retryFailedOutboxMessages,
} from "@/app/actions/instance";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSuperAdminMfa.mockResolvedValue({ user: { id: "admin_1", email: "operator@example.test" } });
  mocks.sendMail.mockResolvedValue({ accepted: ["operator@example.test"], rejected: [] });
  mocks.getTransport.mockResolvedValue({ from: "Yuyu <noreply@example.test>", source: "database", transporter: { sendMail: mocks.sendMail, close: mocks.closeTransport } });
  mocks.rateLimit.mockResolvedValue(false);
  mocks.bounceEnvelope.mockResolvedValue(null);
  mocks.findSetting.mockResolvedValue(null);
  mocks.encrypt.mockImplementation((value: string) => `encrypted:${value}`);
  mocks.deliver.mockResolvedValue({ sent: 1, failed: 0 });
  mocks.tokenDelete.mockResolvedValue({ count: 2 });
  mocks.requeueFailed.mockResolvedValue(3);
});

describe("super-admin instance mutations", () => {
  it("requires the action-level fresh MFA gate for every maintenance mutation", async () => {
    await deliverInstanceOutbox();
    await purgeExpiredVerificationTokens();
    await retryFailedOutboxMessages();
    await recordBackupRestoreVerification();

    expect(mocks.requireSuperAdminMfa).toHaveBeenCalledTimes(4);
    expect(mocks.rateLimit).toHaveBeenCalledTimes(4);
  });

  it("requeues failed email from the last 7 days and audits only the count", async () => {
    const before = Date.now();
    await expect(retryFailedOutboxMessages()).resolves.toEqual({ ok: true, data: { retried: 3 } });
    const since = mocks.requeueFailed.mock.calls[0]?.[0] as Date;
    expect(before - since.getTime()).toBeGreaterThanOrEqual(7 * 24 * 60 * 60_000 - 1_000);
    expect(before - since.getTime()).toBeLessThanOrEqual(7 * 24 * 60 * 60_000 + 1_000);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "FAILED_OUTBOX_MESSAGES_REQUEUED", metadata: { retried: 3 } }));
  });

  it("never passes plaintext form secrets or unknown secret fields to Prisma", async () => {
    await expect(saveInstanceServiceSettings({
      emailFrom: "sender@example.test",
      smtpHost: "smtp.example.test",
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: "sender@example.test",
      smtpPassword: "smtp-plaintext",
      smtpAllowUnauthenticated: false,
      googleClientId: "google-client",
      googleClientSecret: "google-plaintext",
    })).resolves.toEqual({ ok: true });

    const call = mocks.upsertSetting.mock.calls[0]?.[0];
    expect(call.create).not.toHaveProperty("smtpPassword");
    expect(call.create).not.toHaveProperty("googleClientSecret");
    expect(call.update).not.toHaveProperty("smtpPassword");
    expect(call.update).not.toHaveProperty("googleClientSecret");
    expect(call.create.smtpPasswordEncrypted).toBe("encrypted:smtp-plaintext");
    expect(call.create.googleClientSecretEncrypted).toBe("encrypted:google-plaintext");
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { smtpConfigured: true, smtpPasswordChanged: true, smtpServerChanged: true, googleSsoConfigured: true, googleSecretChanged: true, googleClientIdChanged: true, backupConfigured: false, emailSendRatePerMinute: null },
    }));
    expect(call.update.emailSendRatePerMinute).toBeNull();
  });

  it("saves the outbox sending rate within 1 to 600 emails a minute", async () => {
    const base = { smtpSecure: false, smtpAllowUnauthenticated: false };
    await expect(saveInstanceServiceSettings({ ...base, emailSendRatePerMinute: "240" })).resolves.toEqual({ ok: true });
    const saved = mocks.upsertSetting.mock.calls.at(-1)?.[0];
    expect(saved.update.emailSendRatePerMinute).toBe(240);
    expect(saved.create.emailSendRatePerMinute).toBe(240);
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ emailSendRatePerMinute: 240 }) }));
    const calls = mocks.upsertSetting.mock.calls.length;
    for (const bad of ["0", "601", "2.5", "lots"]) {
      const result = await saveInstanceServiceSettings({ ...base, emailSendRatePerMinute: bad });
      expect(result.ok).toBe(false);
    }
    expect(mocks.upsertSetting.mock.calls.length).toBe(calls);
  });

  it("rate limits before invoking an operational mutation", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(deliverInstanceOutbox()).resolves.toEqual({
      ok: false,
      error: "Too many requests. Try again shortly.",
    });
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});

describe("super-admin alert webhook settings", () => {
  const url = "https://chat.example.test/hooks/secret-hook-key";

  it("encrypts the webhook URL and keeps it out of audit metadata", async () => {
    await expect(saveOpsWebhookSettings({ enabled: true, includeWarnings: false, url })).resolves.toEqual({ ok: true });

    expect(mocks.requireSuperAdminMfa).toHaveBeenCalled();
    const upsert = mocks.upsertSetting.mock.calls[0]![0];
    expect(upsert.create).toMatchObject({ opsWebhookEnabled: true, opsWebhookIncludeWarnings: false, opsWebhookUrlEncrypted: `encrypted:${url}` });
    expect(mocks.encrypt).toHaveBeenCalledWith(url, "opsWebhookUrl");
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret-hook-key");
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "OPS_WEBHOOK_SETTINGS_UPDATED", metadata: expect.objectContaining({ urlChanged: true }) }));
  });

  it("rejects non-http(s) URLs and enabling without a URL", async () => {
    await expect(saveOpsWebhookSettings({ enabled: true, includeWarnings: true, url: "javascript:alert(1)" })).resolves.toMatchObject({ ok: false });
    await expect(saveOpsWebhookSettings({ enabled: true, includeWarnings: true })).resolves.toEqual({ ok: false, error: "Add a webhook URL before turning alerts on." });
    expect(mocks.upsertSetting).not.toHaveBeenCalled();
  });

  it("keeps the saved URL when left blank, and removing it turns alerts off", async () => {
    mocks.findSetting.mockResolvedValue({ opsWebhookUrlEncrypted: "encrypted:old" });
    await saveOpsWebhookSettings({ enabled: true, includeWarnings: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).not.toHaveProperty("opsWebhookUrlEncrypted");

    await saveOpsWebhookSettings({ enabled: false, includeWarnings: true, removeUrl: true });
    expect(mocks.upsertSetting.mock.calls[1]![0].update).toEqual({ opsWebhookEnabled: false, opsWebhookIncludeWarnings: true, opsWebhookUrlEncrypted: null });
  });

  it("sends a test message to the saved URL and reports HTTP failures without echoing the URL", async () => {
    mocks.postWebhook.mockResolvedValue({ ok: false, error: "The webhook responded with HTTP 404." });
    mocks.findSetting.mockResolvedValue({ opsWebhookUrlEncrypted: "encrypted:saved" });
    mocks.decrypt.mockReturnValue(url);
    const result = await sendOpsWebhookTest({});
    expect(mocks.postWebhook).toHaveBeenCalledWith(url, expect.stringContaining("Test alert"));
    expect(mocks.decrypt).toHaveBeenCalledWith("encrypted:saved", "opsWebhookUrl");
    expect(result).toEqual({ ok: false, error: "The webhook responded with HTTP 404." });
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret-hook-key");
  });

  it("refuses a private or internal webhook address when saving or testing, saying how an operator can allow it", async () => {
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "");
    vi.stubEnv("WEBHOOKS_ALLOW_PRIVATE_TARGETS", "");
    for (const internal of ["https://10.1.2.3/hooks/x", "https://169.254.169.254/latest/meta-data", "https://mattermost.internal/hooks/x"]) {
      const saved = await saveOpsWebhookSettings({ enabled: true, includeWarnings: true, url: internal });
      expect(saved).toEqual({ ok: false, error: expect.stringContaining("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS") });
      const tested = await sendOpsWebhookTest({ url: internal });
      expect(tested).toEqual({ ok: false, error: expect.stringContaining("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS") });
    }
    expect(mocks.upsertSetting).not.toHaveBeenCalled();
    expect(mocks.postWebhook).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

const smtpBase = { smtpSecure: false, smtpAllowUnauthenticated: false };

describe("instance service settings edge cases", () => {
  const savedHost = { smtpService: null, smtpHost: "smtp.example.test", smtpPort: 2525, smtpSecure: false, smtpUser: "user", smtpPasswordEncrypted: "encrypted:old", googleClientSecretEncrypted: null };
  const sameHost = { ...smtpBase, smtpService: "", smtpHost: "smtp.example.test", smtpPort: "2525", smtpUser: "user" };
  const reentry = { ok: false, error: expect.stringContaining("Enter the SMTP password again") };

  it("keeps the saved password when the field is blank and the destination is unchanged", async () => {
    mocks.findSetting.mockResolvedValue(savedHost);
    await expect(saveInstanceServiceSettings({ ...sameHost, smtpHost: "SMTP.example.test", emailFrom: "Events <events@example.test>" })).resolves.toEqual({ ok: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).not.toHaveProperty("smtpPasswordEncrypted");
  });

  it.each([
    ["host", { smtpHost: "smtp.other.test" }],
    ["port", { smtpPort: "465" }],
    ["default port", { smtpPort: "" }],
    ["username", { smtpUser: "other-user" }],
    ["service", { smtpService: "gmail", smtpHost: "", smtpPort: "" }],
  ])("asks for the password again when the %s changes and the field is blank", async (_name, change) => {
    mocks.findSetting.mockResolvedValue(savedHost);
    await expect(saveInstanceServiceSettings({ ...sameHost, ...change })).resolves.toEqual(reentry);
    await expect(saveInstanceServiceSettings({ ...sameHost, ...change, smtpAllowUnauthenticated: true })).resolves.toEqual(reentry);
    expect(mocks.upsertSetting).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("asks for the password again when a saved service is replaced, and when the default port follows the TLS mode", async () => {
    mocks.findSetting.mockResolvedValue({ ...savedHost, smtpService: "gmail", smtpHost: null, smtpPort: null });
    await expect(saveInstanceServiceSettings(sameHost)).resolves.toEqual(reentry);
    await expect(saveInstanceServiceSettings({ ...sameHost, smtpService: "ses", smtpHost: "", smtpPort: "" })).resolves.toEqual(reentry);

    mocks.findSetting.mockResolvedValue({ ...savedHost, smtpPort: null });
    await expect(saveInstanceServiceSettings({ ...sameHost, smtpPort: "", smtpSecure: true })).resolves.toEqual(reentry);
    await expect(saveInstanceServiceSettings({ ...sameHost, smtpPort: "587" })).resolves.toEqual({ ok: true });
    expect(mocks.upsertSetting).toHaveBeenCalledTimes(1);
  });

  it("switching from a service to a host clears the service and stores the re-entered password", async () => {
    mocks.findSetting.mockResolvedValue({ ...savedHost, smtpService: "gmail", smtpHost: null, smtpPort: null });
    await expect(saveInstanceServiceSettings({ ...sameHost, smtpPassword: "new-password" })).resolves.toEqual({ ok: true });
    const update = mocks.upsertSetting.mock.calls[0]![0].update;
    expect(update).toMatchObject({ smtpService: null, smtpHost: "smtp.example.test", smtpPort: 2525, smtpUser: "user", smtpPasswordEncrypted: "encrypted:new-password" });
  });

  it("switching to a service clears the host and port", async () => {
    mocks.findSetting.mockResolvedValue(savedHost);
    await saveInstanceServiceSettings({ ...smtpBase, smtpService: "gmail", smtpHost: "", smtpPort: "", smtpUser: "user", smtpPassword: "new-password" });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).toMatchObject({ smtpService: "gmail", smtpHost: null, smtpPort: null });
  });

  it("rejects a service and a host together", async () => {
    await expect(saveInstanceServiceSettings({ ...smtpBase, smtpService: "gmail", smtpHost: "smtp.example.test", smtpUser: "u", smtpPassword: "p" })).resolves.toMatchObject({ ok: false });
    expect(mocks.upsertSetting).not.toHaveBeenCalled();
  });

  it("clearing SMTP clears every stored SMTP field, including the password", async () => {
    mocks.findSetting.mockResolvedValue({ smtpPasswordEncrypted: "encrypted:old", googleClientSecretEncrypted: "encrypted:g" });
    await expect(saveInstanceServiceSettings({ smtpSecure: true, smtpAllowUnauthenticated: true, smtpService: "", smtpHost: "", smtpPort: "465", smtpUser: "left-over" })).resolves.toEqual({ ok: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).toMatchObject({
      smtpService: null, smtpHost: null, smtpPort: null, smtpSecure: false, smtpUser: null, smtpAllowUnauthenticated: false, smtpPasswordEncrypted: null,
    });
  });

  it("persists TLS and private relay flags", async () => {
    await saveInstanceServiceSettings({ smtpHost: "relay.internal", smtpSecure: true, smtpAllowUnauthenticated: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].create).toMatchObject({ smtpHost: "relay.internal", smtpSecure: true, smtpAllowUnauthenticated: true, smtpUser: null, smtpPasswordEncrypted: null });
  });

  it("validates the sender address", async () => {
    await expect(saveInstanceServiceSettings({ ...smtpBase, emailFrom: "not an address" })).resolves.toMatchObject({ ok: false });
    await expect(saveInstanceServiceSettings({ ...smtpBase, emailFrom: "Events <events@example.test>" })).resolves.toEqual({ ok: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].update.emailFrom).toBe("Events <events@example.test>");
  });

  it("clearing the Google client ID also clears the stored secret", async () => {
    mocks.findSetting.mockResolvedValue({ smtpPasswordEncrypted: null, googleClientSecretEncrypted: "encrypted:g" });
    await saveInstanceServiceSettings({ ...smtpBase, googleClientId: "" });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).toMatchObject({ googleClientId: null, googleClientSecretEncrypted: null });
  });

  it("rejects a Google secret without a client ID", async () => {
    await expect(saveInstanceServiceSettings({ ...smtpBase, googleClientSecret: "secret" })).resolves.toMatchObject({ ok: false });
    expect(mocks.upsertSetting).not.toHaveBeenCalled();
  });

  it("clears backup posture fields when they are emptied", async () => {
    await saveInstanceServiceSettings({ ...smtpBase, backupProvider: "", backupLastSuccessAt: "", backupRetentionDays: "" });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).toMatchObject({ backupProvider: null, backupLastSuccessAt: null, backupRetentionDays: null });
  });
});

describe("super-admin test email", () => {
  it("requires fresh MFA and is rate limited before touching SMTP", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(sendInstanceTestEmail()).resolves.toEqual({ ok: false, error: "Too many requests. Try again shortly." });
    expect(mocks.requireSuperAdminMfa).toHaveBeenCalled();
    expect(mocks.getTransport).not.toHaveBeenCalled();
  });

  it("sends to the super-admin's own address and audits without it", async () => {
    await expect(sendInstanceTestEmail()).resolves.toEqual({ ok: true, data: { bounceEnvelope: false } });
    expect(mocks.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "operator@example.test", from: "Yuyu <noreply@example.test>" }));
    expect(mocks.closeTransport).toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "INSTANCE_TEST_EMAIL_SENT", metadata: { delivered: true, source: "database", error: null, bounceEnvelope: false } }));
    expect(mocks.sendMail.mock.calls[0]![0]).not.toHaveProperty("envelope");
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("@");
    expect(mocks.reportOpsAlert).not.toHaveBeenCalled();
  });

  it("uses the bounce mailbox's VERP envelope sender while it is on, so a refusal shows up at once", async () => {
    const bounceAddress = { local: "bounces", domain: "mail.example.test" };
    const envelope = { from: "bounces+test0123456789abcdef0123.abcdefghijklm@mail.example.test", to: ["operator@example.test"] };
    mocks.bounceEnvelope.mockResolvedValue({ envelope, bounceAddress });
    await expect(sendInstanceTestEmail()).resolves.toEqual({ ok: true, data: { bounceEnvelope: true } });
    expect(mocks.bounceEnvelope).toHaveBeenCalledWith("operator@example.test");
    expect(mocks.sendMail).toHaveBeenCalledWith(expect.objectContaining({ envelope, from: "Yuyu <noreply@example.test>" }));
    expect(mocks.clearRefusal).toHaveBeenCalledWith(bounceAddress);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ delivered: true, bounceEnvelope: true }) }));

    vi.clearAllMocks();
    mocks.bounceEnvelope.mockResolvedValue({ envelope, bounceAddress });
    mocks.sendMail.mockRejectedValue(Object.assign(new Error("Mail command failed: 553 5.7.1 Sender address rejected: not owned by user"), { code: "EENVELOPE", command: "MAIL FROM", responseCode: 553 }));
    const result = await sendInstanceTestEmail();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("refused the bounce mailbox's envelope sender") });
    expect(JSON.stringify(result)).not.toContain("@");
    expect(mocks.clearRefusal).not.toHaveBeenCalled();
  });

  it("returns a UI-safe error and alerts on SMTP failure", async () => {
    mocks.sendMail.mockRejectedValue(Object.assign(new Error("Invalid login for operator@example.test at smtp.example.test"), { code: "EAUTH" }));
    const result = await sendInstanceTestEmail();
    expect(result).toEqual({ ok: false, error: "The SMTP server rejected the username or password. (Error (EAUTH))" });
    expect(JSON.stringify(result)).not.toContain("operator@");
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("@");
    expect(mocks.reportOpsAlert).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", source: "email" }));
    expect(JSON.stringify(mocks.reportOpsAlert.mock.calls)).not.toContain("@");
  });

  it("reports missing configuration", async () => {
    mocks.getTransport.mockRejectedValue(new EmailTransportUnavailableError());
    await expect(sendInstanceTestEmail()).resolves.toMatchObject({ ok: false, error: expect.stringContaining("not configured") });
  });

  it("explains an unreadable saved password", async () => {
    mocks.getTransport.mockRejectedValue(new InstanceSecretUnreadableError());
    await expect(sendInstanceTestEmail()).resolves.toMatchObject({ ok: false, error: expect.stringContaining("MFA_ENCRYPTION_KEY") });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ error: "InstanceSecretUnreadableError (ESECRETUNREADABLE)" }) }));
  });

  it("gives up after 15 seconds", async () => {
    vi.useFakeTimers();
    try {
      mocks.sendMail.mockReturnValue(new Promise(() => undefined));
      const pending = sendInstanceTestEmail();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toEqual({ ok: false, error: "The SMTP server did not respond within 15 seconds. (TimeoutError (ETIMEDOUT))" });
      expect(mocks.closeTransport).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("super-admin hosting credit settings", () => {
  const base = { enabled: true, name: "Example Cloud", url: "https://cloud.example.test/yuyu", description: "Hosted by our volunteers.", showLogo: false };

  it("saves plain text and a normalised https link, with boolean-only audit metadata", async () => {
    await expect(saveHostingCreditSettings({ ...base, url: "HTTPS://Cloud.example.test/yuyu" })).resolves.toEqual({ ok: true });
    expect(mocks.requireSuperAdminMfa).toHaveBeenCalled();
    const upsert = mocks.upsertSetting.mock.calls[0]![0];
    expect(upsert.update).toEqual({
      hostingCreditEnabled: true,
      hostingCreditName: "Example Cloud",
      hostingCreditUrl: "https://cloud.example.test/yuyu",
      hostingCreditDescription: "Hosted by our volunteers.",
      hostingCreditShowLogo: false,
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "HOSTING_CREDIT_UPDATED",
      metadata: { enabled: true, customName: true, customUrl: true, customDescription: true, showLogo: false },
    }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("cloud.example.test");
    expect(mocks.revalidate).toHaveBeenCalledWith("/", "layout");
  });

  it("stores blank fields and the default provider name as not set", async () => {
    await saveHostingCreditSettings({ enabled: false, name: "IdliStack", url: "", description: "  ", showLogo: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).toEqual({
      hostingCreditEnabled: false, hostingCreditName: null, hostingCreditUrl: null, hostingCreditDescription: null, hostingCreditShowLogo: true,
    });
  });

  it("rejects non-https links, multi-line text and over-long names before saving", async () => {
    for (const input of [
      { ...base, url: "http://cloud.example.test" },
      { ...base, url: "javascript:alert(1)" },
      { ...base, url: "/about" },
      { ...base, url: "https://user:pass@cloud.example.test/" },
      { ...base, name: "Line one\nLine two" },
      { ...base, description: "Line one\nLine two" },
      { ...base, name: "x".repeat(61) },
      { ...base, logoUrl: "https://images.example.test/logo.png", showLogo: "yes" },
    ]) {
      await expect(saveHostingCreditSettings(input)).resolves.toMatchObject({ ok: false });
    }
    expect(mocks.upsertSetting).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("resets to the built-in credit, gated and rate limited like other settings", async () => {
    await expect(resetHostingCreditSettings()).resolves.toEqual({ ok: true });
    expect(mocks.upsertSetting.mock.calls[0]![0].update).toEqual({
      hostingCreditEnabled: true, hostingCreditName: null, hostingCreditUrl: null, hostingCreditDescription: null, hostingCreditShowLogo: true,
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "HOSTING_CREDIT_RESET" }));

    mocks.rateLimit.mockResolvedValue(true);
    await expect(saveHostingCreditSettings(base)).resolves.toEqual({ ok: false, error: "Too many requests. Try again shortly." });
    await expect(resetHostingCreditSettings()).resolves.toEqual({ ok: false, error: "Too many requests. Try again shortly." });
    expect(mocks.upsertSetting).toHaveBeenCalledTimes(1);
  });
});
