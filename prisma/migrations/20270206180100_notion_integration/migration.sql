-- Notion sync (docs/INTEGRATIONS.md, "Notion"; roadmap item 7.2): the
-- instance's Notion app, set in Super admin -> Settings. Two nullable columns
-- on the single "InstanceSetting" row, with no default and no backfill:
-- ADD COLUMN takes a brief ACCESS EXCLUSIVE lock on "InstanceSetting" only to
-- change the catalogue (no table rewrite), so it waits behind, and briefly
-- blocks, other statements on that one-row table. No enum values, no other
-- table. Rolling back needs no data change: the previous release ignores
-- the columns.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN "notionClientId" TEXT,
ADD COLUMN "notionClientSecretEncrypted" TEXT;
