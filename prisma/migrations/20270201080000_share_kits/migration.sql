-- Speaker, sponsor and attendee share kits (docs/FEATURES.md, "Share kits").
-- Two columns on "EventPage" with constant defaults: PostgreSQL 11+ stores the
-- default in the catalogue, so ADD COLUMN does not rewrite the table. Kits are
-- off by default (an organiser turns them on per event), so existing events
-- see no change. Prisma applies this file as one transaction, so the ACCESS
-- EXCLUSIVE lock taken by ADD COLUMN is held until the file commits, through
-- the CHECK validation as well. That lock is brief: the CHECK only reads the
-- new column, which holds the constant default on every row.
-- The previous release never reads these columns, so it keeps working while
-- both releases run; rolling back only needs the release, not the columns.

-- AlterTable
ALTER TABLE "EventPage" ADD COLUMN "shareKitsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "shareKitBackground" TEXT NOT NULL DEFAULT 'ink';

ALTER TABLE "EventPage" ADD CONSTRAINT "EventPage_share_kit_background_known"
  CHECK ("shareKitBackground" IN ('ink', 'accent', 'light', 'cover')) NOT VALID;

ALTER TABLE "EventPage" VALIDATE CONSTRAINT "EventPage_share_kit_background_known";
