-- Second-factor attempt lockout (docs/SECURITY.md, lib/mfaLockout.ts): the
-- number of consecutive wrong authenticator or recovery codes for an account
-- and the time of the latest one. A correct code sets them back to 0 / NULL.
-- Purely additive: a constant default and a nullable column, so no existing
-- row is rewritten. The previous release ignores both columns.
ALTER TABLE "User" ADD COLUMN "mfaFailedAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "mfaLastFailedAt" TIMESTAMP(3);
