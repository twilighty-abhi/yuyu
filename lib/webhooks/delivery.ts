import "server-only";

import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Prisma, WebhookDeliveryStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { recordAuditEvent } from "@/lib/audit";
import { decryptWebhookSecret } from "@/lib/webhooks/secrets";
import { webhookSignatureHeader } from "@/lib/webhooks/signature";
import {
  pinnedLookup,
  resolveWebhookTarget,
  webhookHostLabel,
  webhookPrivateTargetsAllowed,
  WebhookTargetBlockedError,
} from "@/lib/webhooks/urlSafety";
import { redactAlertText } from "@/lib/opsAlerts";
import { markOrganisationsServed } from "@/lib/deliveryTurn";
import { pauseEndpointIfCreatorLostAccess } from "@/lib/core/memberAccessCleanup";

/**
 * Webhook delivery worker (docs/WEBHOOKS.md#delivery-and-retries).
 *
 * Runs on its own one-minute timer beside the outbox email drain
 * (lib/outboxWorker.ts) and in the `POST /api/internal/outbox` recovery
 * route. Rows are claimed with `FOR UPDATE SKIP LOCKED` and finished under a
 * lease (`lockedAt`), so concurrent replicas never deliver the same attempt
 * twice. Each pass takes turns between organisations, so one organisation's
 * backlog or slow receiver cannot hold back another's deliveries.
 */

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_MAX_PAYLOAD_BYTES = 256 * 1024;
export const WEBHOOK_MAX_ATTEMPTS = 8;
export const WEBHOOK_AUTO_DISABLE_AFTER = 20;
export const WEBHOOK_AUTO_DISABLED_REASON = "auto_disabled";
const STALE_LEASE_MS = 5 * 60_000;
const BATCH_SIZE = 25;
const CONCURRENCY = 5;
/**
 * A 2xx that takes longer than this after the request was sent (DNS, the
 * connection and TLS are not counted) still counts as delivered, but also as
 * a failure of the endpoint towards automatic disabling, and the delivery is
 * marked "Slow reply": a receiver that always answers just under the 10 s
 * timeout would otherwise hold delivery slots forever.
 */
export const WEBHOOK_SLOW_SUCCESS_MS = 5_000;
const RESPONSE_EXCERPT_BYTES = 512;
const USER_AGENT = "Yuyu-Webhooks/1";

/** Nominal wait after failed attempt n (1-based): 1 m, 5 m, 30 m, 1 h, 3 h, 6 h, 12 h ≈ 22.6 h in total. */
export const WEBHOOK_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000, 3 * 60 * 60_000, 6 * 60 * 60_000, 12 * 60 * 60_000] as const;

/** Backoff with ±20% jitter so many endpoints that failed together do not retry in lockstep. */
export function webhookRetryDelayMs(failedAttempt: number, random: () => number = Math.random) {
  const index = Math.min(Math.max(failedAttempt, 1), WEBHOOK_RETRY_DELAYS_MS.length) - 1;
  const base = WEBHOOK_RETRY_DELAYS_MS[index]!;
  const jitter = 0.8 + Math.min(Math.max(random(), 0), 1) * 0.4;
  return Math.round(base * jitter);
}

export class WebhookDeliveryError extends Error {
  override name = "WebhookDeliveryError";
  constructor(message: string, readonly permanent = false) {
    super(message);
  }
}

/** Short, UI-safe reason. Never contains the URL, a secret, or more than a body excerpt. */
export function describeWebhookFailure(error: unknown) {
  if (error instanceof WebhookTargetBlockedError) return "Blocked: the host is private, reserved or not allowed";
  if (error instanceof WebhookDeliveryError) return error.message;
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Host not found";
    case "ECONNREFUSED":
      return "Connection refused";
    case "ECONNRESET":
      return "Connection reset";
    case "ETIMEDOUT":
      return "Timed out";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "Host unreachable";
    default:
      if (/^(ERR_TLS|CERT_|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|ERR_SSL)/.test(code)) return `TLS error (${code})`;
      return /^[A-Z0-9_]{1,40}$/.test(code) ? `Network error (${code})` : "Network error";
  }
}

function sanitizeExcerpt(raw: Buffer) {
  const text = raw.toString("utf8").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text ? redactAlertText(text, 120) : "";
}

/** `responseTimeMs`: the whole attempt, from DNS to the response. `replyMs`: from the moment the request was sent to the response. */
export type WebhookHttpResult = { statusCode: number; responseTimeMs: number; replyMs: number; excerpt: string };

/**
 * POST with a hard timeout, no redirects (Node's http client never follows
 * them; a 3xx is reported as a failure) and a socket pinned to the vetted
 * address. Only a short response excerpt is read.
 */
