-- Registration form use counts (docs/FEATURES.md, "Registration form").
-- New tables only: no rewrite of an existing table. The foreign keys lock
-- "Event" briefly in SHARE ROW EXCLUSIVE mode, which does not block reads or
-- writes of events for longer than the catalogue change (the same note as
-- 20270110000000_page_analytics). No enum values: the previous release
-- simply ignores both tables. Rollback: DROP TABLE "EventFormFieldDailyStat",
-- "EventFormDailyStat" (counts only, nothing else refers to them).

-- CreateTable
CREATE TABLE "EventFormDailyStat" (
    "eventId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "opened" INTEGER NOT NULL DEFAULT 0,
    "started" INTEGER NOT NULL DEFAULT 0,
    "blocked" INTEGER NOT NULL DEFAULT 0,
    "submitted" INTEGER NOT NULL DEFAULT 0,
    "registered" INTEGER NOT NULL DEFAULT 0,
    "mobileRegistered" INTEGER NOT NULL DEFAULT 0,
    "existing" INTEGER NOT NULL DEFAULT 0,
    "refusedClosed" INTEGER NOT NULL DEFAULT 0,
    "refusedInvalid" INTEGER NOT NULL DEFAULT 0,
    "refusedLimited" INTEGER NOT NULL DEFAULT 0,
    "refusedOther" INTEGER NOT NULL DEFAULT 0,
    "abandoned" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventFormDailyStat_pkey" PRIMARY KEY ("eventId","day"),
    CONSTRAINT "EventFormDailyStat_counts_non_negative" CHECK (
        "opened" >= 0 AND "started" >= 0 AND "blocked" >= 0 AND "submitted" >= 0 AND
        "registered" >= 0 AND "mobileRegistered" >= 0 AND "existing" >= 0 AND
        "refusedClosed" >= 0 AND "refusedInvalid" >= 0 AND "refusedLimited" >= 0 AND
        "refusedOther" >= 0 AND "abandoned" >= 0
    )
);

-- CreateTable
CREATE TABLE "EventFormFieldDailyStat" (
    "eventId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "fieldKey" TEXT NOT NULL,
    "lastTouched" INTEGER NOT NULL DEFAULT 0,
    "furthest" INTEGER NOT NULL DEFAULT 0,
    "blocked" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventFormFieldDailyStat_pkey" PRIMARY KEY ("eventId","day","fieldKey"),
    CONSTRAINT "EventFormFieldDailyStat_counts_non_negative" CHECK ("lastTouched" >= 0 AND "furthest" >= 0 AND "blocked" >= 0),
    -- A question key (app/actions/registration-form.ts) or "@" and a built-in code.
    CONSTRAINT "EventFormFieldDailyStat_key_shape" CHECK ("fieldKey" ~ '^(@[A-Za-z]{1,24}|[A-Za-z0-9_]{1,64})$')
);

-- AddForeignKey
ALTER TABLE "EventFormDailyStat" ADD CONSTRAINT "EventFormDailyStat_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventFormFieldDailyStat" ADD CONSTRAINT "EventFormFieldDailyStat_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
