-- Machine API check-in feed (docs/API.md, roadmap 2027 item 7.1): lets a
-- poll read only the door log rows recorded since its cursor instead of every
-- registration of the event. Rows with a "recordedAt" are read by a range on
-- the leading column; older rows (NULL "recordedAt") by "recordedAt" IS NULL
-- and a range on "occurredAt", which this composite also serves.
--
-- Kept in its own migration so it can ship, or be held back, on its own.
-- Purely additive (CREATE INDEX only). Prisma runs a migration inside a
-- transaction, so it cannot be CONCURRENTLY: the build takes a SHARE lock on
-- "CheckInEvent", which blocks check-in writes while it runs. Run it outside
-- doors-open hours, or on a large instance create it first with
-- CREATE INDEX CONCURRENTLY under the same name, which makes this a no-op.
-- Rollback: DROP INDEX "CheckInEvent_recordedAt_occurredAt_idx" (the previous
-- release does not use it).

CREATE INDEX IF NOT EXISTS "CheckInEvent_recordedAt_occurredAt_idx" ON "CheckInEvent"("recordedAt", "occurredAt");
