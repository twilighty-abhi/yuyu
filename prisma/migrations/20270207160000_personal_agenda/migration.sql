-- Personal agenda (docs/FEATURES.md, "Personal agenda"; roadmap 4.1).
-- Additive only: one new table with its index and two foreign keys. No enum
-- values, no backfill, no change to an existing column or row.
--
-- Locks (Prisma applies this file as one transaction, so each lock is held
-- until it commits; everything here is catalogue work on an empty table and
-- the wait is sub-second):
--   * CREATE TABLE and CREATE INDEX touch no existing table.
--   * Each foreign key takes SHARE ROW EXCLUSIVE on the table it references
--     ("RSVP", then "EventSession") while it validates the new, empty table.
--     Reads continue; registrations, check-ins and programme edits wait for
--     the commit. Run it outside doors-open hours, like every migration that
--     touches "RSVP".
--
-- The previous release never reads the table, so it keeps working while both
-- releases run. Rolling back needs only the release, not the schema.

-- CreateTable
CREATE TABLE "AgendaItem" (
    "rsvpId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgendaItem_pkey" PRIMARY KEY ("rsvpId","sessionId")
);

-- CreateIndex
CREATE INDEX "AgendaItem_sessionId_idx" ON "AgendaItem"("sessionId");

-- AddForeignKey
ALTER TABLE "AgendaItem" ADD CONSTRAINT "AgendaItem_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgendaItem" ADD CONSTRAINT "AgendaItem_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "EventSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