export async function postWebhook(params: { url: string; body: string; headers: Record<string, string>; timeoutMs?: number }): Promise<WebhookHttpResult> {
  const allowPrivate = webhookPrivateTargetsAllowed();
  const body = Buffer.from(params.body, "utf8");
  if (body.length > WEBHOOK_MAX_PAYLOAD_BYTES) throw new WebhookDeliveryError("Payload too large", true);
  const started = performance.now();
  const timeoutMs = params.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const addresses = await Promise.race([
    resolveWebhookTarget(params.url, { allowPrivate }),
    new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(new WebhookDeliveryError(`Timed out after ${timeoutMs / 1000} s`)), { once: true })),
  ]);
  const target = new URL(params.url);
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const isHttps = target.protocol === "https:";
  const client = isHttps ? https : http;

  return await new Promise<WebhookHttpResult>((resolve, reject) => {
    let settled = false;
    let sentAt: number | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const request = client.request(
      {
        protocol: target.protocol,
        hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: "POST",
        agent: false,
        lookup: pinnedLookup(addresses) as unknown as net.LookupFunction,
        ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
        headers: { ...params.headers, "content-length": String(body.length) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () =>
          finish(() =>
            resolve({
              statusCode: response.statusCode ?? 0,
              responseTimeMs: Math.round(performance.now() - started),
              replyMs: Math.round(performance.now() - (sentAt ?? started)),
              excerpt: sanitizeExcerpt(Buffer.concat(chunks)),
            }),
          );
        response.on("data", (chunk: Buffer) => {
          if (size < RESPONSE_EXCERPT_BYTES) {
            chunks.push(chunk.subarray(0, RESPONSE_EXCERPT_BYTES - size));
            size += chunk.length;
          }
          if (size >= RESPONSE_EXCERPT_BYTES) {
            done();
            response.destroy();
          }
        });
        response.on("end", done);
        response.on("close", done);
        response.on("error", done);
      },
    );
    const timer = setTimeout(() => {
      finish(() => reject(new WebhookDeliveryError(`Timed out after ${timeoutMs / 1000} s`)));
      request.destroy();
    }, Math.max(1, timeoutMs - (performance.now() - started)));
    request.on("error", (error) => finish(() => reject(error)));
    // The whole body is handed to the socket: what follows is the receiver's time.
    request.on("finish", () => {
      sentAt = performance.now();
    });
    request.end(body);
  });
}

type ClaimedRow = {
  id: string;
  endpointId: string;
  organisationId: string;
  eventId: string;
  eventType: string;
  payload: Prisma.JsonValue;
  attempts: number;
  lockedAt: Date;
};

async function claimDeliveries(options: { limit: number; deliveryId?: string }) {
  const now = new Date();
  // `nextAttemptAt` is timestamp(3): a value written with sub-millisecond
  // precision is rounded, possibly up into the next millisecond, so a row
  // queued in this same millisecond counts as due.
  const dueBy = new Date(now.getTime() + 1);
  const byId = options.deliveryId ? Prisma.sql`AND w."id" = ${options.deliveryId}` : Prisma.empty;
  // Take turns between organisations: every organisation's oldest due row,
  // then every one's second, and so on; within a turn the organisation served
  // least recently goes first (DeliveryTurn), so with more organisations than
  // a pass holds each is still reached within a few passes. Rows another
  // worker holds are skipped.
  //
  // The rows are picked in a MATERIALIZED CTE, run exactly once. As an
  // `IN (subquery)` the planner may choose a nested loop that re-runs the
  // locking subquery for every row (it did when the table's statistics said
  // it was nearly empty); each re-run skips the rows this statement has just
  // claimed and takes the next ones, so one pass claimed every due row instead
  // of `limit`.
  return prisma.$queryRaw<ClaimedRow[]>`
    WITH "due" AS (
      SELECT w."id", w."nextAttemptAt", t."lastServedAt",
        ROW_NUMBER() OVER (PARTITION BY w."organisationId" ORDER BY w."nextAttemptAt", w."id") AS "turn"
      FROM "WebhookDelivery" AS w
      LEFT JOIN "DeliveryTurn" AS t ON t."queue" = 'webhook' AND t."organisationId" = w."organisationId"
      WHERE w."status" = 'PENDING' AND w."nextAttemptAt" <= ${sqlUtcTimestamp(dueBy)} ${byId}
    ), "picked" AS MATERIALIZED (
      SELECT w."id" FROM "WebhookDelivery" AS w
      JOIN "due" ON "due"."id" = w."id"
      WHERE w."status" = 'PENDING'
      ORDER BY "due"."turn", "due"."lastServedAt" ASC NULLS FIRST, "due"."nextAttemptAt", w."id"
      LIMIT ${options.limit}
      FOR UPDATE OF w SKIP LOCKED
    )
    UPDATE "WebhookDelivery" AS d
    SET "status" = 'PROCESSING', "lockedAt" = ${sqlUtcTimestamp(now)}, "attempts" = d."attempts" + 1, "lastAttemptAt" = ${sqlUtcTimestamp(now)}
    FROM "picked"
    WHERE d."id" = "picked"."id"
    RETURNING d."id", d."endpointId", d."organisationId", d."eventId", d."eventType", d."payload", d."attempts", d."lockedAt"
  `;
}

