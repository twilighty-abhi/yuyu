import "server-only";

import { deliverOutboxBatchWithCount } from "@/lib/outbox";
import {
  recordOutboxSchedulerFailure,
  recordOutboxSchedulerStarted,
  recordOutboxSchedulerSuccess,
} from "@/lib/operationalHeartbeat";
import { purgeExpiredOperationalData } from "@/lib/retention";
import { flushPageAnalytics } from "@/lib/pageAnalytics/flush";
import { flushFormAnalytics, flushGroupFormAnalytics } from "@/lib/formAnalytics/flush";
import { processDueAccountDeletions } from "@/lib/core/accountDeletion";
import { runRetentionPolicies } from "@/lib/retention/job";
import { logOpsError } from "@/lib/opsAlerts";
import { deliverWebhookBatch } from "@/lib/webhooks/delivery";
import { runIntegrationSyncBatch, type IntegrationPassResult } from "@/lib/integrations/worker";
import { runWalletUpdates, type WalletUpdateResult } from "@/lib/wallet/updates";
import { runPushDelivery, type PushPassResult } from "@/lib/push/worker";
import { withPooledEmailTransport } from "@/lib/email/transporter";
import { pollBounceMailbox } from "@/lib/email/bounceMailbox";
import { createSendBudget, getEmailSendRate, redisSendCounter, sendSpacingMs, type SendCounter } from "@/lib/email/sendRate";

const OUTBOX_WORKER_INTERVAL_MS = 60_000;
/** Most messages claimed in one batch inside a pass. */
export const OUTBOX_DRAIN_BATCH_MAX = 100;
/**
 * Upper bound on how long one pass keeps draining. Well under the one-minute
 * cadence and a typical proxy timeout for `POST /api/internal/outbox`;
 * overlapping passes (the worker and the external scheduler, or several
 * replicas) are safe because each message is claimed individually and every
 * pass draws on the same per-minute send budget.
 */
export const OUTBOX_DRAIN_BUDGET_MS = 40_000;

