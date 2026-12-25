-- Shared badge designs (docs/FEATURES.md, "Badge printing"; roadmap item 5.2,
-- step 1): one design per event, so every check-in desk prints the same badge.
-- One new table only: no rewrite of an existing table, no enum values and no
-- existing row changes. The foreign keys take a brief SHARE ROW EXCLUSIVE lock
-- on "Event" and "User" for the catalogue change, which does not block reads
-- or writes of those rows.
-- The CHECK constraints are the last line behind the application's own
-- validation (lib/badgeDesignSchema.ts): the design is a JSON object of a
-- bounded size, and versions start at 1.

-- CreateTable
CREATE TABLE "EventBadgeDesign" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "design" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventBadgeDesign_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EventBadgeDesign_design_object" CHECK (jsonb_typeof("design") = 'object'),
    CONSTRAINT "EventBadgeDesign_design_size" CHECK (octet_length("design"::text) <= 32768),
    CONSTRAINT "EventBadgeDesign_version_positive" CHECK ("version" >= 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "EventBadgeDesign_eventId_key" ON "EventBadgeDesign"("eventId");

-- AddForeignKey
ALTER TABLE "EventBadgeDesign" ADD CONSTRAINT "EventBadgeDesign_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventBadgeDesign" ADD CONSTRAINT "EventBadgeDesign_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
