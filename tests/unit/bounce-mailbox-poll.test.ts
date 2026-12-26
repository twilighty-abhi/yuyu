import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The bounce mailbox poll's own rules (docs/EMAIL_BOUNCES.md, source 2): at
 * most 50 messages a poll, oldest first, each read only up to 256 KiB; a
 * database failure stops before the message so the next poll reads it
 * again; a time budget; errors kept as fixed categories; never throwing.
 * The lease, position and recording on real PostgreSQL are in
 * tests/integration/email-bounce-mailbox.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  queryRaw: vi.fn(),
  stateUpdate: vi.fn(),
  record: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.queryRaw, emailBounceMailboxState: { update: mocks.stateUpdate } } }));
vi.mock("@/lib/email/bounceMailboxSettings", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/email/bounceMailboxSettings")>()), getBounceMailboxConfig: mocks.config }));
vi.mock("@/lib/core/bounceMailboxReports", () => ({ recordMailboxReport: mocks.record }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.alert }));

import { bounceMailboxErrorCategory, MAX_MESSAGE_BYTES, MAX_MESSAGES_PER_POLL, pollBounceMailbox, type BounceMailboxSession } from "@/lib/email/bounceMailbox";
import { bounceMailboxKey } from "@/lib/email/bounceMailboxSettings";
import { InstanceSecretUnreadableError } from "@/lib/instanceConfigSecrets";
import { parseBounceAddress, verpAddress } from "@/lib/email/verp";
import { sampleDsn } from "../helpers/bounceReportSamples";

const config = { address: parseBounceAddress("bounces@mail.example.test")!, host: "imap.example.test", port: 993, secure: true, user: "bounces", password: "secret", folder: "INBOX", deleteReports: true };

function session(uids: number[], raw: (uid: number) => string | null = () => "Subject: x\r\n\r\nx") {
  const sources: Array<[number, number]> = [];
  const deleted: number[][] = [];
  const value: BounceMailboxSession = {
    open: vi.fn(async () => ({ uidValidity: BigInt(9), uidNext: 1000 })),
    uidsAfter: vi.fn(async () => uids),
    source: vi.fn(async (uid: number, maxBytes: number) => {
      sources.push([uid, maxBytes]);
      const text = raw(uid);
      return text === null ? null : new TextEncoder().encode(text);
    }),
    delete: vi.fn(async (list: number[]) => {
      deleted.push(list);
    }),
    close: vi.fn(async () => undefined),
  };
  return { value, sources, deleted, connect: vi.fn(async () => value) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 4).toString("base64"));
  mocks.config.mockResolvedValue(config);
  // The lease is free; the poll continues from UID 100 of this mailbox.
  mocks.queryRaw.mockResolvedValue([{ mailboxKey: bounceMailboxKey(config), uidValidity: BigInt(9), lastUid: BigInt(100), lastErrorAt: null, lastSuccessAt: null }]);
  mocks.stateUpdate.mockResolvedValue({});
  mocks.record.mockResolvedValue("recorded");
});

function lastFinish() {
  return mocks.stateUpdate.mock.calls.at(-1)![0].data as Record<string, unknown>;
}

