-- Wallet passes, live updates (docs/WALLET_PASSES.md, "Live updates").
-- Additive: one boolean on "InstanceSetting" with a constant default (off),
-- three new tables, and triggers that only mark rows of the new table. No
-- enum values, so an image-only rollback is safe: the previous release
-- ignores the column and the tables, and the triggers only write to
-- "WalletPass", which it never reads.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on
-- "InstanceSetting" (one row) takes ACCESS EXCLUSIVE briefly. CREATE TABLE,
-- its indexes and the foreign keys from the new tables take SHARE ROW
-- EXCLUSIVE on "Organisation", "RSVP" and "Pass" (the referenced tables), and
-- each CREATE TRIGGER takes SHARE ROW EXCLUSIVE on its table ("RSVP",
-- "Event", "EventPage", "EventInstance", "EventSeries", "EventGroup",
-- "Organisation", "Pass") until the migration commits, so registrations,
-- check-ins and event edits wait for it. Nothing is scanned or backfilled:
-- the wait is sub-second. Run it outside doors-open hours anyway.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "walletLiveUpdatesEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "WalletPass" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "serialNumber" TEXT NOT NULL,
    "rsvpId" TEXT,
    "passId" TEXT,
    "classKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "timeZone" TEXT NOT NULL,
    "contentVersion" TEXT NOT NULL,
    "deliveredVersion" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL,
    "refreshAt" TIMESTAMP(3),
    "refreshAttempts" INTEGER NOT NULL DEFAULT 0,
    "googleIssued" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletPass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletPassToken" (
    "id" TEXT NOT NULL,
    "walletPassId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "WalletPassToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletDeviceRegistration" (
    "id" TEXT NOT NULL,
    "walletPassId" TEXT NOT NULL,
    "deviceLibraryIdentifier" TEXT NOT NULL,
    "pushTokenEncrypted" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WalletDeviceRegistration_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WalletPass_serialNumber_key" ON "WalletPass"("serialNumber");

-- CreateIndex
CREATE UNIQUE INDEX "WalletPass_rsvpId_key" ON "WalletPass"("rsvpId");

-- CreateIndex
CREATE UNIQUE INDEX "WalletPass_passId_key" ON "WalletPass"("passId");

-- CreateIndex
CREATE INDEX "WalletPass_organisationId_idx" ON "WalletPass"("organisationId");

-- CreateIndex
CREATE INDEX "WalletPass_classKey_idx" ON "WalletPass"("classKey");

-- CreateIndex
CREATE INDEX "WalletPass_refreshAt_idx" ON "WalletPass"("refreshAt");

