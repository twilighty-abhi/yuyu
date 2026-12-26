import "server-only";

import { ImapFlow } from "imapflow";
import { prisma } from "@/lib/db";
import { reportOpsAlert } from "@/lib/opsAlerts";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { InstanceSecretUnreadableError } from "@/lib/instanceConfigSecrets";
import { parseBounceReport, reportOutcome } from "@/lib/email/bounceReports";
import { outboxIdFromVerpAddress } from "@/lib/email/verp";
import { recordMailboxReport } from "@/lib/core/bounceMailboxReports";
import { BOUNCE_MAILBOX_STATE_ID, bounceMailboxKey, getBounceMailboxConfig, type BounceMailboxConfig } from "@/lib/email/bounceMailboxSettings";
import { plaintextAllowedFor } from "../../scripts/transport-relaxations.mjs";

/*
 * Polling the bounce mailbox (docs/EMAIL_BOUNCES.md, source 2). The
 * scheduler calls pollBounceMailbox() on every pass; at most one replica
 * polls at a time (a lease on EmailBounceMailboxState) and at most about once
 * a minute.
 *
 * - Position: the poll reads messages with a UID above the last one it read,
 *   oldest first, at most 50 per poll. The first poll of a mailbox (or after
 *   the mailbox, its UIDVALIDITY or the settings change) starts at the
 *   newest message: VERP addresses exist only on mail sent while the
 *   mailbox is on, so older messages can only be other mail. The mailbox is
 *   never marked read or changed otherwise, except that a report that was
 *   recorded (or already had been) is deleted when the setting says so.
 * - Each message is read only up to its first 256 KiB (a report's status
 *   part comes before the returned message) without setting \Seen, parsed
 *   (lib/email/bounceReports.ts), matched through a VERP address whose mac
 *   verifies (lib/email/verp.ts) and recorded
 *   (lib/core/bounceMailboxReports.ts). Messages that are not reports, or do
 *   not name one of Yuyu's messages, are skipped. Nothing from a message is
 *   stored, logged or shown.
 * - Failures are recorded as a fixed category (`auth`, `tls`, `connection`,
 *   `mailbox`, `password_unreadable`, `other`), never the server's text, and
 *   one operational alert goes out when a healthy mailbox starts failing.
 *   A poll never throws.
 */

const POLL_INTERVAL_MS = 55_000;
const LEASE_MS = 2 * 60_000;
export const MAX_MESSAGES_PER_POLL = 50;
export const MAX_MESSAGE_BYTES = 256 * 1024;
const POLL_BUDGET_MS = 25_000;

export type BounceMailboxErrorCategory = "auth" | "tls" | "connection" | "mailbox" | "password_unreadable" | "other";

export type BounceMailboxPollResult =
  | { status: "disabled" }
  | { status: "skipped" }
  | { status: "ok"; read: number; recorded: number }
  | { status: "error"; error: BounceMailboxErrorCategory };

/** The IMAP operations a poll needs; the default is ImapFlow, tests pass their own. */
export interface BounceMailboxSession {
  open(folder: string): Promise<{ uidValidity: bigint; uidNext: number }>;
  /** UIDs above `after`, in any order. */
  uidsAfter(after: number): Promise<number[]>;
  /** The message's first `maxBytes` bytes, or null when it is gone. */
  source(uid: number, maxBytes: number): Promise<Uint8Array | null>;
  delete(uids: number[]): Promise<void>;
  close(): Promise<void>;
}

export type BounceMailboxConnector = (config: BounceMailboxConfig) => Promise<BounceMailboxSession>;

