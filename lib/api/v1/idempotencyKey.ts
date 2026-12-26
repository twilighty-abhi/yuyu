import crypto from "node:crypto";

/*
 * Pure helpers for machine API idempotency keys (docs/API.md#idempotency):
 * reading the `Idempotency-Key` header and fingerprinting a write request.
 * The database part is lib/api/v1/idempotency.ts.
 */

/** How long a key is remembered after the first request that used it. */
export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60_000;

/**
 * A first request still running after this long is treated as abandoned (its
 * process stopped), and a retry with the same key runs again. Every write
 * finishes well within it; the core's own rules (duplicates, statuses) still
 * hold if the abandoned request had in fact committed.
 */
export const IDEMPOTENCY_STALE_AFTER_MS = 5 * 60_000;

/** What a write answers: an HTTP status and its JSON body (stored for replays). */
export type WriteOutcome = { status: number; body: unknown };

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
export const IDEMPOTENCY_REPLAYED_HEADER = "Idempotent-Replayed";

/** 1 to 255 visible ASCII characters: a UUID, a ULID or any opaque value of the client's. */
const KEY_SHAPE = /^[\x21-\x7E]{1,255}$/;

/** The key from the header, or null when it is missing or malformed. */
export function parseIdempotencyKey(header: string | null): string | null {
  if (header === null) return null;
  const value = header.trim();
  return KEY_SHAPE.test(value) ? value : null;
}

/** The stored form of a key: its SHA-256 digest, so the key itself is never kept. */
export function idempotencyKeyDigest(key: string): Buffer {
  return crypto.createHash("sha256").update(key, "utf8").digest();
}

/** JSON with object keys sorted, so the same body in any key order or spacing has one fingerprint. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** The fingerprint of a write: method, path and canonical body. A key reused for another request is refused. */
export function writeRequestDigest(method: string, pathname: string, body: unknown): Buffer {
  return crypto.createHash("sha256").update(`${method.toUpperCase()} ${pathname}\n${canonicalJson(body)}`, "utf8").digest();
}

/**
 * Whether a finished write's response is kept for replay: successes and
 * refusals (2xx to 4xx). Rate limits (429) and server errors are not, so a
 * retry with the same key runs again once the client may.
 */
export function isStoredWriteStatus(status: number): boolean {
  return status >= 200 && status <= 499 && status !== 429;
}