-- CreateIndex
CREATE INDEX "WalletPass_endsAt_idx" ON "WalletPass"("endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "WalletPassToken_tokenHash_key" ON "WalletPassToken"("tokenHash");

-- CreateIndex
CREATE INDEX "WalletPassToken_walletPassId_createdAt_idx" ON "WalletPassToken"("walletPassId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletDeviceRegistration_walletPassId_idx" ON "WalletDeviceRegistration"("walletPassId");

-- CreateIndex
CREATE UNIQUE INDEX "WalletDeviceRegistration_deviceLibraryIdentifier_walletPass_key" ON "WalletDeviceRegistration"("deviceLibraryIdentifier", "walletPassId");

-- AddForeignKey
ALTER TABLE "WalletPass" ADD CONSTRAINT "WalletPass_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletPass" ADD CONSTRAINT "WalletPass_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletPass" ADD CONSTRAINT "WalletPass_passId_fkey" FOREIGN KEY ("passId") REFERENCES "Pass"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletPassToken" ADD CONSTRAINT "WalletPassToken_walletPassId_fkey" FOREIGN KEY ("walletPassId") REFERENCES "WalletPass"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletDeviceRegistration" ADD CONSTRAINT "WalletDeviceRegistration_walletPassId_fkey" FOREIGN KEY ("walletPassId") REFERENCES "WalletPass"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The change marker. Whenever something a wallet pass shows may have changed,
-- the matching "WalletPass" rows become due ("refreshAt" = now, or earlier
-- than a worker's lease), and the wallet update worker (lib/wallet/updates.ts)
-- rebuilds them, compares a digest and tells devices and Google only when the
-- pass really changed. Doing it here catches every path that writes these
-- rows (cancellations delete the registration, check-ins use raw SQL).
-- It must never fail or block the write that fired it:
--   * the WHEN clauses below fire it only when a shown column changed;
--   * it updates only "WalletPass" rows, by indexed columns, and takes no
--     lock on any other table;
--   * any error (a missing grant for a separate runtime role, a lock timeout)
--     is caught and logged as a WARNING with its SQLSTATE only, and the
--     original write goes ahead; the pass is then refreshed on its next
--     change or download.
-- Timestamps are UTC wall-clock time, like every Prisma DateTime.
CREATE OR REPLACE FUNCTION "wallet_pass_mark_changed"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  due timestamp(3) := (now() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  BEGIN
    IF TG_TABLE_NAME = 'RSVP' THEN
      IF TG_OP = 'DELETE' THEN
        -- The ticket's own pass is marked by "wallet_pass_source_removed"
        -- when the foreign key clears it; a group pass loses a place.
        UPDATE "WalletPass" SET "refreshAt" = due
        WHERE "passId" = OLD."passId" AND ("refreshAt" IS NULL OR "refreshAt" > due);
      ELSIF TG_OP = 'INSERT' THEN
        UPDATE "WalletPass" SET "refreshAt" = due
        WHERE "passId" = NEW."passId" AND ("refreshAt" IS NULL OR "refreshAt" > due);
      ELSE
        UPDATE "WalletPass" SET "refreshAt" = due
        WHERE ("rsvpId" = NEW."id" OR "passId" = NEW."passId" OR "passId" = OLD."passId")
          AND ("refreshAt" IS NULL OR "refreshAt" > due);
      END IF;
    ELSIF TG_TABLE_NAME = 'Event' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE ("classKey" = 'e-' || NEW."id" OR "classKey" = 'g-' || NEW."eventGroupId" OR "classKey" = 'g-' || OLD."eventGroupId")
        AND ("refreshAt" IS NULL OR "refreshAt" > due);
    ELSIF TG_TABLE_NAME = 'EventPage' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE "classKey" = 'e-' || NEW."eventId" AND ("refreshAt" IS NULL OR "refreshAt" > due);
    ELSIF TG_TABLE_NAME = 'EventInstance' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE "rsvpId" IN (SELECT "id" FROM "RSVP" WHERE "eventInstanceId" = NEW."id")
        AND ("refreshAt" IS NULL OR "refreshAt" > due);
    ELSIF TG_TABLE_NAME = 'EventSeries' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE "classKey" = 's-' || NEW."id" AND ("refreshAt" IS NULL OR "refreshAt" > due);
    ELSIF TG_TABLE_NAME = 'EventGroup' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE "classKey" = 'g-' || NEW."id" AND ("refreshAt" IS NULL OR "refreshAt" > due);
    ELSIF TG_TABLE_NAME = 'Organisation' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE "organisationId" = NEW."id" AND ("refreshAt" IS NULL OR "refreshAt" > due);
    ELSIF TG_TABLE_NAME = 'Pass' THEN
      UPDATE "WalletPass" SET "refreshAt" = due
      WHERE "passId" = NEW."id" AND ("refreshAt" IS NULL OR "refreshAt" > due);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'wallet_pass_updates: change not marked (SQLSTATE %)', SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "wallet_pass_rsvp_changed" ON "RSVP";
CREATE TRIGGER "wallet_pass_rsvp_changed"
  AFTER UPDATE OF "status", "checkedInAt", "isCrew", "guestName", "guestEmail", "userId", "passId" ON "RSVP"
  FOR EACH ROW
  WHEN (
    OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."checkedInAt" IS DISTINCT FROM NEW."checkedInAt"
    OR OLD."isCrew" IS DISTINCT FROM NEW."isCrew"
    OR OLD."guestName" IS DISTINCT FROM NEW."guestName"
    OR OLD."guestEmail" IS DISTINCT FROM NEW."guestEmail"
    OR OLD."userId" IS DISTINCT FROM NEW."userId"
    OR OLD."passId" IS DISTINCT FROM NEW."passId"
  )
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_rsvp_added" ON "RSVP";
CREATE TRIGGER "wallet_pass_rsvp_added"
  AFTER INSERT ON "RSVP"
  FOR EACH ROW WHEN (NEW."passId" IS NOT NULL)
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_rsvp_removed" ON "RSVP";
CREATE TRIGGER "wallet_pass_rsvp_removed"
  AFTER DELETE ON "RSVP"
  FOR EACH ROW WHEN (OLD."passId" IS NOT NULL)
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_event_changed" ON "Event";
CREATE TRIGGER "wallet_pass_event_changed"
  AFTER UPDATE OF "title", "slug", "status", "startDateTime", "endDateTime", "timezone", "location", "isOnline", "latitude", "longitude", "coverImageUrl", "dailyCheckIn", "eventGroupId", "groupRole" ON "Event"
  FOR EACH ROW
  WHEN (
    OLD."title" IS DISTINCT FROM NEW."title"
    OR OLD."slug" IS DISTINCT FROM NEW."slug"
    OR OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."startDateTime" IS DISTINCT FROM NEW."startDateTime"
    OR OLD."endDateTime" IS DISTINCT FROM NEW."endDateTime"
    OR OLD."timezone" IS DISTINCT FROM NEW."timezone"
    OR OLD."location" IS DISTINCT FROM NEW."location"
    OR OLD."isOnline" IS DISTINCT FROM NEW."isOnline"
    OR OLD."latitude" IS DISTINCT FROM NEW."latitude"
    OR OLD."longitude" IS DISTINCT FROM NEW."longitude"
    OR OLD."coverImageUrl" IS DISTINCT FROM NEW."coverImageUrl"
    OR OLD."dailyCheckIn" IS DISTINCT FROM NEW."dailyCheckIn"
    OR OLD."eventGroupId" IS DISTINCT FROM NEW."eventGroupId"
    OR OLD."groupRole" IS DISTINCT FROM NEW."groupRole"
  )
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_event_page_changed" ON "EventPage";
CREATE TRIGGER "wallet_pass_event_page_changed"
  AFTER UPDATE OF "accentColor", "isPublished" ON "EventPage"
  FOR EACH ROW
  WHEN (OLD."accentColor" IS DISTINCT FROM NEW."accentColor" OR OLD."isPublished" IS DISTINCT FROM NEW."isPublished")
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_event_instance_changed" ON "EventInstance";
CREATE TRIGGER "wallet_pass_event_instance_changed"
  AFTER UPDATE OF "startDateTime", "endDateTime" ON "EventInstance"
  FOR EACH ROW
  WHEN (OLD."startDateTime" IS DISTINCT FROM NEW."startDateTime" OR OLD."endDateTime" IS DISTINCT FROM NEW."endDateTime")
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_event_series_changed" ON "EventSeries";
CREATE TRIGGER "wallet_pass_event_series_changed"
  AFTER UPDATE OF "title", "status", "timezone" ON "EventSeries"
  FOR EACH ROW
  WHEN (OLD."title" IS DISTINCT FROM NEW."title" OR OLD."status" IS DISTINCT FROM NEW."status" OR OLD."timezone" IS DISTINCT FROM NEW."timezone")
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_event_group_changed" ON "EventGroup";
CREATE TRIGGER "wallet_pass_event_group_changed"
  AFTER UPDATE OF "title", "slug", "isPublished", "timezone", "location", "accentColor", "coverImageUrl" ON "EventGroup"
  FOR EACH ROW
  WHEN (
    OLD."title" IS DISTINCT FROM NEW."title"
    OR OLD."slug" IS DISTINCT FROM NEW."slug"
    OR OLD."isPublished" IS DISTINCT FROM NEW."isPublished"
    OR OLD."timezone" IS DISTINCT FROM NEW."timezone"
    OR OLD."location" IS DISTINCT FROM NEW."location"
    OR OLD."accentColor" IS DISTINCT FROM NEW."accentColor"
    OR OLD."coverImageUrl" IS DISTINCT FROM NEW."coverImageUrl"
  )
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_organisation_changed" ON "Organisation";
CREATE TRIGGER "wallet_pass_organisation_changed"
  AFTER UPDATE OF "name", "slug", "logoUrl", "walletPassesEnabled" ON "Organisation"
  FOR EACH ROW
  WHEN (
    OLD."name" IS DISTINCT FROM NEW."name"
    OR OLD."slug" IS DISTINCT FROM NEW."slug"
    OR OLD."logoUrl" IS DISTINCT FROM NEW."logoUrl"
    OR OLD."walletPassesEnabled" IS DISTINCT FROM NEW."walletPassesEnabled"
  )
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

DROP TRIGGER IF EXISTS "wallet_pass_holder_changed" ON "Pass";
CREATE TRIGGER "wallet_pass_holder_changed"
  AFTER UPDATE OF "name" ON "Pass"
  FOR EACH ROW
  WHEN (OLD."name" IS DISTINCT FROM NEW."name")
  EXECUTE FUNCTION "wallet_pass_mark_changed"();

-- A deleted ticket or group pass (a cancellation deletes the registration)
-- clears "rsvpId"/"passId" through ON DELETE SET NULL. That update marks the
-- pass due, so devices are told it is cancelled. A plain assignment on the
-- row being written: it cannot fail or lock anything else.
CREATE OR REPLACE FUNCTION "wallet_pass_source_removed"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  due timestamp(3) := (now() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  IF NEW."refreshAt" IS NULL OR NEW."refreshAt" > due THEN
    NEW."refreshAt" := due;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "wallet_pass_source_removed" ON "WalletPass";
CREATE TRIGGER "wallet_pass_source_removed"
  BEFORE UPDATE OF "rsvpId", "passId" ON "WalletPass"
  FOR EACH ROW
  WHEN (NEW."rsvpId" IS NULL AND NEW."passId" IS NULL AND (OLD."rsvpId" IS NOT NULL OR OLD."passId" IS NOT NULL))
  EXECUTE FUNCTION "wallet_pass_source_removed"();