/** Connects with ImapFlow: verified TLS 1.2+ in production unless a local relay is explicitly allowed; no logging. */
export const connectImap: BounceMailboxConnector = async (config) => {
  const production = process.env.NODE_ENV === "production";
  const enforceTls = production && !plaintextAllowedFor(config.host);
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    // Without implicit TLS, production requires STARTTLS (no cleartext login).
    doSTARTTLS: config.secure ? undefined : enforceTls ? true : undefined,
    tls: enforceTls ? { minVersion: "TLSv1.2", rejectUnauthorized: true } : undefined,
    auth: { user: config.user, pass: config.password },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    // Bounds what a broken or hostile server can make this process hold.
    maxLiteralSize: 2 * MAX_MESSAGE_BYTES,
    maxResponseSize: 4 * MAX_MESSAGE_BYTES,
  });
  // A connection error is also emitted as an event; the awaited call reports it.
  client.on("error", () => undefined);
  await client.connect();
  let release: (() => void) | null = null;
  return {
    async open(folder) {
      const lock = await client.getMailboxLock(folder, { readOnly: false });
      release = () => lock.release();
      const mailbox = client.mailbox;
      if (!mailbox) throw Object.assign(new Error("Mailbox not open"), { mailboxMissing: true });
      return { uidValidity: mailbox.uidValidity, uidNext: mailbox.uidNext };
    },
    async uidsAfter(after) {
      const found = await client.search({ uid: `${after + 1}:*` }, { uid: true });
      return Array.isArray(found) ? found : [];
    },
    async source(uid, maxBytes) {
      const message = await client.fetchOne(String(uid), { uid: true, source: { maxLength: maxBytes } }, { uid: true });
      return message && message.source ? new Uint8Array(message.source) : null;
    },
    async delete(uids) {
      if (uids.length > 0) await client.messageDelete(uids.join(","), { uid: true });
    },
    async close() {
      try {
        release?.();
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
};

/** A fixed category for a poll failure; the error's text is never kept. */
export function bounceMailboxErrorCategory(error: unknown): BounceMailboxErrorCategory {
  if (error instanceof InstanceSecretUnreadableError) return "password_unreadable";
  if (!error || typeof error !== "object") return "other";
  const value = error as Record<string, unknown>;
  if (value.authenticationFailed === true) return "auth";
  if (value.tlsFailed === true || (typeof value.code === "string" && /^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH)/.test(value.code))) return "tls";
  if (value.mailboxMissing === true || value.serverResponseCode === "NONEXISTENT") return "mailbox";
  if (typeof value.code === "string" && ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "NoConnection", "ConnectionTimeout", "GreetingTimeout", "UpgradeTimeout", "ClosedAfterConnectTLS", "ClosedAfterConnectText", "EConnectionClosed"].includes(value.code)) return "connection";
  return "other";
}

type LeasedState = { mailboxKey: string | null; uidValidity: bigint | null; lastUid: bigint | null; lastErrorAt: Date | null; lastSuccessAt: Date | null };

/** Takes the poll lease when it is free and the last poll is old enough (or `force`). Null when another poll runs or ran just now. */
async function claimLease(now: Date, force: boolean): Promise<LeasedState | null> {
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const pollBefore = new Date(now.getTime() - POLL_INTERVAL_MS);
  const rows = await prisma.$queryRaw<LeasedState[]>`
    INSERT INTO "EmailBounceMailboxState" ("id", "leaseUntil", "updatedAt")
    VALUES (${BOUNCE_MAILBOX_STATE_ID}, ${sqlUtcTimestamp(leaseUntil)}, ${sqlUtcTimestamp(now)})
    ON CONFLICT ("id") DO UPDATE SET "leaseUntil" = EXCLUDED."leaseUntil", "updatedAt" = EXCLUDED."updatedAt"
    WHERE ("EmailBounceMailboxState"."leaseUntil" IS NULL OR "EmailBounceMailboxState"."leaseUntil" <= ${sqlUtcTimestamp(now)})
      AND (${force}::boolean OR "EmailBounceMailboxState"."lastPolledAt" IS NULL OR "EmailBounceMailboxState"."lastPolledAt" <= ${sqlUtcTimestamp(pollBefore)})
    RETURNING "mailboxKey", "uidValidity", "lastUid", "lastErrorAt", "lastSuccessAt"`;
  return rows[0] ?? null;
}

type Position = { mailboxKey: string; uidValidity: bigint; lastUid: number };

async function savePosition(position: Position) {
  await prisma.emailBounceMailboxState.update({
    where: { id: BOUNCE_MAILBOX_STATE_ID },
    data: { mailboxKey: position.mailboxKey, uidValidity: position.uidValidity, lastUid: BigInt(position.lastUid) },
  });
}

async function finish(now: Date, outcome: { read: number; recorded: number } | { error: BounceMailboxErrorCategory }, position: Position | null) {
  const positionData = position ? { mailboxKey: position.mailboxKey, uidValidity: position.uidValidity, lastUid: BigInt(position.lastUid) } : {};
  const data = "error" in outcome
    ? { lastPolledAt: now, lastErrorAt: now, lastError: outcome.error }
    : { lastPolledAt: now, lastSuccessAt: now, lastError: null, lastRead: outcome.read, lastRecorded: outcome.recorded };
  await prisma.emailBounceMailboxState.update({ where: { id: BOUNCE_MAILBOX_STATE_ID }, data: { ...data, ...positionData, leaseUntil: null } });
}