export type DrainOptions = {
  /** Emails per clock minute; read from instance settings when omitted. */
  perMinute?: number;
  /** Shared send counter; Redis when REDIS_URL is set when omitted, null for local only. */
  counter?: SendCounter | null;
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Deliver due email at the configured rate (docs/DECISIONS.md, 2026-12-22):
 * at most `perMinute` sends per clock minute across all replicas, spaced at
 * least sendSpacingMs apart within this pass, over one pooled SMTP connection.
 * The pass ends when nothing is due, the minute's allowance or the time budget
 * is spent, the SMTP login or connection fails, or a whole batch failed (the
 * mail server is likely down: wait for the next pass rather than burn through
 * the retry schedule of the entire queue). Transactional kinds still go first.
 */
export async function drainOutbox(options: DrainOptions = {}) {
  const perMinute = options.perMinute ?? (await getEmailSendRate()).perMinute;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const deadline = now() + (options.budgetMs ?? OUTBOX_DRAIN_BUDGET_MS);
  const spacing = sendSpacingMs(perMinute);
  const budget = createSendBudget({ perMinute, counter: options.counter === undefined ? redisSendCounter() : options.counter, now });
  const batch = Math.min(perMinute, OUTBOX_DRAIN_BATCH_MAX);
  let lastSendAt = Number.NEGATIVE_INFINITY;

  // Spend from the minute's allowance first, so a spent allowance ends the pass
  // without waiting; then keep the spacing from the previous send.
  const reserve = async () => {
    const wait = Math.max(0, lastSendAt + spacing - now());
    if (now() + wait >= deadline) return false;
    if (!(await budget.take())) return false;
    if (wait > 0) await sleep(wait);
    lastSendAt = now();
    return true;
  };

  return withPooledEmailTransport(async () => {
    let sent = 0;
    let failed = 0;
    for (;;) {
      const result = await deliverOutboxBatchWithCount(batch, { reserve });
      sent += result.sent;
      failed += result.failed;
      if (result.stopped) break;
      if (result.due < batch) break;
      if (result.sent === 0 && result.failed > 0) break;
      if (now() >= deadline) break;
    }
    return { sent, failed };
  });
}

type OutboxWorkerState = {
  started?: boolean;
  running?: boolean;
  timer?: ReturnType<typeof setInterval>;
  webhookTimer?: ReturnType<typeof setInterval>;
  integrationTimer?: ReturnType<typeof setInterval>;
  walletTimer?: ReturnType<typeof setInterval>;
  pushTimer?: ReturnType<typeof setInterval>;
};

function workerState() {
  return globalThis as typeof globalThis & {
    __yuyuOutboxWorker?: OutboxWorkerState;
    __yuyuWebhookPass?: Promise<WebhookPassResult>;
    __yuyuIntegrationPass?: Promise<IntegrationPassResult>;
    __yuyuWalletPass?: Promise<WalletUpdateResult>;
    __yuyuPushPass?: Promise<PushPassResult>;
  };
}

type WebhookPassResult = { delivered: number; failed: number };

/**
 * One organisation-webhook delivery pass, never more than one at a time in
 * this process (a second caller shares the running pass). It never throws.
 * Webhooks run beside the email drain, not after it: slow receivers can take
 * most of a minute (25 deliveries, 5 at a time, 10 s timeout) and must never
 * delay email or the next email pass.
 */
export function runWebhookPass(): Promise<WebhookPassResult> {
  const runtime = workerState();
  if (runtime.__yuyuWebhookPass) return runtime.__yuyuWebhookPass;
  const pass = deliverWebhookBatch()
    .catch((error: unknown): WebhookPassResult => {
      logOpsError("[webhooks] delivery pass failed", { level: "error", source: "webhooks", title: "Webhook delivery pass failed", error });
      return { delivered: 0, failed: 0 };
    })
    .finally(() => {
      runtime.__yuyuWebhookPass = undefined;
    });
  runtime.__yuyuWebhookPass = pass;
  return pass;
}

/** How long a scheduler pass waits for the bounce mailbox poll, counted from the start of the pass. */
export const BOUNCE_MAILBOX_WAIT_MS = 45_000;

/** The promise's value if it settles within `ms`, otherwise null (the promise carries on). */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.race([promise, Promise.resolve(null)]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * One integration sync pass (lib/integrations/worker.ts, docs/INTEGRATIONS.md),
 * never more than one at a time in this process. It never throws. Like
 * webhooks it runs beside the email drain: a slow outside service must never
 * delay email.
 */
export function runIntegrationPass(): Promise<IntegrationPassResult> {
  const runtime = workerState();
  if (runtime.__yuyuIntegrationPass) return runtime.__yuyuIntegrationPass;
  const pass = runIntegrationSyncBatch()
    .catch((error: unknown): IntegrationPassResult => {
      logOpsError("[integrations] sync pass failed", { level: "error", source: "integrations", title: "Integration sync pass failed", error });
      return { synced: 0, failed: 0, written: 0, deleted: 0 };
    })
    .finally(() => {
      runtime.__yuyuIntegrationPass = undefined;
    });
  runtime.__yuyuIntegrationPass = pass;
  return pass;
}

/**
 * One wallet pass update pass (lib/wallet/updates.ts), never more than one at
 * a time in this process. It never throws and does nothing unless the super
 * admin turned live updates on. Like webhooks it runs beside the email
 * drain: Apple and Google can be slow and must never delay email.
 */
export function runWalletUpdatePass(): Promise<WalletUpdateResult> {
  const runtime = workerState();
  if (runtime.__yuyuWalletPass) return runtime.__yuyuWalletPass;
  const pass = runWalletUpdates()
    .catch((error: unknown): WalletUpdateResult => {
      logOpsError("[wallet] update pass failed", { level: "error", source: "wallet", title: "Wallet pass update pass failed", error });
      return { checked: 0, changed: 0, pushed: 0, patched: 0, failed: 0 };
    })
    .finally(() => {
      runtime.__yuyuWalletPass = undefined;
    });
  runtime.__yuyuWalletPass = pass;
  return pass;
}

/**
 * One push notification pass (lib/push/worker.ts, docs/PUSH_NOTIFICATIONS.md),
 * never more than one at a time in this process. It never throws and does
 * nothing unless a super admin turned web push on. Like webhooks it runs
 * beside the email drain and outside the email send rate: push services can
 * be slow and must never delay email.
 */
export function runPushPass(): Promise<PushPassResult> {
  const runtime = workerState();
  if (runtime.__yuyuPushPass) return runtime.__yuyuPushPass;
  const pass = runPushDelivery()
    .catch((error: unknown): PushPassResult => {
      logOpsError("[push] delivery pass failed", { level: "error", source: "push", title: "Push notification pass failed", error });
      return { sent: 0, failed: 0, retried: 0, dropped: 0, removedDevices: 0, digests: 0 };
    })
    .finally(() => {
      runtime.__yuyuPushPass = undefined;
    });
  runtime.__yuyuPushPass = pass;
  return pass;
}

/**
 * Runs one complete delivery/retention pass and records its operational
 * state. `POST /api/internal/outbox` runs webhooks in the same call (beside
 * the email drain); the in-process worker gives webhooks their own timer.
 */
export async function runOutboxScheduler(options: { webhooks?: boolean; integrations?: boolean; wallet?: boolean; push?: boolean } = {}) {
  // Heartbeat persistence is observability, not part of the delivery commit.
  // A heartbeat-table issue must not stop otherwise healthy queue processing.
  await recordOutboxSchedulerStarted().catch(() => undefined);
  const webhookPass = options.webhooks === false ? null : runWebhookPass();
  const integrationPass = options.integrations === false ? null : runIntegrationPass();
  const walletPass = options.wallet === false ? null : runWalletUpdatePass();
  const pushPass = options.push === false ? null : runPushPass();
  // The bounce mailbox (docs/EMAIL_BOUNCES.md, source 2) is read beside the
  // email drain, at most once a minute by one replica; it never throws. A
  // slow IMAP server never holds the pass past BOUNCE_MAILBOX_WAIT_MS: the
  // poll then finishes on its own (its lease keeps the next one out).
  const passStarted = Date.now();
  const bounceMailboxPoll = pollBounceMailbox().catch(() => null);
  try {
    const result = await drainOutbox();
    // Organisation webhooks and integration syncs never fail the email pass.
    const webhooks = webhookPass ? await webhookPass : undefined;
    const integrations = integrationPass ? await integrationPass : undefined;
    // Wallet pass updates never fail the email pass either.
    const wallet = walletPass ? await walletPass : undefined;
    // Push notifications never fail the email pass either.
    const push = pushPass ? await pushPass : undefined;
    const bounceMailbox = await settleWithin(bounceMailboxPoll, BOUNCE_MAILBOX_WAIT_MS - (Date.now() - passStarted));
    const purged = await purgeExpiredOperationalData();
    // Page visit counters (lib/pageAnalytics/flush.ts) never fail the pass.
    const pageVisits = await flushPageAnalytics();
    // Registration form counters (lib/formAnalytics/flush.ts) never fail the pass either.
    const formFunnel = await flushFormAnalytics();
    // And event group forms' counters, into their own tables (docs/EVENT_GROUPS.md).
    const groupFormFunnel = await flushGroupFormAnalytics();
    // Accounts whose deletion grace period ended (lib/core/accountDeletion.ts); never fails the pass.
    const accountDeletions = await processDueAccountDeletions().catch(() => null);
    // Retention policies (lib/retention/job.ts): daily work, one read when done; never fails the pass.
    const retention = await runRetentionPolicies().catch(() => null);
    await recordOutboxSchedulerSuccess(result).catch(() => undefined);
    return { ...result, ...(webhooks ? { webhooks } : {}), ...(integrations ? { integrations } : {}), ...(wallet ? { wallet } : {}), ...(push ? { push } : {}), ...(bounceMailbox && bounceMailbox.status !== "disabled" ? { bounceMailbox } : {}), purged, pageVisits, formFunnel, groupFormFunnel, ...(accountDeletions ? { accountDeletions } : {}), ...(retention ? { retention } : {}) };
  } catch (error) {
    await recordOutboxSchedulerFailure(error).catch(() => undefined);
    throw error;
  }
}

/**
 * Start one polling worker per Node.js process. Queue row claims make this safe
 * across replicas; the singleton guard avoids duplicate timers during dev HMR.
 * Email, webhooks, integration syncs, wallet pass updates and push
 * notifications have separate timers, so none waits for another.
 */
export function startOutboxWorker() {
  const runtime = workerState();
  if (runtime.__yuyuOutboxWorker?.started) return;

  const state: OutboxWorkerState = { started: true, running: false };
  runtime.__yuyuOutboxWorker = state;

  const tick = async () => {
    if (state.running) return;
    state.running = true;
    try {
      await runOutboxScheduler({ webhooks: false, integrations: false, wallet: false, push: false });
    } catch (error) {
      // Failure metadata is persisted separately without exception text.
      logOpsError("[outbox worker] scheduler run failed", { level: "error", source: "outbox worker", title: "Scheduler run failed", error });
    } finally {
      state.running = false;
    }
  };

  void tick();
  void runWebhookPass();
  void runIntegrationPass();
  void runWalletUpdatePass();
  void runPushPass();
  state.timer = setInterval(() => {
    void tick();
  }, OUTBOX_WORKER_INTERVAL_MS);
  state.timer.unref?.();
  state.webhookTimer = setInterval(() => {
    void runWebhookPass();
  }, OUTBOX_WORKER_INTERVAL_MS);
  state.webhookTimer.unref?.();
  state.integrationTimer = setInterval(() => {
    void runIntegrationPass();
  }, OUTBOX_WORKER_INTERVAL_MS);
  state.integrationTimer.unref?.();
  state.walletTimer = setInterval(() => {
    void runWalletUpdatePass();
  }, OUTBOX_WORKER_INTERVAL_MS);
  state.walletTimer.unref?.();
  state.pushTimer = setInterval(() => {
    void runPushPass();
  }, OUTBOX_WORKER_INTERVAL_MS);
  state.pushTimer.unref?.();
}
