-- Custom roles and co-organiser presets (docs/PERMISSIONS.md#custom-roles).
--
-- Two new tables and one nullable column each on "Membership" and
-- "OrganisationInvite". No enum changes, no backfill and no existing row
-- changes: every membership keeps customRoleId NULL, so every member keeps
-- exactly the access it had.
--
-- Locks: each ALTER TABLE ... ADD COLUMN takes a brief ACCESS EXCLUSIVE lock
-- on "Membership" or "OrganisationInvite" (no rewrite, no default). The two
-- CHECKs are added NOT VALID and validated in the same transaction, so the
-- validation scan of those small tables (all customRoleId NULL) runs under
-- that lock. The foreign keys to the new, empty "OrganisationRole" table
-- take a SHARE ROW EXCLUSIVE lock on both sides until commit. Neither table
-- is a registration or check-in table.

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN "customRoleId" TEXT;

-- AlterTable
ALTER TABLE "OrganisationInvite" ADD COLUMN "customRoleId" TEXT;

-- CreateTable
CREATE TABLE "OrganisationRole" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationRole_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrganisationRole_name_length" CHECK (char_length(btrim("name")) BETWEEN 1 AND 60),
    CONSTRAINT "OrganisationRole_description_length" CHECK (char_length("description") <= 300),
    CONSTRAINT "OrganisationRole_permissions_count" CHECK (cardinality("permissions") <= 64)
);

-- CreateTable
CREATE TABLE "CollaboratorPreset" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "permissions" "EventPermission"[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollaboratorPreset_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CollaboratorPreset_name_length" CHECK (char_length(btrim("name")) BETWEEN 1 AND 60),
    CONSTRAINT "CollaboratorPreset_permissions_count" CHECK (cardinality("permissions") BETWEEN 1 AND 16)
);

-- CreateIndex
CREATE INDEX "OrganisationRole_organisationId_archivedAt_idx" ON "OrganisationRole"("organisationId", "archivedAt");

-- One active role per name in an organisation, ignoring case (archived roles
-- keep their names). Not expressible in the Prisma schema; the core checks
-- the same rule first and maps a violation to a friendly error.
CREATE UNIQUE INDEX "OrganisationRole_organisationId_active_name_key" ON "OrganisationRole"("organisationId", lower("name")) WHERE "archivedAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "CollaboratorPreset_organisationId_name_key" ON "CollaboratorPreset"("organisationId", "name");

-- CreateIndex
CREATE INDEX "Membership_customRoleId_idx" ON "Membership"("customRoleId");

-- AddForeignKey
ALTER TABLE "OrganisationRole" ADD CONSTRAINT "OrganisationRole_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollaboratorPreset" ADD CONSTRAINT "CollaboratorPreset_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationInvite" ADD CONSTRAINT "OrganisationInvite_customRoleId_fkey" FOREIGN KEY ("customRoleId") REFERENCES "OrganisationRole"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_customRoleId_fkey" FOREIGN KEY ("customRoleId") REFERENCES "OrganisationRole"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Custom roles are for members only: owners and admins keep their fixed sets.
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_custom_role_member_only" CHECK ("customRoleId" IS NULL OR "role" = 'MEMBER') NOT VALID;
ALTER TABLE "Membership" VALIDATE CONSTRAINT "Membership_custom_role_member_only";

ALTER TABLE "OrganisationInvite" ADD CONSTRAINT "OrganisationInvite_custom_role_member_only" CHECK ("customRoleId" IS NULL OR "role" = 'MEMBER') NOT VALID;
ALTER TABLE "OrganisationInvite" VALIDATE CONSTRAINT "OrganisationInvite_custom_role_member_only";
