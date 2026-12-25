import nodemailer from "nodemailer";
import { OutboxStatus } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  instanceSetting: vi.fn(),
  updateMany: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  invite: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("@/lib/instanceSettings", () => ({ getEmailSettings: mocks.settings, INSTANCE_SETTINGS_ID: "global" }));
vi.mock("@/lib/db", () => ({
  prisma: {
    instanceSetting: { findUnique: mocks.instanceSetting },
    outboxMessage: { updateMany: mocks.updateMany, findMany: mocks.findMany, deleteMany: mocks.deleteMany },
    event: { findFirst: async () => ({ id: "evt_1", slug: "workshop", organisationId: "org_1", organisation: { slug: "org" } }) },
    // Due non-account messages come from a raw ranking query (dueMessages); these tests serve every row through findMany.
    $queryRaw: async () => [],
  },
}));
vi.mock("@/lib/email", () => ({ sendEventInvitation: mocks.invite }));
// Invitations are non-essential mail: no recipient here has opted out (docs/EMAIL_PREFERENCES.md).
vi.mock("@/lib/email/preferences", () => ({ deliveryPreference: async () => ({ optedOut: false, unsubscribe: null }) }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.alert }));

import {
  createSendBudget,
  DEFAULT_EMAIL_SEND_RATE_PER_MINUTE,
  getEmailSendRate,
  isSmtpConnectionError,
  isSmtpErrorBeforeMessage,
  resetLocalSendBudget,
  resolveEmailSendRate,
  sendSpacingMs,
} from "@/lib/email/sendRate";
import { getEmailTransport, withPooledEmailTransport } from "@/lib/email/transporter";
import { deliverOutboxBatchWithCount } from "@/lib/outbox";

