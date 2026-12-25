-- Speaker, sponsor and attendee share kits (docs/FEATURES.md, "Share kits").
-- Two columns on "EventPage" with constant defaults: PostgreSQL 11+ stores the
-- default in the catalogue, so ADD COLUMN does not rewrite the table and holds
-- its ACCESS EXCLUSIVE lock only for the catalogue change. The CHECK is added
-- NOT VALID (no scan under that lock) and validated separately, which takes
-- SHARE UPDATE EXCLUSIVE and does not block reads or writes of the pages.
-- The previous release never reads these columns, so it keeps working while
-- both releases run; rolling back only needs the release, not the columns.

-- AlterTable
ALTER TABLE "EventPage" ADD COLUMN "shareKitsEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "shareKitBackground" TEXT NOT NULL DEFAULT 'ink';

ALTER TABLE "EventPage" ADD CONSTRAINT "EventPage_share_kit_background_known"
  CHECK ("shareKitBackground" IN ('ink', 'accent', 'light', 'cover')) NOT VALID;

ALTER TABLE "EventPage" VALIDATE CONSTRAINT "EventPage_share_kit_background_known";
