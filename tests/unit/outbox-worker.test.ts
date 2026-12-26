import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(),
  purge: vi.fn(),
  started: vi.fn(),
  success: vi.fn(),
  failure: vi.fn(),
  webhooks: vi.fn(),
  integrations: vi.fn(),
  wallet: vi.fn(),
  push: vi.fn(),
  pooled: vi.fn(),
  rate: vi.fn(),
  retention: vi.fn(),
  bounceMailbox: vi.fn(),
}));
vi.mock("@/lib/outbox", () => ({ deliverOutboxBatchWithCount: mocks.deliver }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/email/transporter", () => ({
  withPooledEmailTransport: async <T,>(fn: () => Promise<T>) => {
    mocks.pooled();
    return fn();
  },
}));
vi.mock("@/lib/email/sendRate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/sendRate")>()),
  getEmailSendRate: mocks.rate,
  redisSendCounter: () => null,
}));
vi.mock("@/lib/webhooks/delivery", () => ({ deliverWebhookBatch: mocks.webhooks }));
vi.mock("@/lib/integrations/worker", () => ({ runIntegrationSyncBatch: mocks.integrations }));
vi.mock("@/lib/wallet/updates", () => ({ runWalletUpdates: mocks.wallet }));
vi.mock("@/lib/push/worker", () => ({ runPushDelivery: mocks.push }));
vi.mock("@/lib/retention", () => ({ purgeExpiredOperationalData: mocks.purge }));
vi.mock("@/lib/retention/job", () => ({ runRetentionPolicies: mocks.retention }));
vi.mock("@/lib/email/bounceMailbox", () => ({ pollBounceMailbox: mocks.bounceMailbox }));
vi.mock("@/lib/operationalHeartbeat", () => ({
  recordOutboxSchedulerStarted: mocks.started,
  recordOutboxSchedulerSuccess: mocks.success,
  recordOutboxSchedulerFailure: mocks.failure,
}));

import { drainOutbox, OUTBOX_DRAIN_BUDGET_MS, runIntegrationPass, runOutboxScheduler, runWebhookPass } from "@/lib/outboxWorker";
import { DEFAULT_EMAIL_SEND_RATE_PER_MINUTE, resetLocalSendBudget, type SendCounter } from "@/lib/email/sendRate";