describe("email send rate", () => {
  it("defaults to the historical 20 a minute", () => {
    expect(DEFAULT_EMAIL_SEND_RATE_PER_MINUTE).toBe(20);
    expect(resolveEmailSendRate(null, undefined)).toEqual({ perMinute: 20, source: "default" });
  });

  it("prefers the saved value, then the environment; blank or out-of-range values count as unset", () => {
    expect(resolveEmailSendRate(240, "60")).toEqual({ perMinute: 240, source: "database" });
    expect(resolveEmailSendRate(null, "60")).toEqual({ perMinute: 60, source: "environment" });
    expect(resolveEmailSendRate(null, " ")).toEqual({ perMinute: 20, source: "default" });
    expect(resolveEmailSendRate(null, "0")).toEqual({ perMinute: 20, source: "default" });
    expect(resolveEmailSendRate(null, "601")).toEqual({ perMinute: 20, source: "default" });
    expect(resolveEmailSendRate(null, "12.5")).toEqual({ perMinute: 20, source: "default" });
    expect(resolveEmailSendRate(0, "30")).toEqual({ perMinute: 30, source: "environment" });
  });

  it("reads the saved rate from instance settings", async () => {
    mocks.instanceSetting.mockResolvedValue({ emailSendRatePerMinute: 120 });
    await expect(getEmailSendRate()).resolves.toEqual({ perMinute: 120, source: "database" });
    mocks.instanceSetting.mockResolvedValue(null);
    vi.stubEnv("EMAIL_SEND_RATE_PER_MINUTE", "");
    await expect(getEmailSendRate()).resolves.toEqual({ perMinute: 20, source: "default" });
    vi.unstubAllEnvs();
  });

  it("spreads sends over the minute but never slower than one a second", () => {
    expect(sendSpacingMs(20)).toBe(1_000);
    expect(sendSpacingMs(60)).toBe(1_000);
    expect(sendSpacingMs(240)).toBe(250);
    expect(sendSpacingMs(600)).toBe(100);
  });

  it("counts one allowance per clock minute and resets in the next", async () => {
    resetLocalSendBudget();
    let t = 0;
    const budget = createSendBudget({ perMinute: 3, counter: null, now: () => t });
    expect(budget.scope()).toBe("local");
    const first = [await budget.take(), await budget.take(), await budget.take(), await budget.take()];
    expect(first).toEqual([true, true, true, false]);
    t = 60_000;
    expect(await budget.take()).toBe(true);
  });

  it("classifies login and connection failures, not per-message ones", () => {
    for (const code of ["EAUTH", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ETLS", "ECONNREFUSED"]) expect(isSmtpConnectionError({ code })).toBe(true);
    expect(isSmtpConnectionError({ responseCode: 454 })).toBe(true);
    expect(isSmtpConnectionError({ responseCode: 421 })).toBe(true);
    expect(isSmtpConnectionError({ name: "EmailTransportUnavailableError" })).toBe(true);
    expect(isSmtpConnectionError({ code: "EENVELOPE", responseCode: 550 })).toBe(false);
    expect(isSmtpConnectionError(new Error("render failed"))).toBe(false);
    expect(isSmtpConnectionError(null)).toBe(false);
  });

  it("tells failures before the message apart from ones while it was being sent", () => {
    // Before the message: no attempt is used.
    expect(isSmtpErrorBeforeMessage({ code: "EAUTH", responseCode: 454, command: "AUTH PLAIN" })).toBe(true);
    expect(isSmtpErrorBeforeMessage({ name: "EmailTransportUnavailableError" })).toBe(true);
    expect(isSmtpErrorBeforeMessage({ code: "ESOCKET", originalCode: "ECONNREFUSED", command: "CONN" })).toBe(true);
    expect(isSmtpErrorBeforeMessage({ code: "EDNS", command: "CONN" })).toBe(true);
    expect(isSmtpErrorBeforeMessage({ code: "ETIMEDOUT", timeoutType: "GREETING_TIMEOUT", command: "CONN" })).toBe(true);
    expect(isSmtpErrorBeforeMessage({ code: "ECONNECTION", responseCode: 421, command: "EHLO" })).toBe(true);
    expect(isSmtpErrorBeforeMessage({ code: "EPROTOCOL", responseCode: 421, command: "CONN", message: "Invalid greeting. response=421 busy" })).toBe(true);
    // While (or after) the message was sent: an attempt is used.
    expect(isSmtpErrorBeforeMessage({ code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT", command: "CONN" })).toBe(false);
    expect(isSmtpErrorBeforeMessage({ code: "ESOCKET", originalCode: "ECONNRESET", command: "CONN" })).toBe(false);
    expect(isSmtpErrorBeforeMessage({ code: "ESOCKET", originalCode: "EPIPE", command: "CONN" })).toBe(false);
    expect(isSmtpErrorBeforeMessage({ code: "ECONNECTION", responseCode: 421, command: "CONN", message: "Server closed the connection: 421" })).toBe(false);
    expect(isSmtpErrorBeforeMessage({ code: "EMESSAGE", responseCode: 421, command: "DATA" })).toBe(false);
    expect(isSmtpErrorBeforeMessage({ code: "EENVELOPE", responseCode: 421, command: "RCPT TO" })).toBe(false);
    expect(isSmtpErrorBeforeMessage(null)).toBe(false);
  });
});

describe("pooled SMTP transport per pass", () => {
  beforeEach(() => {
    mocks.settings.mockClear();
    vi.spyOn(nodemailer, "createTransport");
    mocks.settings.mockResolvedValue({ host: "smtp.example.test", port: 587, secure: false, from: "noreply@example.test", user: "fixture-user", password: "fixture-password" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shares one pooled transport inside a pass and closes it afterwards", async () => {
    let close: ReturnType<typeof vi.fn> | undefined;
    await withPooledEmailTransport(async () => {
      const a = await getEmailTransport();
      const b = await getEmailTransport();
      expect(a).toBe(b);
      close = vi.fn();
      const transporter = a.transporter!;
      transporter.close = close as unknown as typeof transporter.close;
    });
    expect(nodemailer.createTransport).toHaveBeenCalledTimes(1);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({ pool: true, maxConnections: 1 }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reads SMTP settings fresh for every pass and builds a new transport outside a pass", async () => {
    await withPooledEmailTransport(async () => { (await getEmailTransport()).transporter?.close(); });
    await withPooledEmailTransport(async () => { (await getEmailTransport()).transporter?.close(); });
    expect(mocks.settings).toHaveBeenCalledTimes(2);
    const outside = await getEmailTransport();
    outside.transporter?.close();
    expect(nodemailer.createTransport).toHaveBeenLastCalledWith(expect.not.objectContaining({ pool: true }));
  });
});

describe("outbox batch on an SMTP login failure", () => {
  const message = (id: string, attempts = 2) => ({
    id,
    kind: "event-invite",
    payload: { to: "guest@example.test", eventTitle: "Weekend workshop", orgSlug: "org", eventSlug: "workshop", organisationName: "Org" },
    status: OutboxStatus.PENDING,
    attempts,
    availableAt: new Date(),
    lockedAt: null,
    sentAt: null,
    lastError: null,
    createdAt: new Date("2030-01-01T00:00:00Z"),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("puts the message back without using an attempt and leaves the rest of the batch untouched", async () => {
    mocks.findMany.mockResolvedValueOnce([message("m1"), message("m2"), message("m3")]).mockResolvedValue([]);
    mocks.invite.mockRejectedValueOnce(Object.assign(new Error("Invalid login: 454-4.7.0 Too many login attempts"), { code: "EAUTH", responseCode: 454 }));
    const result = await deliverOutboxBatchWithCount(20);
    expect(result).toMatchObject({ sent: 0, failed: 1, stopped: "connection" });
    expect(mocks.invite).toHaveBeenCalledTimes(1);
    const restore = mocks.updateMany.mock.calls.find(([args]) => args?.where?.id === "m1" && args?.data?.status === OutboxStatus.PENDING);
    expect(restore?.[0].data).toMatchObject({ status: OutboxStatus.PENDING, attempts: 2, lockedAt: null });
    // m2 and m3 were never claimed.
    expect(mocks.updateMany.mock.calls.some(([args]) => args?.where?.id === "m2" || args?.where?.id === "m3")).toBe(false);
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", title: expect.stringContaining("paused") }));
  });

  it("asks the budget after each successful claim and hands the message back when it is spent", async () => {
    mocks.findMany.mockResolvedValueOnce([message("m1"), message("m2"), message("m3")]).mockResolvedValue([]);
    mocks.invite.mockResolvedValue(undefined);
    const reserve = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const result = await deliverOutboxBatchWithCount(20, { reserve });
    expect(result).toMatchObject({ sent: 1, stopped: "budget", due: 3 });
    expect(reserve).toHaveBeenCalledTimes(2);
    // m2 was claimed, then returned exactly as it was; m3 was never touched.
    const m2 = mocks.updateMany.mock.calls.filter(([args]) => args?.where?.id === "m2").map(([args]) => args.data);
    expect(m2).toEqual([
      expect.objectContaining({ status: OutboxStatus.PROCESSING }),
      { status: OutboxStatus.PENDING, lockedAt: null, attempts: message("m2").attempts },
    ]);
    expect(mocks.updateMany.mock.calls.some(([args]) => args?.where?.id === "m3")).toBe(false);
  });

  it("uses no budget for a message another worker claimed first", async () => {
    mocks.findMany.mockResolvedValueOnce([message("m1")]).mockResolvedValue([]);
    mocks.updateMany.mockImplementation(async ({ where }: { where: { id?: string } }) => ({ count: where.id === "m1" ? 0 : 1 }));
    const reserve = vi.fn().mockResolvedValue(true);
    await expect(deliverOutboxBatchWithCount(20, { reserve })).resolves.toMatchObject({ sent: 0, failed: 0, due: 1 });
    expect(reserve).not.toHaveBeenCalled();
    expect(mocks.invite).not.toHaveBeenCalled();
  });
});
