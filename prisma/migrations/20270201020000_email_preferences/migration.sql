-- Unsubscribe and email preferences, part 1 (docs/EMAIL_PREFERENCES.md).
-- One new table only: no existing table is altered or rewritten, and there
-- are no enum values, so the previous release ignores it and an image-only
-- rollback stays possible. The two foreign keys take a brief SHARE ROW
-- EXCLUSIVE lock on "Organisation" and "Event" while the catalogue changes
-- (the new table is empty, so there is nothing to validate); reads go on and
-- writes to those two tables wait only for that moment.
--
-- "emailKey" is an HMAC of the normalised address, never the address. The
-- CHECKs are the last line behind the application's own validation: the key
-- is 43 base64url characters (32 bytes), only the categories people can opt
-- out of are stored, and organisation announcements are organisation-wide.

-- CreateTable
CREATE TABLE "EmailPreference" (
    "id" TEXT NOT NULL,
    "emailKey" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "eventId" TEXT,
    "category" TEXT NOT NULL,
    "optedOutAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailPreference_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailPreference_email_key_shape" CHECK ("emailKey" ~ '^[A-Za-z0-9_-]{43}$'),
    CONSTRAINT "EmailPreference_known_category" CHECK ("category" IN ('event_messages', 'org_announcements')),
    CONSTRAINT "EmailPreference_announcements_organisation_wide" CHECK ("category" <> 'org_announcements' OR "eventId" IS NULL)
);

-- One opt-out per scope. NULL event ids never conflict in a plain unique
-- index, so the organisation-wide scope has its own partial index.
CREATE UNIQUE INDEX "EmailPreference_organisation_scope_key" ON "EmailPreference"("emailKey", "organisationId", "category") WHERE "eventId" IS NULL;
CREATE UNIQUE INDEX "EmailPreference_event_scope_key" ON "EmailPreference"("emailKey", "organisationId", "eventId", "category") WHERE "eventId" IS NOT NULL;

-- CreateIndex
CREATE INDEX "EmailPreference_organisationId_optedOutAt_idx" ON "EmailPreference"("organisationId", "optedOutAt");

-- CreateIndex
CREATE INDEX "EmailPreference_eventId_idx" ON "EmailPreference"("eventId");

-- AddForeignKey
ALTER TABLE "EmailPreference" ADD CONSTRAINT "EmailPreference_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailPreference" ADD CONSTRAINT "EmailPreference_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
