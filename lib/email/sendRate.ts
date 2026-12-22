import "server-only";

import Redis from "ioredis";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";

/*
 * Outbox send rate (docs/DECISIONS.md, 2026-12-22). One number, emails per
 * clock minute, shared by every replica and scheduler (the in-process worker
 * and `POST /api/internal/outbox`). Nothing here knows about any provider:
 * an operator raises the rate when their provider allows it.
 */

/** The historical rate that kept Gmail/Workspace from refusing logins (2026-11-03 decision). */
export const DEFAULT_EMAIL_SEND_RATE_PER_MINUTE = 20;
export const MIN_EMAIL_SEND_RATE_PER_MINUTE = 1;
export const MAX_EMAIL_SEND_RATE_PER_MINUTE = 600;

export type EmailSendRate = { perMinute: number; source: "database" | "environment" | "default" };

function validRate(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(n) && n >= MIN_EMAIL_SEND_RATE_PER_MINUTE && n <= MAX_EMAIL_SEND_RATE_PER_MINUTE ? n : null;
}

/** Database overrides the environment; a blank or invalid environment value counts as unset. */
export function resolveEmailSendRate(saved: number | null | undefined, env: string | undefined = process.env.EMAIL_SEND_RATE_PER_MINUTE): EmailSendRate {
  const fromDb = validRate(saved);
  if (fromDb != null) return { perMinute: fromDb, source: "database" };
  const fromEnv = validRate(env);
  if (fromEnv != null) return { perMinute: fromEnv, source: "environment" };
  return { perMinute: DEFAULT_EMAIL_SEND_RATE_PER_MINUTE, source: "default" };
}

/** Read fresh on every pass, so a super-admin change applies on the next pass on every replica. */
export async function getEmailSendRate(): Promise<EmailSendRate> {
  const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { emailSendRatePerMinute: true } });
  return resolveEmailSendRate(row?.emailSendRatePerMinute);
}

/**
 * Minimum gap between two sends from one worker: an even spread over the
 * minute, but never slower than one a second, so a low rate (the default 20)
 * still sends its minute's allowance within a single short pass.
 */
export function sendSpacingMs(perMinute: number): number {
  return Math.min(Math.floor(60_000 / Math.max(1, perMinute)), 1_000);
}

/* ---------- Shared per-minute budget ---------- */

/** Something that atomically counts sends in a window and returns the new total. */
export type SendCounter = { increment(key: string, ttlSeconds: number): Promise<number> };

export type SendBudget = {
  /** Reserve one send in the current clock minute; false when the minute's allowance is spent. */
  take(): Promise<boolean>;
  /** Where the budget is counted: shared (Redis) or this process only. */
  readonly scope: () => "shared" | "local";
};

type LocalWindow = { window: number; count: number };
const LOCAL_KEY = Symbol.for("yuyu.outboxSendBudget");

function localWindow(): LocalWindow {
  const store = globalThis as typeof globalThis & { [LOCAL_KEY]?: LocalWindow };
  store[LOCAL_KEY] ??= { window: -1, count: 0 };
  return store[LOCAL_KEY]!;
}

/** For tests: forget this process's local window count. */
export function resetLocalSendBudget() {
  const local = localWindow();
  local.window = -1;
  local.count = 0;
}

/**
 * The budget for one pass. With a shared counter (Redis) every replica draws
 * from one allowance per clock minute, so the total stays under `perMinute`.
 * If the counter can't be reached, this pass falls back to a local allowance
 * of `min(perMinute, 20)` for the rest of the pass: a Redis outage never
 * stops password resets, and never sends faster than the historical rate per
 * process. Without Redis at all (development, a single replica), the local
 * allowance is the full rate.
 */