describe("pollBounceMailbox", () => {
  it("reads at most 50 messages above the last UID, oldest first, each up to 256 KiB", async () => {
    const uids = [100, 99, ...Array.from({ length: 80 }, (_, index) => 180 - index)];
    const mailbox = session(uids);
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "ok", read: MAX_MESSAGES_PER_POLL, recorded: 0 });
    expect(mailbox.sources.map(([uid]) => uid)).toEqual(Array.from({ length: 50 }, (_, index) => 101 + index));
    expect(mailbox.sources.every(([, max]) => max === MAX_MESSAGE_BYTES)).toBe(true);
    expect(lastFinish()).toMatchObject({ lastUid: BigInt(150), lastRead: 50, lastRecorded: 0, leaseUntil: null, lastError: null });
    expect(mailbox.value.close).toHaveBeenCalled();
  });

  it("records a verified report, deletes it even though the poll then fails, and stops before a message whose recording fails", async () => {
    const verp = verpAddress(config.address, "cm5x8k2p90000abcdqrstuvwx")!;
    const mailbox = session([101, 102, 103], () => sampleDsn({ to: verp, recipient: "dead@example.net" }));
    mocks.record.mockResolvedValueOnce("recorded").mockRejectedValueOnce(new Error("database is down"));
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "error", error: "other" });
    expect(mocks.record).toHaveBeenCalledWith({ outboxMessageId: "cm5x8k2p90000abcdqrstuvwx", outcome: { type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: "dead@example.net" }] } });
    // UID 102 is read again next time; UID 101 was recorded and the position moves past it, so it is deleted now.
    expect(lastFinish()).toMatchObject({ lastUid: BigInt(101), lastError: "other" });
    expect(mailbox.deleted).toEqual([[101]]);
  });

  it("still saves the position and the error when deleting after a failure fails too", async () => {
    const verp = verpAddress(config.address, "cm5x8k2p90000abcdqrstuvwx")!;
    const mailbox = session([101, 102], () => sampleDsn({ to: verp, recipient: "dead@example.net" }));
    vi.mocked(mailbox.value.delete).mockRejectedValue(new Error("connection closed"));
    mocks.record.mockResolvedValueOnce("duplicate").mockRejectedValueOnce(new Error("database is down"));
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "error", error: "other" });
    expect(mailbox.value.delete).toHaveBeenCalledWith([101]);
    expect(lastFinish()).toMatchObject({ lastUid: BigInt(101), lastError: "other" });
  });

  it("keeps reports when the setting says so, even after a failure", async () => {
    mocks.config.mockResolvedValue({ ...config, deleteReports: false });
    const verp = verpAddress(config.address, "cm5x8k2p90000abcdqrstuvwx")!;
    const mailbox = session([101, 102], () => sampleDsn({ to: verp, recipient: "dead@example.net" }));
    mocks.record.mockResolvedValueOnce("recorded").mockRejectedValueOnce(new Error("database is down"));
    await pollBounceMailbox({ connect: mailbox.connect });
    expect(mailbox.value.delete).not.toHaveBeenCalled();
  });

  it("stops when its time budget is spent", async () => {
    let now = 0;
    const mailbox = session([101, 102, 103], (uid) => {
      now += uid === 101 ? 30_000 : 0;
      return "Subject: x\r\n\r\nx";
    });
    await expect(pollBounceMailbox({ connect: mailbox.connect, now: () => now })).resolves.toEqual({ status: "ok", read: 1, recorded: 0 });
    expect(lastFinish()).toMatchObject({ lastUid: BigInt(101) });
  });

  it("does nothing while off, and skips when the lease is taken or the database is unavailable", async () => {
    mocks.config.mockResolvedValueOnce(null);
    await expect(pollBounceMailbox()).resolves.toEqual({ status: "disabled" });
    mocks.queryRaw.mockResolvedValueOnce([]);
    const mailbox = session([]);
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "skipped" });
    mocks.config.mockRejectedValueOnce(new Error("database is down"));
    await expect(pollBounceMailbox({ connect: mailbox.connect })).resolves.toEqual({ status: "skipped" });
    expect(mailbox.connect).not.toHaveBeenCalled();
  });

  it("reports a password this replica cannot decrypt, and alerts only when a working mailbox starts failing", async () => {
    mocks.config.mockRejectedValue(new InstanceSecretUnreadableError());
    await expect(pollBounceMailbox()).resolves.toEqual({ status: "error", error: "password_unreadable" });
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(mocks.alert).toHaveBeenCalledWith({ level: "warning", source: "email", title: "The bounce mailbox could not be read", context: { error: "password_unreadable" } });
    mocks.queryRaw.mockResolvedValue([{ mailboxKey: null, uidValidity: null, lastUid: null, lastErrorAt: new Date(2000), lastSuccessAt: new Date(1000) }]);
    await pollBounceMailbox();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
  });
});

describe("error categories", () => {
  it("never keeps the server's text", () => {
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { authenticationFailed: true }))).toBe("auth");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { tlsFailed: true }))).toBe("tls");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }))).toBe("tls");
    // What Node reports for a TLS connection to a plain-text IMAP port.
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { code: "ERR_SSL_WRONG_VERSION_NUMBER" }))).toBe("tls");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }))).toBe("tls");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { mailboxMissing: true }))).toBe("mailbox");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { serverResponseCode: "NONEXISTENT" }))).toBe("mailbox");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe("connection");
    expect(bounceMailboxErrorCategory(Object.assign(new Error("x"), { code: "ConnectionTimeout" }))).toBe("connection");
    expect(bounceMailboxErrorCategory(new InstanceSecretUnreadableError())).toBe("password_unreadable");
    expect(bounceMailboxErrorCategory(new Error("anything"))).toBe("other");
    expect(bounceMailboxErrorCategory("text")).toBe("other");
  });
});
