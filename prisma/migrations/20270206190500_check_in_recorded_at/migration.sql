-- Machine API check-in feed (docs/API.md, roadmap 2027 item 7.1).
--
-- "recordedAt" is when a check-in row was written, in UTC: the start time of
-- the writing transaction, from the column default. occurredAt is the scan
-- time, which an offline device can sync hours later, so the feed cannot page
-- on it without missing late rows.
--
-- Added without a default first, then the default is set: existing rows keep
-- NULL (the feed falls back to occurredAt for them), nothing is rewritten and
-- no row is updated. Both statements change only the catalogue, but ALTER
-- TABLE takes a brief ACCESS EXCLUSIVE lock on "CheckInEvent" until the
-- migration commits, so check-in waits for it for that moment.
ALTER TABLE "CheckInEvent" ADD COLUMN "recordedAt" TIMESTAMP(3);
ALTER TABLE "CheckInEvent" ALTER COLUMN "recordedAt" SET DEFAULT timezone('UTC'::text, now());
