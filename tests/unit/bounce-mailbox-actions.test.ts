import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Super admin → Email → Bounce mailbox (docs/EMAIL_BOUNCES.md, source 2).
 * Both actions need the fresh super-admin step-up before anything else, are
 * rate limited, validate their input and audit without the password; a check
 * answers with counts or a fixed message per error category, never the
 * server's text. Saving and polling on real PostgreSQL are in
 * tests/integration/email-bounce-mailbox.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  requireSuperAdminMfa: vi.fn(),
  rateLimit: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  save: vi.fn(),
  poll: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: mocks.requireSuperAdminMfa }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/core/bounceMailboxSettings", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/core/bounceMailboxSettings")>()), saveBounceMailboxSettings: mocks.save }));
vi.mock("@/lib/email/bounceMailbox", () => ({ pollBounceMailbox: mocks.poll }));

import { checkBounceMailboxNow, saveBounceMailboxSettings } from "@/app/actions/email-bounce-mailbox";

const SECRET = "imap-password-value";
const valid = { enabled: true, address: "bounces@mail.example.test", host: "imap.example.test", port: "", secure: true, user: "bounces", password: SECRET, folder: "", deleteReports: true };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSuperAdminMfa.mockResolvedValue({ user: { id: "admin_1" } });
  mocks.rateLimit.mockResolvedValue(false);
  mocks.audit.mockResolvedValue({});
  mocks.save.mockResolvedValue({ ok: true, audit: { enabled: true, passwordChanged: true, serverChanged: true, addressChanged: true, deleteReports: true } });
  mocks.poll.mockResolvedValue({ status: "ok", read: 3, recorded: 1 });
});

describe("saving the bounce mailbox", () => {
  it("checks the step-up before anything else", async () => {
    mocks.requireSuperAdminMfa.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(saveBounceMailboxSettings(valid)).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("is rate limited per admin", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(saveBounceMailboxSettings(valid)).resolves.toEqual({ ok: false, error: "Too many requests. Try again shortly." });
    expect(mocks.rateLimit).toHaveBeenCalledWith("action", "admin_1");
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("validates the form", async () => {
    await expect(saveBounceMailboxSettings({ ...valid, address: "bounces+tag@example.test" })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("bounce address") });
    await expect(saveBounceMailboxSettings({ ...valid, host: "imaps://imap.example.test" })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("host name only") });
    await expect(saveBounceMailboxSettings({ ...valid, port: "99999" })).resolves.toMatchObject({ ok: false });
    await expect(saveBounceMailboxSettings({ ...valid, address: "", host: "" })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("before turning") });
    await expect(saveBounceMailboxSettings({ ...valid, extra: true })).resolves.toMatchObject({ ok: false });
    await expect(saveBounceMailboxSettings({ ...valid, folder: "IN\nBOX" })).resolves.toMatchObject({ ok: false });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("saves, audits whether the password changed but never the password, and refreshes the page", async () => {
    await expect(saveBounceMailboxSettings(valid)).resolves.toEqual({ ok: true });
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, address: "bounces@mail.example.test", password: SECRET, port: undefined }));
    expect(mocks.audit).toHaveBeenCalledWith({
      action: "BOUNCE_MAILBOX_SETTINGS_UPDATED",
      actorUserId: "admin_1",
      targetType: "InstanceSetting",
      targetId: "global",
      metadata: { enabled: true, passwordChanged: true, serverChanged: true, addressChanged: true, deleteReports: true },
    });
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(SECRET);
    expect(mocks.revalidate).toHaveBeenCalledWith("/super-admin/email");
  });

  it("passes on the core's refusal without auditing", async () => {
    mocks.save.mockResolvedValue({ ok: false, error: "Enter the IMAP password again." });
    await expect(saveBounceMailboxSettings({ ...valid, password: "" })).resolves.toEqual({ ok: false, error: "Enter the IMAP password again." });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("answers a failed save with a generic error", async () => {
    mocks.save.mockRejectedValue(new Error("connection to db failed: secret details"));
    await expect(saveBounceMailboxSettings(valid)).resolves.toEqual({ ok: false, error: "Could not save the bounce mailbox settings. Try again." });
  });
});

describe("checking the mailbox now", () => {
  it("checks the step-up first and is rate limited", async () => {
    mocks.requireSuperAdminMfa.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(checkBounceMailboxNow()).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.poll).not.toHaveBeenCalled();
    mocks.requireSuperAdminMfa.mockResolvedValue({ user: { id: "admin_1" } });
    mocks.rateLimit.mockResolvedValue(true);
    await expect(checkBounceMailboxNow()).resolves.toMatchObject({ ok: false });
    expect(mocks.poll).not.toHaveBeenCalled();
  });

  it("forces a poll and reports its counts", async () => {
    await expect(checkBounceMailboxNow()).resolves.toEqual({ ok: true, data: { read: 3, recorded: 1 } });
    expect(mocks.poll).toHaveBeenCalledWith({ force: true });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "BOUNCE_MAILBOX_CHECKED", metadata: { status: "ok", read: 3, recorded: 1, error: null } }));
  });

  it("answers each outcome with a fixed message", async () => {
    mocks.poll.mockResolvedValue({ status: "disabled" });
    await expect(checkBounceMailboxNow()).resolves.toEqual({ ok: false, error: "Turn the bounce mailbox on and save its settings first." });
    mocks.poll.mockResolvedValue({ status: "skipped" });
    await expect(checkBounceMailboxNow()).resolves.toMatchObject({ ok: false, error: expect.stringContaining("Try again in a minute") });
    for (const [error, text] of [["auth", "username or password"], ["tls", "TLS"], ["connection", "Could not connect"], ["mailbox", "folder"], ["password_unreadable", "MFA_ENCRYPTION_KEY"], ["other", "did not answer"]] as const) {
      mocks.poll.mockResolvedValue({ status: "error", error });
      await expect(checkBounceMailboxNow()).resolves.toEqual({ ok: false, error: expect.stringContaining(text) });
    }
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: { status: "error", read: null, recorded: null, error: "other" } }));
  });
});
