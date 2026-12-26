import "server-only";

import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { apiError } from "@/lib/api/v1/errors";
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

/**
 * Run `operation` at most once per client and key. `requestHash` is
 * `writeRequestDigest(method, path, body)`. The operation's outcome becomes
 * the response; a 2xx to 4xx outcome other than 429 is stored for replays,
 * anything else (and a thrown error) releases the key so a retry runs again.
 */
export async function runIdempotentWrite(
  params: { apiClientId: string; key: string; requestHash: Buffer; now?: Date },
  operation: () => Promise<WriteOutcome>,
  responseHeaders: (outcome: WriteOutcome) => Record<string, string> | Promise<Record<string, string>> = () => ({}),
): Promise<Response> {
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
  if (!claimed) return apiError("IDEMPOTENCY_KEY_IN_USE", 409, { retryAfter: 1 });

  if ("existing" in claimed) {
    const { existing } = claimed;
    if (!existing.requestHash.equals(params.requestHash)) return apiError("IDEMPOTENCY_KEY_REUSED", 422);
    if (existing.responseStatus === null || existing.responseBody === null) return apiError("IDEMPOTENCY_KEY_IN_USE", 409, { retryAfter: 1 });
    return replay(existing.responseStatus, existing.responseBody);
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
  return NextResponse.json(outcome.body, { status: outcome.status, headers: { "Cache-Control": "no-store", ...(await responseHeaders(outcome)) } });
}

async function releaseClaim(id: string) {
  try {
    await prisma.apiIdempotencyKey.deleteMany({ where: { id, responseStatus: null } });
  } catch {
    // Best effort: an unreleased claim is treated as abandoned after a few minutes.
  }
}