function leaseWhere(row: ClaimedRow) {
  return { id: row.id, status: WebhookDeliveryStatus.PROCESSING, lockedAt: row.lockedAt };
}

async function autoDisableEndpoint(endpoint: { id: string; organisationId: string; url: string }) {
  const now = new Date();
  const disabled = await prisma.webhookEndpoint.updateMany({
    where: { id: endpoint.id, enabled: true, consecutiveFailures: { gte: WEBHOOK_AUTO_DISABLE_AFTER } },
    data: { enabled: false, disabledReason: WEBHOOK_AUTO_DISABLED_REASON, disabledAt: now },
  });
  if (disabled.count !== 1) return;
  // Keep each queued delivery's own last failure ("Blocked: …", the HTTP
  // status) visible after the endpoint is switched off: it is usually the
  // reason the endpoint was disabled. Rows never attempted say why they stop.
  await prisma.$executeRaw`
    UPDATE "WebhookDelivery"
    SET "status" = 'FAILED',
        "lastError" = CASE WHEN "lastError" IS NULL THEN 'Endpoint disabled'
                           ELSE left('Endpoint disabled after: ' || "lastError", 300) END
    WHERE "endpointId" = ${endpoint.id} AND "status" = 'PENDING'`;
  await recordAuditEvent({
    action: "WEBHOOK_ENDPOINT_AUTO_DISABLED",
    organisationId: endpoint.organisationId,
    targetType: "WebhookEndpoint",
    targetId: endpoint.id,
    metadata: { host: webhookHostLabel(endpoint.url), consecutiveFailures: WEBHOOK_AUTO_DISABLE_AFTER },
  }).catch(() => undefined);
}

export type DeliveryOutcome = { id: string; ok: boolean; statusCode: number | null; error: string | null; responseTimeMs: number | null };

