-- Instance branding (lib/instanceBranding.ts): name, logo and home page path.
-- Additive only: three nullable text columns, so no table rewrite and no
-- existing row changes. Null keeps Yuyu's own branding and marketing page.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "instanceHomePath" TEXT,
ADD COLUMN     "instanceLogoKey" TEXT,
ADD COLUMN     "instanceName" TEXT;
