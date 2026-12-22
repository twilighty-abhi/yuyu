-- The configurable "Hosted on" credit (lib/hostingCredit.ts). Additive only:
-- nullable text columns and constant-default booleans, so no table rewrite.
-- Null text columns keep the built-in default provider.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "hostingCreditDescription" TEXT,
ADD COLUMN     "hostingCreditEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "hostingCreditName" TEXT,
ADD COLUMN     "hostingCreditShowLogo" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "hostingCreditUrl" TEXT;
