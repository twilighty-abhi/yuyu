-- Organisation invite links and co-organiser grants (2026-12 audit, Y-95 and
-- Y-20). Both tables are small: one row per open or used invite link, and
-- one per co-organiser grant.
--
-- 1. OrganisationInvite: only the SHA-256 digest of a link token is stored
--    from now on, like every other bearer link. Existing tokens are hashed in
--    place, so links already sent keep working with this release; the raw
--    column is emptied and made nullable (it stays for the previous release's
--    Prisma client, which still selects it).
-- 2. EventCollaborator.updatedAt: when the grants last changed. Acceptance
--    refuses an invite created before it, so an older invite cannot widen
--    narrowed grants. Existing rows take their createdAt.
--
-- Locks: Prisma applies this file in one transaction. ALTER TABLE on
-- "OrganisationInvite" and "EventCollaborator" takes ACCESS EXCLUSIVE on each
-- until commit, through one UPDATE of every row, the CHECK validation and the
-- unique index build. Neither is a registration or check-in table; invite
-- acceptance, the Members page and co-organiser checks wait for it (well
-- under a second on any realistic instance).

-- AlterTable
ALTER TABLE "OrganisationInvite" ADD COLUMN "tokenHash" TEXT;
ALTER TABLE "OrganisationInvite" ALTER COLUMN "token" DROP NOT NULL;

-- Hash every stored token, then forget the raw value.
UPDATE "OrganisationInvite"
SET "tokenHash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
    "token" = NULL
WHERE "token" IS NOT NULL;

ALTER TABLE "OrganisationInvite" ADD CONSTRAINT "OrganisationInvite_token_hash_shape"
  CHECK ("tokenHash" IS NULL OR "tokenHash" ~ '^[0-9a-f]{64}$') NOT VALID;
ALTER TABLE "OrganisationInvite" VALIDATE CONSTRAINT "OrganisationInvite_token_hash_shape";

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationInvite_tokenHash_key" ON "OrganisationInvite"("tokenHash");

-- AlterTable
ALTER TABLE "EventCollaborator" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "EventCollaborator" SET "updatedAt" = "createdAt";
