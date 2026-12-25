-- Core mutations accept a machine API client actor (roadmap 7.1,
-- lib/core/actor.ts). A check-in or undo made by an API client is recorded in
-- the door log with source 'api' and the client's id. Additive: no existing
-- row changes, nothing is backfilled, and no route writes these values yet.

-- The acting API client on the immutable check-in history. Nullable, no
-- default: a metadata-only change under a brief ACCESS EXCLUSIVE lock.
ALTER TABLE "CheckInEvent" ADD COLUMN "actorApiClientId" TEXT;

-- Builds on an all-NULL column, but still reads the table and blocks writes
-- to "CheckInEvent" (check-ins) while it builds. On a large instance,
-- pre-build it CONCURRENTLY with the same name outside doors-open hours;
-- IF NOT EXISTS then skips it.
CREATE INDEX IF NOT EXISTS "CheckInEvent_actorApiClientId_idx" ON "CheckInEvent"("actorApiClientId");

-- Deleting an API client keeps the door log and clears the actor, like a
-- deleted account. NOT VALID then VALIDATE mirrors earlier migrations; every
-- value is NULL, so the validation scan finds nothing to check.
ALTER TABLE "CheckInEvent" ADD CONSTRAINT "CheckInEvent_actorApiClientId_fkey"
  FOREIGN KEY ("actorApiClientId") REFERENCES "ApiClient"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CheckInEvent" VALIDATE CONSTRAINT "CheckInEvent_actorApiClientId_fkey";

-- The allowed sources gain 'api'. Existing rows already satisfy the new
-- lists; validation scans each table once under the lock this migration
-- already holds.
ALTER TABLE "CheckInEvent" DROP CONSTRAINT "CheckInEvent_known_source";
ALTER TABLE "CheckInEvent" ADD CONSTRAINT "CheckInEvent_known_source"
  CHECK ("source" IN ('online', 'offline-sync', 'venue-station', 'mobile-scan', 'mobile-manual', 'api')) NOT VALID;
ALTER TABLE "CheckInEvent" VALIDATE CONSTRAINT "CheckInEvent_known_source";

ALTER TABLE "RsvpDayCheckIn" DROP CONSTRAINT "RsvpDayCheckIn_known_source";
ALTER TABLE "RsvpDayCheckIn" ADD CONSTRAINT "RsvpDayCheckIn_known_source"
  CHECK ("source" IN ('online', 'offline-sync', 'venue-station', 'mobile-scan', 'mobile-manual', 'enable-backfill', 'api')) NOT VALID;
ALTER TABLE "RsvpDayCheckIn" VALIDATE CONSTRAINT "RsvpDayCheckIn_known_source";

-- Only an 'api' row names an API client. An 'api' row may lose its client
-- (deleted client, SET NULL above), so the reverse is not required.
ALTER TABLE "CheckInEvent" ADD CONSTRAINT "CheckInEvent_api_actor_source"
  CHECK ("actorApiClientId" IS NULL OR "source" = 'api') NOT VALID;
ALTER TABLE "CheckInEvent" VALIDATE CONSTRAINT "CheckInEvent_api_actor_source";