describe("outbox scheduler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.started.mockResolvedValue(undefined);
    mocks.success.mockResolvedValue(undefined);
    mocks.failure.mockResolvedValue(undefined);
    mocks.deliver.mockResolvedValue({ sent: 2, failed: 0, due: 2, stopped: null });
    mocks.rate.mockResolvedValue({ perMinute: DEFAULT_EMAIL_SEND_RATE_PER_MINUTE, source: "default" });
    resetLocalSendBudget();
    mocks.purge.mockResolvedValue({ verificationTokens: 1 });
    mocks.webhooks.mockResolvedValue({ delivered: 1, failed: 0 });
    mocks.integrations.mockResolvedValue({ synced: 1, failed: 0, written: 3, deleted: 0 });
    mocks.wallet.mockResolvedValue({ checked: 0, changed: 0, pushed: 0, patched: 0, failed: 0 });
    mocks.push.mockResolvedValue({ sent: 0, failed: 0, retried: 0, dropped: 0, removedDevices: 0, digests: 0 });
    mocks.retention.mockResolvedValue(null);
    mocks.bounceMailbox.mockResolvedValue({ status: "disabled" });
  });

  it("polls the bounce mailbox beside the drain and reports it only when it is on", async () => {
    const result = await runOutboxScheduler();
    expect(mocks.bounceMailbox).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty("bounceMailbox");
    mocks.bounceMailbox.mockResolvedValue({ status: "ok", read: 2, recorded: 1 });
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, bounceMailbox: { status: "ok", read: 2, recorded: 1 } });
    // A poll that fails never fails the pass.
    mocks.bounceMailbox.mockRejectedValue(new Error("imap"));
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2 });
    expect(mocks.failure).not.toHaveBeenCalled();
  });

  it("never waits for a slow bounce mailbox poll past its limit", async () => {
    vi.useFakeTimers();
    try {
      mocks.bounceMailbox.mockReturnValue(new Promise(() => undefined));
      const pass = runOutboxScheduler();
      await vi.advanceTimersByTimeAsync(46_000);
      const result = await pass;
      expect(result).toMatchObject({ sent: 2 });
      expect(result).not.toHaveProperty("bounceMailbox");
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the daily retention job in the pass and never lets it fail the pass", async () => {
    const day = { notices: 1, targets: 2, rows: 40, auditEntriesDeleted: 0, failed: 0, complete: true };
    mocks.retention.mockResolvedValue(day);
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, retention: day });
    mocks.retention.mockRejectedValue(new Error("retention unavailable"));
    const result = await runOutboxScheduler();
    expect(result).toMatchObject({ sent: 2 });
    expect(result).not.toHaveProperty("retention");
    expect(mocks.success).toHaveBeenCalledTimes(2);
    expect(mocks.failure).not.toHaveBeenCalled();
  });

  it("does not make heartbeat observability a delivery dependency", async () => {
    mocks.started.mockRejectedValue(new Error("heartbeat unavailable"));
    mocks.success.mockRejectedValue(new Error("heartbeat unavailable"));
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, failed: 0 });
    expect(mocks.deliver).toHaveBeenCalled();
    expect(mocks.purge).toHaveBeenCalled();
  });

  it("records a metadata-only scheduler failure and rethrows for the protected route", async () => {
    const error = new Error("delivery failed");
    mocks.deliver.mockRejectedValue(error);
    await expect(runOutboxScheduler()).rejects.toBe(error);
    expect(mocks.failure).toHaveBeenCalledWith(error);
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it("runs organisation webhook deliveries in the same pass without letting them fail it", async () => {
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, webhooks: { delivered: 1, failed: 0 } });
    mocks.webhooks.mockRejectedValue(new Error("webhook table unavailable"));
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, webhooks: { delivered: 0, failed: 0 } });
    expect(mocks.purge).toHaveBeenCalledTimes(2);
    expect(mocks.failure).not.toHaveBeenCalled();
  });

  it("runs integration syncs in the same pass without letting them fail it", async () => {
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, integrations: { synced: 1, written: 3 } });
    mocks.integrations.mockRejectedValue(new Error("integration table unavailable"));
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, integrations: { synced: 0, failed: 0, written: 0, deleted: 0 } });
    expect(mocks.failure).not.toHaveBeenCalled();
  });

  it("lets the in-process worker drain email without waiting for integration syncs", async () => {
    let release!: () => void;
    mocks.integrations.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ synced: 1, failed: 0, written: 1, deleted: 0 }); }));
    const slow = runIntegrationPass();
    await expect(runOutboxScheduler({ webhooks: false, integrations: false })).resolves.toMatchObject({ sent: 2, failed: 0 });
    // A second caller shares the running pass instead of starting another.
    const shared = runIntegrationPass();
    expect(mocks.integrations).toHaveBeenCalledTimes(1);
    release();
    await expect(Promise.all([slow, shared])).resolves.toEqual([{ synced: 1, failed: 0, written: 1, deleted: 0 }, { synced: 1, failed: 0, written: 1, deleted: 0 }]);
  });

  it("runs wallet pass updates in the same pass without letting them fail it", async () => {
    mocks.wallet.mockResolvedValue({ checked: 3, changed: 1, pushed: 2, patched: 1, failed: 0 });
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, wallet: { checked: 3, pushed: 2 } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.wallet.mockRejectedValue(new Error("wallet table unavailable"));
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, wallet: { checked: 0, failed: 0 } });
    errors.mockRestore();
    expect(mocks.failure).not.toHaveBeenCalled();
    // The in-process worker gives wallet updates their own timer.
    mocks.wallet.mockClear();
    await runOutboxScheduler({ webhooks: false, wallet: false });
    expect(mocks.wallet).not.toHaveBeenCalled();
  });

  it("runs push notifications in the same pass without letting them fail it", async () => {
    mocks.push.mockResolvedValue({ sent: 4, failed: 1, retried: 0, dropped: 0, removedDevices: 1, digests: 2 });
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, push: { sent: 4, removedDevices: 1, digests: 2 } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.push.mockRejectedValue(new Error("push table unavailable"));
    await expect(runOutboxScheduler()).resolves.toMatchObject({ sent: 2, push: { sent: 0, failed: 0 } });
    errors.mockRestore();
    expect(mocks.failure).not.toHaveBeenCalled();
    // The in-process worker gives push its own timer.
    mocks.push.mockClear();
    await runOutboxScheduler({ webhooks: false, push: false });
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("lets the in-process worker drain email without waiting for webhooks", async () => {
    let release!: () => void;
    mocks.webhooks.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ delivered: 1, failed: 0 }); }));
    const slowWebhooks = runWebhookPass();
    // Email finishes while a slow webhook pass is still running.
    await expect(runOutboxScheduler({ webhooks: false })).resolves.toMatchObject({ sent: 2, failed: 0 });
    // A second caller shares the running webhook pass instead of starting another.
    const shared = runWebhookPass();
    expect(mocks.webhooks).toHaveBeenCalledTimes(1);
    release();
    await expect(Promise.all([slowWebhooks, shared])).resolves.toEqual([{ delivered: 1, failed: 0 }, { delivered: 1, failed: 0 }]);
  });
});

