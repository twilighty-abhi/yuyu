-- Machine API writes (roadmap 7.1, docs/API.md#idempotency): one row per
-- Idempotency-Key a machine API client sends with a write, so a retried
-- request answers with the first response instead of changing anything twice.
-- Additive: a new table only. No enum values, no backfill, no existing row
-- changes.
--
-- Locks: CREATE TABLE and its indexes touch only the new, empty table. The
-- foreign key takes a brief SHARE ROW EXCLUSIVE lock on "ApiClient" (blocks
-- client edits for an instant, never API reads, which only SELECT it); the
-- new table is empty, so there is nothing to validate.

CREATE TABLE "ApiIdempotencyKey" (
    "id" TEXT NOT NULL,
    "apiClientId" TEXT NOT NULL,
    -- SHA-256 of the client's key: the key itself is never stored.
    "keyHash" BYTEA NOT NULL,
    -- SHA-256 of the method, path and canonical JSON body of the first request.
    "requestHash" BYTEA NOT NULL,
    -- Both null while the first request runs; set together when it finishes.
    "responseStatus" INTEGER,
    "responseBody" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApiIdempotencyKey_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApiIdempotencyKey_digest_length" CHECK (octet_length("keyHash") = 32 AND octet_length("requestHash") = 32),
    -- A stored response is a success or a refusal (2xx to 4xx); rate limits
    -- and server errors are never stored, so a retry runs again.
    CONSTRAINT "ApiIdempotencyKey_response_shape" CHECK (
      ("responseStatus" IS NULL AND "responseBody" IS NULL AND "completedAt" IS NULL)
      OR ("responseStatus" BETWEEN 200 AND 499 AND "responseBody" IS NOT NULL AND "completedAt" IS NOT NULL)
    ),
    CONSTRAINT "ApiIdempotencyKey_expiry_after_creation" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "ApiIdempotencyKey_apiClientId_keyHash_key" ON "ApiIdempotencyKey"("apiClientId", "keyHash");

CREATE INDEX "ApiIdempotencyKey_expiresAt_idx" ON "ApiIdempotencyKey"("expiresAt");

-- Deleting an API client deletes its keys.
ALTER TABLE "ApiIdempotencyKey" ADD CONSTRAINT "ApiIdempotencyKey_apiClientId_fkey"
  FOREIGN KEY ("apiClientId") REFERENCES "ApiClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
