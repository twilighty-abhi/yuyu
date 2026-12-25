-- "Now and next" venue screen settings (docs/FEATURES.md, "Now and next screen").
-- One new, empty table: no rewrite or backfill of an existing table. The
-- foreign key takes a brief SHARE ROW EXCLUSIVE lock on "Event" for the
-- catalogue change: reads go on; writes wait for the catalogue change only.
-- The CHECK constraints are the last line behind the application's own
-- validation: the notice is one short line and the display link is stored
-- only as a hex SHA-256 digest, set together with its creation time.

-- CreateTable
CREATE TABLE "EventNowScreen" (
    "eventId" TEXT NOT NULL,
    "notice" TEXT NOT NULL DEFAULT '',
    "displayTokenHash" TEXT,
    "displayTokenCreatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventNowScreen_pkey" PRIMARY KEY ("eventId"),
    CONSTRAINT "EventNowScreen_notice_length" CHECK (char_length("notice") <= 200),
    CONSTRAINT "EventNowScreen_notice_single_line" CHECK ("notice" !~ '[\r\n]'),
    CONSTRAINT "EventNowScreen_display_token_shape" CHECK (
        ("displayTokenHash" IS NULL AND "displayTokenCreatedAt" IS NULL)
        OR ("displayTokenHash" ~ '^[0-9a-f]{64}$' AND "displayTokenCreatedAt" IS NOT NULL)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "EventNowScreen_displayTokenHash_key" ON "EventNowScreen"("displayTokenHash");

-- AddForeignKey
ALTER TABLE "EventNowScreen" ADD CONSTRAINT "EventNowScreen_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