type Reserve = { reserve?: () => Promise<boolean> };

/** A fake clock: `sleep` advances it, so pacing is measured without real waiting. */
function fakeClock(start = 0) {
  const clock = { t: start, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; } };
  return clock;
}

/** A queue of `total` messages; each send calls the worker's reserve first, as the real batch does. */
function fakeQueue(total: number, options: { sendMs?: number; clock?: ReturnType<typeof fakeClock> } = {}) {
  const queue = { remaining: total, sent: 0 };
  mocks.deliver.mockImplementation(async (limit: number, opts: Reserve = {}) => {
    const due = Math.min(limit, queue.remaining);
    let sent = 0;
    let stopped: "budget" | null = null;
    for (let i = 0; i < due; i += 1) {
      if (opts.reserve && !(await opts.reserve())) {
        stopped = "budget";
        break;
      }
      if (options.clock && options.sendMs) options.clock.t += options.sendMs;
      queue.remaining -= 1;
      queue.sent += 1;
      sent += 1;
    }
    return { sent, failed: 0, due, stopped };
  });
  return queue;
}

/** A shared counter like Redis INCR: one store for every "replica". */
function sharedCounter(): SendCounter & { store: Map<string, number> } {
  const store = new Map<string, number>();
  return {
    store,
    async increment(key) {
      const next = (store.get(key) ?? 0) + 1;
      store.set(key, next);
      return next;
    },
  };
}

