-- Editable legal pages (lib/legalMarkup.ts, docs/CONFIGURATION.md#legal-pages).
-- Additive only: four nullable columns, no default, no backfill, so no table
-- is rewritten and no existing row changes. With nothing saved, /privacy and
-- /terms read exactly as before.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "privacyPolicyBody" TEXT,
ADD COLUMN     "privacyPolicyBodyUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "termsBody" TEXT,
ADD COLUMN     "termsUpdatedAt" TIMESTAMP(3);
