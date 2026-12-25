-- Personal agenda switch (docs/FEATURES.md, "Personal agenda"; roadmap 4.1
-- and rule 1, "an organisation that never turns it on sees no change").
-- One column on "EventPage" with a constant default: PostgreSQL 11+ stores
-- the default in the catalogue, so ADD COLUMN does not rewrite or scan the
-- table. Agendas are off by default, so existing events see no change.
--
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on "EventPage" until the file
-- commits (Prisma applies it as one transaction); it is catalogue work only
-- and the wait is sub-second.
--
-- The previous release never reads the column, so it keeps working while
-- both releases run. Rolling back only needs the release, not the column.

-- AlterTable
ALTER TABLE "EventPage" ADD COLUMN "agendaEnabled" BOOLEAN NOT NULL DEFAULT false;