describe("outbox drain", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLocalSendBudget();
    mocks.rate.mockResolvedValue({ perMinute: DEFAULT_EMAIL_SEND_RATE_PER_MINUTE, source: "default" });
  });

  it("sends the default 20 a minute over one pooled connection, about a second apart", async () => {
    const clock = fakeClock();
    const queue = fakeQueue(100);
    await expect(drainOutbox({ counter: null, now: clock.now, sleep: clock.sleep })).resolves.toEqual({ sent: 20, failed: 0 });
    expect(queue.remaining).toBe(80);
    expect(mocks.pooled).toHaveBeenCalledTimes(1);
    expect(mocks.deliver).toHaveBeenCalledWith(20, expect.objectContaining({ reserve: expect.any(Function) }));
    // 19 gaps of one second between 20 sends.
    expect(clock.t).toBe(19_000);
  });

  it("reads the configured rate each pass and spreads it over the minute", async () => {
    mocks.rate.mockResolvedValue({ perMinute: 45, source: "database" });
    const clock = fakeClock();
    fakeQueue(100);
    // Below 60 a minute, sends are one second apart: the 40-second pass fits 40 of the 45.
    await expect(drainOutbox({ counter: null, now: clock.now, sleep: clock.sleep })).resolves.toEqual({ sent: 40, failed: 0 });
    expect(mocks.rate).toHaveBeenCalledTimes(1);
  });

  it("stops when the queue is empty", async () => {
    const clock = fakeClock();
    const queue = fakeQueue(7);
    await expect(drainOutbox({ perMinute: 240, counter: null, now: clock.now, sleep: clock.sleep })).resolves.toEqual({ sent: 7, failed: 0 });
    expect(queue.remaining).toBe(0);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it("never sends more than the per-minute rate, however long the pass", async () => {
    const clock = fakeClock();
    fakeQueue(1_000);
    await expect(drainOutbox({ perMinute: 30, counter: null, budgetMs: 60_000, now: clock.now, sleep: clock.sleep })).resolves.toEqual({ sent: 30, failed: 0 });
  });

  it("stops at the time budget, leaving the rest for the next pass", async () => {
    const clock = fakeClock();
    const queue = fakeQueue(1_000);
    // 240 a minute is 250 ms apart: a 40-second pass sends 160.
    await expect(drainOutbox({ perMinute: 240, counter: null, now: clock.now, sleep: clock.sleep })).resolves.toEqual({ sent: 160, failed: 0 });
    expect(queue.remaining).toBe(840);
    expect(clock.t).toBeLessThan(OUTBOX_DRAIN_BUDGET_MS);
  });

  it("stops the pass at an SMTP login or connection failure", async () => {
    mocks.deliver.mockResolvedValue({ sent: 3, failed: 1, due: 20, stopped: "connection" });
    await expect(drainOutbox({ perMinute: 240, counter: null })).resolves.toEqual({ sent: 3, failed: 1 });
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it("backs off after a batch in which every send failed (mail server down)", async () => {
    mocks.deliver.mockResolvedValue({ sent: 0, failed: 20, due: 20, stopped: null });
    await expect(drainOutbox({ perMinute: 20, counter: null })).resolves.toEqual({ sent: 0, failed: 20 });
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it("keeps draining past batches that contained dropped messages", async () => {
    mocks.deliver
      .mockResolvedValueOnce({ sent: 15, failed: 0, due: 20, stopped: null })
      .mockResolvedValueOnce({ sent: 0, failed: 0, due: 20, stopped: null })
      .mockResolvedValueOnce({ sent: 4, failed: 0, due: 4, stopped: null });
    await expect(drainOutbox({ perMinute: 20, counter: null })).resolves.toEqual({ sent: 19, failed: 0 });
    expect(mocks.deliver).toHaveBeenCalledTimes(3);
  });

  it("keeps the total under the rate across replicas sharing one counter", async () => {
    const counter = sharedCounter();
    const clock = fakeClock(5 * 60_000);
    const queue = fakeQueue(1_000);
    const replicas = await Promise.all([1, 2, 3].map(() => drainOutbox({ perMinute: 50, counter, now: clock.now, sleep: async () => undefined })));
    const total = replicas.reduce((sum, result) => sum + result.sent, 0);
    expect(total).toBe(50);
    expect(queue.sent).toBe(50);
    expect(counter.store.get("yuyu:outbox:sent:5")).toBeGreaterThanOrEqual(50);
  });

  it("falls back to at most 20 a minute in this process when the shared counter fails", async () => {
    const failing: SendCounter = { increment: async () => { throw new Error("redis down"); } };
    const clock = fakeClock();
    fakeQueue(1_000);
    await expect(drainOutbox({ perMinute: 240, counter: failing, now: clock.now, sleep: clock.sleep })).resolves.toEqual({ sent: 20, failed: 0 });
  });

  it("at 4 a second, sends 3,000 emails in under 25 minutes with one pass a minute", async () => {
    const clock = fakeClock();
    const counter = sharedCounter();
    // Each send itself takes 30 ms on the pooled connection.
    const queue = fakeQueue(3_000, { clock, sendMs: 30 });
    let minutes = 0;
    while (queue.remaining > 0 && minutes < 60) {
      clock.t = minutes * 60_000;
      await drainOutbox({ perMinute: 240, counter, now: clock.now, sleep: clock.sleep });
      minutes += 1;
    }
    expect(queue.remaining).toBe(0);
    expect(minutes).toBeLessThan(25);
    for (const used of counter.store.values()) expect(used).toBeLessThanOrEqual(241);
  });
});
