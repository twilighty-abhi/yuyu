-- Cookieless page visit counts (docs/FEATURES.md, "Page visits").
-- New tables only, plus one column with a constant default: no rewrite of an
-- existing table and only brief locks (ADD COLUMN with a constant default is
-- metadata-only on PostgreSQL 11+; the foreign keys lock "Event" briefly in
-- SHARE ROW EXCLUSIVE mode, which does not block reads or writes of events
-- for longer than the catalogue change).

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN "pageAnalyticsEnabled" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "EventPageDailyStat" (
    "eventId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "visitors" INTEGER NOT NULL DEFAULT 0,
    "mobileViews" INTEGER NOT NULL DEFAULT 0,
    "shortLinkVisits" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventPageDailyStat_pkey" PRIMARY KEY ("eventId","day"),
    CONSTRAINT "EventPageDailyStat_counts_non_negative" CHECK ("views" >= 0 AND "visitors" >= 0 AND "mobileViews" >= 0 AND "shortLinkVisits" >= 0)
);

-- CreateTable
CREATE TABLE "EventTrafficSource" (
    "eventId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "medium" TEXT NOT NULL DEFAULT '',
    "campaign" TEXT NOT NULL DEFAULT '',
    "views" INTEGER NOT NULL DEFAULT 0,
    "registrations" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventTrafficSource_pkey" PRIMARY KEY ("eventId","day","source","medium","campaign"),
    CONSTRAINT "EventTrafficSource_counts_non_negative" CHECK ("views" >= 0 AND "registrations" >= 0),
    CONSTRAINT "EventTrafficSource_value_shape" CHECK (
      "source" ~ '^[a-z0-9._-]{0,64}$' AND "medium" ~ '^[a-z0-9._-]{0,64}$' AND "campaign" ~ '^[a-z0-9._-]{0,64}$'
    )
);

-- AddForeignKey
ALTER TABLE "EventPageDailyStat" ADD CONSTRAINT "EventPageDailyStat_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventTrafficSource" ADD CONSTRAINT "EventTrafficSource_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
