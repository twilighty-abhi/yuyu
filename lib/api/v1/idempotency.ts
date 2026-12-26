import "server-only";

import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { writeError } from "@/lib/api/v1/writeResults";
import {
  IDEMPOTENCY_KEY_TTL_MS,
  IDEMPOTENCY_REPLAYED_HEADER,
  IDEMPOTENCY_STALE_AFTER_MS,
  idempotencyKeyDigest,
  isStoredWriteStatus,
  type WriteOutcome,
} from "@/lib/api/v1/idempotencyKey";

/*
 * Idempotent machine API writes (roadmap 7.1, docs/API.md#idempotency).
 *
 * Every write carries an `Idempotency-Key`. The first request with a key
 * claims it with an INSERT (the unique `(apiClientId, keyHash)` index makes
 * concurrent claims race safely), runs, and stores its status and JSON body.
 * A later request with the same key and the same method, path and body gets
 * that stored response back without running again; with a different request
 * it is refused (`IDEMPOTENCY_KEY_REUSED`); while the first is still running
 * it is told to retry (`IDEMPOTENCY_KEY_IN_USE`). Keys are per client and
 * expire 24 hours after the first request.
 */

export type { WriteOutcome };

type Claim = { id: string } | { existing: { id: string; requestHash: Buffer; responseStatus: number | null; responseBody: Prisma.JsonValue; createdAt: Date; expiresAt: Date } };

async function claim(apiClientId: string, keyHash: Uint8Array<ArrayBuffer>, requestHash: Buffer, now: Date): Promise<Claim> {
  const id = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + IDEMPOTENCY_KEY_TTL_MS);
  const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "ApiIdempotencyKey" ("id", "apiClientId", "keyHash", "requestHash", "createdAt", "expiresAt")
    VALUES (${id}, ${apiClientId}, ${keyHash}, ${requestHash}, ${now}, ${expiresAt})
    ON CONFLICT ("apiClientId", "keyHash") DO NOTHING
    RETURNING "id"
  `;
  if (inserted.length > 0) return { id };
  const existing = await prisma.apiIdempotencyKey.findUnique({
    where: { apiClientId_keyHash: { apiClientId, keyHash } },
    select: { id: true, requestHash: true, responseStatus: true, responseBody: true, createdAt: true, expiresAt: true },
  });
  // Removed between the two statements (expired and purged): claim again.
  if (!existing) return claim(apiClientId, keyHash, requestHash, now);
  return { existing: { ...existing, requestHash: Buffer.from(existing.requestHash) } };
}

function replay(status: number, body: Prisma.JsonValue) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", [IDEMPOTENCY_REPLAYED_HEADER]: "true" } });
}

/** What an idempotent write answered, and whether it was a stored answer replayed. */
export type IdempotentWriteResult = {
  outcome: WriteOutcome;
  /** True when the answer is the one stored for an earlier request with this key. */
  replayed: boolean;
  /** Seconds before retrying, for a key that is still in use. */
  retryAfter?: number;
};

/**
 * Run `operation` at most once per client and key: the shared core of the
 * `/api/v1` writes (runIdempotentWrite below) and the MCP write tools
 * (lib/mcp/writeTools.ts). `requestHash` is `writeRequestDigest(method,
 * path, body)`. The operation's outcome is the answer; a 2xx to 4xx outcome
 * other than 429 is stored for replays, anything else (and a thrown error)
 * releases the key so a retry runs again.
 */
export async function performIdempotentWrite(
  params: { apiClientId: string; key: string; requestHash: Buffer; now?: Date },
  operation: () => Promise<WriteOutcome>,
): Promise<IdempotentWriteResult> {
  const keyHash = new Uint8Array(idempotencyKeyDigest(params.key));
  let claimed: Claim | null = null;
  // At most one retry: after removing an expired or abandoned claim.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const now = params.now ?? new Date();
    claimed = await claim(params.apiClientId, keyHash, params.requestHash, now);
    if ("id" in claimed) break;
    const { existing } = claimed;
    const expired = existing.expiresAt <= now;
    const abandoned = existing.responseStatus === null && existing.createdAt.getTime() <= now.getTime() - IDEMPOTENCY_STALE_AFTER_MS;
    if (!expired && !abandoned) break;
    // Conditional, so a concurrent request that already replaced it is left alone.
    await prisma.apiIdempotencyKey.deleteMany({
      where: expired ? { id: existing.id, expiresAt: { lte: now } } : { id: existing.id, responseStatus: null, createdAt: { lte: new Date(now.getTime() - IDEMPOTENCY_STALE_AFTER_MS) } },
    });
    claimed = null;
  }
  const inUse: IdempotentWriteResult = { outcome: writeError("IDEMPOTENCY_KEY_IN_USE"), replayed: false, retryAfter: 1 };
  if (!claimed) return inUse;

  if ("existing" in claimed) {
    const { existing } = claimed;
    if (!existing.requestHash.equals(params.requestHash)) return { outcome: writeError("IDEMPOTENCY_KEY_REUSED"), replayed: false };
    if (existing.responseStatus === null || existing.responseBody === null) return inUse;
    return { outcome: { status: existing.responseStatus, body: existing.responseBody }, replayed: true };
  }

  const claimId = claimed.id;
  let outcome: WriteOutcome;
  try {
    outcome = await operation();
  } catch (error) {
    await releaseClaim(claimId);
    throw error;
  }
  if (isStoredWriteStatus(outcome.status)) {
    try {
      await prisma.apiIdempotencyKey.update({
        where: { id: claimId },
        data: { responseStatus: outcome.status, responseBody: outcome.body as Prisma.InputJsonValue, completedAt: new Date() },
      });
    } catch {
      // The change is made; failing to remember it must not turn it into an
      // error. A retry with this key will then run again under the core's
      // own duplicate and status rules.
      console.error("[api] could not store an idempotent response");
      await releaseClaim(claimId);
    }
  } else {
    await releaseClaim(claimId);
  }
  return { outcome, replayed: false };
}

/**
 * An `/api/v1` write run at most once per client and key, as an HTTP
 * response: a replay carries `Idempotent-Replayed: true`, a key still in
 * use `Retry-After: 1`, and a fresh outcome the headers `responseHeaders`
 * gives it (a `Retry-After` for a retryable refusal).
 */
export async function runIdempotentWrite(
  params: { apiClientId: string; key: string; requestHash: Buffer; now?: Date },
  operation: () => Promise<WriteOutcome>,
  responseHeaders: (outcome: WriteOutcome) => Record<string, string> | Promise<Record<string, string>> = () => ({}),
): Promise<Response> {
  const result = await performIdempotentWrite(params, operation);
  if (result.replayed) return replay(result.outcome.status, result.outcome.body as Prisma.JsonValue);
  const { outcome } = result;
  const headers = result.retryAfter ? { "Retry-After": String(result.retryAfter) } : await responseHeaders(outcome);
  return NextResponse.json(outcome.body, { status: outcome.status, headers: { "Cache-Control": "no-store", ...headers } });
}

async function releaseClaim(id: string) {
  try {
    await prisma.apiIdempotencyKey.deleteMany({ where: { id, responseStatus: null } });
  } catch {
    // Best effort: an unreleased claim is treated as abandoned after a few minutes.
  }
}