async function deliverClaimed(row: ClaimedRow): Promise<DeliveryOutcome> {
  const endpoint = await prisma.webhookEndpoint.findUnique({
    where: { id: row.endpointId },
    select: { id: true, organisationId: true, url: true, enabled: true, secretEncrypted: true, createdByUserId: true },
  });
  if (!endpoint || !endpoint.enabled) {
    await prisma.webhookDelivery.updateMany({ where: leaseWhere(row), data: { status: WebhookDeliveryStatus.FAILED, lockedAt: null, lastError: "Endpoint disabled" } });
    return { id: row.id, ok: false, statusCode: null, error: "Endpoint disabled", responseTimeMs: null };
  }
  // The member who answers for the endpoint must still manage webhooks here
  // (docs/PERMISSIONS.md, "When a member loses access"); otherwise it is
  // paused for review, as a role change would have done, and sends nothing.
  if (await pauseEndpointIfCreatorLostAccess(endpoint)) {
    await prisma.webhookDelivery.updateMany({ where: leaseWhere(row), data: { status: WebhookDeliveryStatus.FAILED, lockedAt: null, lastError: "Endpoint paused" } });
    return { id: row.id, ok: false, statusCode: null, error: "Endpoint paused", responseTimeMs: null };
  }

  let statusCode: number | null = null;
  let responseTimeMs: number | null = null;
  let replyMs: number | null = null;
  let failure: string | null = null;
  let permanent = false;
  let countsAgainstEndpoint = true;
  try {
    const secret = (() => {
      try {
        return decryptWebhookSecret(endpoint.secretEncrypted);
      } catch {
        countsAgainstEndpoint = false;
        throw new WebhookDeliveryError("Signing secret unreadable; rotate the secret", true);
      }
    })();
    const body = JSON.stringify(row.payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const result = await postWebhook({
      url: endpoint.url,
      body,
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-yuyu-event-id": row.eventId,
        "x-yuyu-event-type": row.eventType,
        "x-yuyu-signature": webhookSignatureHeader(secret, timestamp, body),
      },
    });
    statusCode = result.statusCode;
    responseTimeMs = result.responseTimeMs;
    replyMs = result.replyMs;
    if (statusCode < 200 || statusCode > 299) {
      const kind = statusCode >= 300 && statusCode < 400 ? "Redirect not followed" : "Unexpected response";
      failure = `${kind} (HTTP ${statusCode})${result.excerpt ? `: ${result.excerpt}` : ""}`;
    }
  } catch (error) {
    failure = describeWebhookFailure(error);
    permanent = error instanceof WebhookDeliveryError && error.permanent;
  }

  const now = new Date();
  if (!failure) {
    const slow = replyMs !== null && replyMs > WEBHOOK_SLOW_SUCCESS_MS;
    await prisma.webhookDelivery.updateMany({
      where: leaseWhere(row),
      // A slow reply is delivered, but the log says why it counts against the endpoint.
      data: { status: WebhookDeliveryStatus.SUCCEEDED, lockedAt: null, deliveredAt: now, lastStatusCode: statusCode, responseTimeMs, lastError: slow ? `Slow reply (${(replyMs! / 1000).toFixed(1)} s)` : null },
    });
    if (slow) {
      // Delivered, so not retried; but a receiver this slow counts towards
      // automatic disabling, like a failure.
      const updated = await prisma.webhookEndpoint.update({
        where: { id: endpoint.id },
        data: { consecutiveFailures: { increment: 1 }, lastSuccessAt: now },
        select: { consecutiveFailures: true },
      });
      if (updated.consecutiveFailures >= WEBHOOK_AUTO_DISABLE_AFTER) await autoDisableEndpoint(endpoint);
    } else {
      await prisma.webhookEndpoint.update({ where: { id: endpoint.id }, data: { consecutiveFailures: 0, lastSuccessAt: now } });
    }
    return { id: row.id, ok: true, statusCode, error: null, responseTimeMs };
  }

  const terminal = permanent || row.attempts >= WEBHOOK_MAX_ATTEMPTS;
  await prisma.webhookDelivery.updateMany({
    where: leaseWhere(row),
    data: {
      status: terminal ? WebhookDeliveryStatus.FAILED : WebhookDeliveryStatus.PENDING,
      lockedAt: null,
      nextAttemptAt: terminal ? now : new Date(now.getTime() + webhookRetryDelayMs(row.attempts)),
      lastStatusCode: statusCode,
      responseTimeMs,
      lastError: failure.slice(0, 300),
    },
  });
  if (countsAgainstEndpoint) {
    const updated = await prisma.webhookEndpoint.update({
      where: { id: endpoint.id },
      data: { consecutiveFailures: { increment: 1 }, lastFailureAt: now },
      select: { consecutiveFailures: true },
    });
    if (updated.consecutiveFailures >= WEBHOOK_AUTO_DISABLE_AFTER) await autoDisableEndpoint(endpoint);
  }
  return { id: row.id, ok: false, statusCode, error: failure, responseTimeMs };
}

async function runWithConcurrency<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      results.push(await work(item));
    }
  });
  await Promise.all(workers);
  return results;
}

/** One worker pass. Never throws for an individual delivery. */
export async function deliverWebhookBatch(limit = BATCH_SIZE) {
  // A worker may stop after claiming; hand stale leases back to the queue.
  await prisma.webhookDelivery.updateMany({
    where: { status: WebhookDeliveryStatus.PROCESSING, lockedAt: { lt: new Date(Date.now() - STALE_LEASE_MS) } },
    data: { status: WebhookDeliveryStatus.PENDING, lockedAt: null },
  });
  const rows = await claimDeliveries({ limit: Math.min(Math.max(limit, 1), 100) });
  await markOrganisationsServed("webhook", rows.map((row) => row.organisationId));
  const outcomes = await runWithConcurrency(rows, CONCURRENCY, (row) =>
    deliverClaimed(row).catch(async () => {
      // Unexpected (database) failure: release the lease for a later retry.
      await prisma.webhookDelivery.updateMany({ where: leaseWhere(row), data: { status: WebhookDeliveryStatus.PENDING, lockedAt: null, nextAttemptAt: new Date(Date.now() + webhookRetryDelayMs(row.attempts)) } }).catch(() => undefined);
      return { id: row.id, ok: false, statusCode: null, error: "Delivery failed", responseTimeMs: null } satisfies DeliveryOutcome;
    }),
  );
  return { delivered: outcomes.filter((outcome) => outcome.ok).length, failed: outcomes.filter((outcome) => !outcome.ok).length };
}

/** Deliver one pending row now (Send test, Redeliver). Null when another worker holds it. */
export async function deliverWebhookNow(deliveryId: string): Promise<DeliveryOutcome | null> {
  const [row] = await claimDeliveries({ limit: 1, deliveryId });
  if (!row) return null;
  return deliverClaimed(row);
}

/** Retention: delivery history older than 30 days is removed by the scheduler. */
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 30;