export function createSendBudget(options: { perMinute: number; counter: SendCounter | null; now?: () => number }): SendBudget {
  const now = options.now ?? Date.now;
  let scope: "shared" | "local" = options.counter ? "shared" : "local";
  let localLimit = options.counter ? Math.min(options.perMinute, DEFAULT_EMAIL_SEND_RATE_PER_MINUTE) : options.perMinute;

  function takeLocal(window: number) {
    const local = localWindow();
    if (local.window !== window) {
      local.window = window;
      local.count = 0;
    }
    if (local.count >= localLimit) return false;
    local.count += 1;
    return true;
  }

  return {
    scope: () => scope,
    async take() {
      const window = Math.floor(now() / 60_000);
      if (scope === "shared" && options.counter) {
        try {
          const used = await options.counter.increment(`yuyu:outbox:sent:${window}`, 120);
          return used <= options.perMinute;
        } catch {
          scope = "local";
          localLimit = Math.min(options.perMinute, DEFAULT_EMAIL_SEND_RATE_PER_MINUTE);
        }
      }
      return takeLocal(window);
    },
  };
}

let redis: Redis | null | undefined;

/** The shared counter when REDIS_URL is set (as production requires); null otherwise. */
export function redisSendCounter(): SendCounter | null {
  if (redis === undefined) {
    const url = process.env.REDIS_URL;
    if (!url || url === "memory://") {
      redis = null;
    } else {
      try {
        redis = new Redis(url, REDIS_FAIL_FAST_OPTIONS);
        redis.on("error", () => console.warn("[outbox] send-rate Redis client error"));
      } catch {
        redis = null;
      }
    }
  }
  const client = redis;
  if (!client) return null;
  return {
    async increment(key, ttlSeconds) {
      const [[incrError, count], [expireError]] = (await client.multi().incr(key).expire(key, ttlSeconds).exec()) ?? [[new Error("no reply"), 0], [null, 0]];
      if (incrError || expireError) throw incrError ?? expireError;
      return Number(count);
    },
  };
}

/* ---------- SMTP connection errors ---------- */

const CONNECTION_CODES = new Set(["EAUTH", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ETLS", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"]);

/**
 * A login or connection failure (or a server refusing service, SMTP 421/454),
 * as opposed to a problem with one message. The batch stops at the first one
 * and the message goes back to the queue without using an attempt, so a
 * provider lockout is not prolonged by retrying the whole queue.
 */
export function isSmtpConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, responseCode, name } = error as { code?: unknown; responseCode?: unknown; name?: unknown };
  if (name === "EmailTransportUnavailableError") return true;
  if (typeof code === "string" && CONNECTION_CODES.has(code)) return true;
  return responseCode === 421 || responseCode === 454;
}

/** System codes for a connection that was never made. */
const NEVER_CONNECTED_CODES = new Set(["ECONNREFUSED", "EDNS", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ETLS"]);
/** Timeouts that happen before the session can carry a message. */
const SETUP_TIMEOUTS = new Set(["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"]);
/** SMTP commands sent before any message: greeting, hello, TLS upgrade and login. */
const SETUP_COMMAND = /^(EHLO|HELO|LHLO|STARTTLS|AUTH\b)/;

/**
 * Of the errors `isSmtpConnectionError` accepts, those that certainly
 * happened before the current message was handed to the server: the login,
 * a connection that never opened, or a refusal during the greeting or hello.
 * Only these put the message back without using an attempt. A reset, timeout
 * or 421 while the message was being sent may be caused by the message, or
 * hide a message the server already accepted, so those use an attempt
 * (lib/outbox.ts) and the message cannot block the queue or be resent forever.
 */
export function isSmtpErrorBeforeMessage(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, originalCode, responseCode, name, command, timeoutType, message } = error as Record<string, unknown>;
  if (name === "EmailTransportUnavailableError") return true;
  if (code === "EAUTH") return true;
  if ((typeof code === "string" && NEVER_CONNECTED_CODES.has(code)) || (typeof originalCode === "string" && NEVER_CONNECTED_CODES.has(originalCode))) return true;
  if (code === "ETIMEDOUT" && typeof timeoutType === "string" && SETUP_TIMEOUTS.has(timeoutType)) return true;
  if (responseCode !== 421 && responseCode !== 454) return false;
  // A 421 greeting ("service not available") is reported against the connection itself.
  return (typeof command === "string" && SETUP_COMMAND.test(command)) || (typeof message === "string" && message.startsWith("Invalid greeting"));
}
