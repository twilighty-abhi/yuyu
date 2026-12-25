-- Notion sync (docs/INTEGRATIONS.md, "Notion"; roadmap item 7.2): the
-- instance's Notion app, set in Super admin -> Settings, and what a sync's
-- adapter keeps about its target between passes.
--
-- Two nullable columns on the single "InstanceSetting" row and one on
-- "IntegrationSync", with no default and no backfill: each ADD COLUMN takes a
-- brief ACCESS EXCLUSIVE lock on its table only to change the catalogue (no
-- table rewrite). The CHECK on the new, all-NULL "targetState" column scans
-- "IntegrationSync" once under that lock; the table holds one row per
-- configured sync, so this is instant. No enum values, no other table.
-- Rolling back needs no data change: the previous release ignores the
-- columns.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN "notionClientId" TEXT,
ADD COLUMN "notionClientSecretEncrypted" TEXT;

-- AlterTable
ALTER TABLE "IntegrationSync" ADD COLUMN "targetState" TEXT;
ALTER TABLE "IntegrationSync" ADD CONSTRAINT "IntegrationSync_target_state_length" CHECK ("targetState" IS NULL OR char_length("targetState") <= 8000);
