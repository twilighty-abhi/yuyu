-- Google Sheets sync (roadmap 7.2, docs/INTEGRATIONS.md "Google Sheets"):
-- the super admin's instance switch, off by default.
--
-- Lock: ADD COLUMN with a constant default is a catalogue-only change on
-- PostgreSQL 11+ (no table rewrite); it takes a brief ACCESS EXCLUSIVE lock on
-- the single-row "InstanceSetting" table.
ALTER TABLE "InstanceSetting" ADD COLUMN "googleSheetsSyncEnabled" BOOLEAN NOT NULL DEFAULT false;