/** The outbox id a report names through one of its addresses, when the VERP mac verifies. */
function reportedOutboxId(config: BounceMailboxConfig, addresses: string[]): string | null {
  for (const address of addresses) {
    const id = outboxIdFromVerpAddress(config.address, address);
    if (id) return id;
  }
  return null;
}

export type PollOptions = {
  /** Poll even if the last poll was under a minute ago (the super-admin's "Check now"); the lease still holds. */
  force?: boolean;
  connect?: BounceMailboxConnector;
  now?: () => number;
};

/** One poll of the bounce mailbox. Never throws. */
export async function pollBounceMailbox(options: PollOptions = {}): Promise<BounceMailboxPollResult> {
  const clock = options.now ?? Date.now;
  const started = new Date(clock());
  let config: BounceMailboxConfig | null;
  let configError: unknown = null;
  try {
    config = await getBounceMailboxConfig();
  } catch (error) {
    // A password this replica cannot decrypt is reported like a failed poll;
    // anything else (the database is down) just skips this pass.
    if (!(error instanceof InstanceSecretUnreadableError)) return { status: "skipped" };
    config = null;
    configError = error;
  }
  if (!config && !configError) return { status: "disabled" };

  let lease: LeasedState | null;
  try {
    lease = await claimLease(started, options.force === true);
  } catch {
    return { status: "skipped" };
  }
  if (!lease) return { status: "skipped" };

  let session: BounceMailboxSession | null = null;
  let position: Position | null = null;
  let read = 0;
  let recorded = 0;
  // Reports recorded (or already recorded) in this poll, to delete when the setting says so.
  const toDelete: number[] = [];
  try {
    if (configError || !config) throw configError;
    session = await (options.connect ?? connectImap)(config);
    const mailbox = await session.open(config.folder);
    const mailboxKey = bounceMailboxKey(config);
    const continues = lease.mailboxKey === mailboxKey && lease.uidValidity === mailbox.uidValidity && lease.lastUid !== null;
    position = { mailboxKey, uidValidity: mailbox.uidValidity, lastUid: continues ? Number(lease.lastUid) : Math.max(mailbox.uidNext - 1, 0) };
    if (!continues) await savePosition(position);

    const uids = (await session.uidsAfter(position.lastUid))
      .filter((uid) => Number.isInteger(uid) && uid > position!.lastUid)
      .sort((a, b) => a - b)
      .slice(0, MAX_MESSAGES_PER_POLL);
    for (const uid of uids) {
      if (clock() - started.getTime() > POLL_BUDGET_MS) break;
      const source = await session.source(uid, MAX_MESSAGE_BYTES);
      read += 1;
      if (source) {
        const report = await parseBounceReport(source);
        const outcome = reportOutcome(report);
        const outboxId = outcome ? reportedOutboxId(config, report.envelopeAddresses) : null;
        if (outcome && outboxId) {
          // A database failure here stops the poll before this message, so the next poll reads it again.
          const result = await recordMailboxReport({ outboxMessageId: outboxId, outcome });
          if (result === "recorded") recorded += 1;
          if ((result === "recorded" || result === "duplicate") && config.deleteReports) toDelete.push(uid);
        }
      }
      position.lastUid = uid;
    }
    if (toDelete.length > 0) await session.delete(toDelete);
    await finish(new Date(clock()), { read, recorded }, position);
    return { status: "ok", read, recorded };
  } catch (error) {
    // The position moves past the reports already recorded, so delete them now
    // (best effort: the connection may be what failed) or they stay for good.
    if (session && toDelete.length > 0) await session.delete(toDelete).catch(() => undefined);
    const category = bounceMailboxErrorCategory(error);
    await finish(new Date(clock()), { error: category }, position).catch(() => undefined);
    // One alert when a mailbox that was working (or never polled) starts failing, not one a minute.
    const wasHealthy = !lease.lastErrorAt || (lease.lastSuccessAt !== null && lease.lastSuccessAt > lease.lastErrorAt);
    if (wasHealthy) {
      reportOpsAlert({ level: "warning", source: "email", title: "The bounce mailbox could not be read", context: { error: category } });
    }
    return { status: "error", error: category };
  } finally {
    await session?.close().catch(() => undefined);
  }
}
