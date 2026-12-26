-- Registration form use counts for event group pages (docs/EVENT_GROUPS.md,
-- "Registration form"), mirroring EventFormDailyStat and
-- EventFormFieldDailyStat. A group's form books several events at once, so
-- its counts belong to the group, not to any one event.
-- New tables only: no existing table is rewritten and no existing column
-- changes. The two foreign keys take a brief SHARE ROW EXCLUSIVE lock on
-- "EventGroup" while the constraint is added (the new tables are empty, so
-- there is nothing to validate). The previous release simply ignores both
-- tables. Rollback: DROP TABLE "EventGroupFormFieldDailyStat",
-- "EventGroupFormDailyStat" (counts only, nothing else refers to them).

-- CreateTable
CREATE TABLE "EventGroupFormDailyStat" (
    "groupId" TEXT NOT NULL,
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

    CONSTRAINT "EventGroupFormDailyStat_pkey" PRIMARY KEY ("groupId","day"),
    CONSTRAINT "EventGroupFormDailyStat_counts_non_negative" CHECK (
        "opened" >= 0 AND "started" >= 0 AND "blocked" >= 0 AND "submitted" >= 0 AND
        "registered" >= 0 AND "mobileRegistered" >= 0 AND "existing" >= 0 AND
        "refusedClosed" >= 0 AND "refusedInvalid" >= 0 AND "refusedLimited" >= 0 AND
        "refusedOther" >= 0 AND "abandoned" >= 0
    )
);

-- CreateTable
CREATE TABLE "EventGroupFormFieldDailyStat" (
    "groupId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "fieldKey" TEXT NOT NULL,
    "lastTouched" INTEGER NOT NULL DEFAULT 0,
    "furthest" INTEGER NOT NULL DEFAULT 0,
    "blocked" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventGroupFormFieldDailyStat_pkey" PRIMARY KEY ("groupId","day","fieldKey"),
    CONSTRAINT "EventGroupFormFieldDailyStat_counts_non_negative" CHECK ("lastTouched" >= 0 AND "furthest" >= 0 AND "blocked" >= 0),
    -- A group question key (EventGroupField.key) or "@" and a built-in code.
    CONSTRAINT "EventGroupFormFieldDailyStat_key_shape" CHECK ("fieldKey" ~ '^(@[A-Za-z]{1,24}|[A-Za-z0-9_]{1,64})$')
);

-- AddForeignKey
ALTER TABLE "EventGroupFormDailyStat" ADD CONSTRAINT "EventGroupFormDailyStat_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventGroupFormFieldDailyStat" ADD CONSTRAINT "EventGroupFormFieldDailyStat_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
