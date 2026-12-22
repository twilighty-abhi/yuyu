-- Privacy settings and removing personal details after an event group
-- (docs/EVENT_GROUPS.md, lib/privacyPolicy.ts). Additive only: nullable
-- columns and one constant-default boolean, so no table is rewritten and no
-- existing row changes. With nothing saved, /privacy reads as before.

-- AlterTable
ALTER TABLE "EventGroup" ADD COLUMN     "personalDataRemovedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "privacyChildrenEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "privacyChildrenText" TEXT,
ADD COLUMN     "privacyContactEmail" TEXT,
ADD COLUMN     "privacyOperatorName" TEXT,
ADD COLUMN     "privacyUpdatedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "PassBooking" ADD COLUMN     "dataRemovedAt" TIMESTAMP(3);
