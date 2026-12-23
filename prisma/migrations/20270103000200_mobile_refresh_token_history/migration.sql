-- Digests of mobile refresh tokens that a rotation replaced. They are kept for
-- the life of their session so that any stale refresh token presented again is
-- recognised as a copy, not only the one rotated away last. SHA-256 digests
-- only; rows cascade with their session. Purely additive, no backfill.

-- CreateTable
CREATE TABLE "MobileRefreshTokenHistory" (
    "tokenHash" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "rotatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MobileRefreshTokenHistory_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateIndex
CREATE INDEX "MobileRefreshTokenHistory_sessionId_idx" ON "MobileRefreshTokenHistory"("sessionId");

-- AddForeignKey
ALTER TABLE "MobileRefreshTokenHistory" ADD CONSTRAINT "MobileRefreshTokenHistory_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "MobileSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
