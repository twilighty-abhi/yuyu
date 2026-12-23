-- Cookieless page visit counts for event group pages (docs/EVENT_GROUPS.md,
-- "Page visits"), mirroring EventPageDailyStat and EventTrafficSource.
-- New tables only: no existing table is rewritten and no existing column
-- changes. The two foreign keys take a brief SHARE ROW EXCLUSIVE lock on
-- "EventGroup" while the constraint is added (the new tables are empty, so
-- there is nothing to validate); reads and writes of groups wait only for the
-- catalogue change.

-- CreateTable
CREATE TABLE "EventGroupPageDailyStat" (
    "groupId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "visitors" INTEGER NOT NULL DEFAULT 0,
    "mobileViews" INTEGER NOT NULL DEFAULT 0,
    "shortLinkVisits" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventGroupPageDailyStat_pkey" PRIMARY KEY ("groupId","day"),
    CONSTRAINT "EventGroupPageDailyStat_counts_non_negative" CHECK ("views" >= 0 AND "visitors" >= 0 AND "mobileViews" >= 0 AND "shortLinkVisits" >= 0)
);

-- CreateTable
CREATE TABLE "EventGroupTrafficSource" (
    "groupId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "medium" TEXT NOT NULL DEFAULT '',
    "campaign" TEXT NOT NULL DEFAULT '',
    "views" INTEGER NOT NULL DEFAULT 0,
    "registrations" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventGroupTrafficSource_pkey" PRIMARY KEY ("groupId","day","source","medium","campaign"),
    CONSTRAINT "EventGroupTrafficSource_counts_non_negative" CHECK ("views" >= 0 AND "registrations" >= 0),
    CONSTRAINT "EventGroupTrafficSource_value_shape" CHECK (
      "source" ~ '^[a-z0-9._-]{0,64}$' AND "medium" ~ '^[a-z0-9._-]{0,64}$' AND "campaign" ~ '^[a-z0-9._-]{0,64}$'
    )
);

-- AddForeignKey
ALTER TABLE "EventGroupPageDailyStat" ADD CONSTRAINT "EventGroupPageDailyStat_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventGroupTrafficSource" ADD CONSTRAINT "EventGroupTrafficSource_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
