-- Registration status history (docs/ARCHITECTURE.md, "Registration status
-- history"; docs/DECISIONS.md, 2027-01-13). One row per status change of an
-- "RSVP", written by the trigger below and never by application code: a
-- registration created, a status changed, or a registration deleted
-- (cancelled or removed). Rows hold opaque ids, the two statuses, a reason,
-- the crew and walk-in flags and the time; no name, email, token or answer.
--
-- Locks: CREATE TABLE and its indexes touch no existing table. Each CREATE
-- TRIGGER takes SHARE ROW EXCLUSIVE on its table ("RSVP", "Event",
-- "EventInstance") until the migration commits, so registrations, check-ins
-- and event edits wait for it. Nothing is scanned or backfilled: the wait is
-- sub-second. Run it outside doors-open hours anyway.
--
-- Deliberately no foreign keys: a key check on every insert would take
-- FOR KEY SHARE on the Event row from paths that do not lock it first (a
-- decline), which can deadlock with a promotion holding Event FOR UPDATE.
-- Retention is by the two cleanup triggers instead: history goes with its
-- event or occurrence.

-- CreateTable
CREATE TABLE "RsvpStatusChange" (
    "id" TEXT NOT NULL,
    "eventId" TEXT,
    "eventInstanceId" TEXT,
    "rsvpId" TEXT NOT NULL,
    "fromStatus" "RsvpStatus",
    "toStatus" "RsvpStatus",
    "reason" TEXT NOT NULL DEFAULT 'unknown',
    "isCrew" BOOLEAN NOT NULL DEFAULT false,
    "isWalkIn" BOOLEAN NOT NULL DEFAULT false,
    "occurredAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RsvpStatusChange_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RsvpStatusChange_one_target" CHECK (num_nonnulls("eventId", "eventInstanceId") = 1),
    -- A real change: creation (from NULL), deletion (to NULL) or a new status.
    CONSTRAINT "RsvpStatusChange_changed" CHECK ("fromStatus" IS DISTINCT FROM "toStatus"),
    -- Keep in step with RSVP_CHANGE_REASONS (lib/rsvpStatusHistory.ts) and the trigger.
    CONSTRAINT "RsvpStatusChange_known_reason" CHECK ("reason" IN (
      'register', 'guest-cancel', 'attendance-decline', 'pass-cancel', 'organiser-remove', 'restore',
      'approve', 'decline', 'promote', 'reaccept', 'auto-promote', 'team', 'walk-in', 'walk-in-undo',
      'crew', 'unknown'
    ))
);

-- CreateIndex
CREATE INDEX "RsvpStatusChange_eventId_occurredAt_idx" ON "RsvpStatusChange"("eventId", "occurredAt");

-- CreateIndex
CREATE INDEX "RsvpStatusChange_eventInstanceId_occurredAt_idx" ON "RsvpStatusChange"("eventInstanceId", "occurredAt");

-- The history writer. It must never fail or block a registration write:
--   * an UPDATE that leaves the status alone records nothing;
--   * a DELETE whose event or occurrence is already gone is a cascade (an
--     event, occurrence, series or organisation being deleted) and records
--     nothing, since the history is about to be deleted with it;
--   * the reason comes from set_config('yuyu.rsvp_change_reason', ..., true)
--     in the writing transaction; a missing or unknown value is 'unknown';
--   * any error at all (a missing grant for a separate runtime role, a full
--     disk) is caught, logged as a WARNING with its SQLSTATE only, and the
--     registration write goes ahead without a history row.
-- It takes no row lock on any other table (no foreign keys, one unlocked
-- existence read on delete).
CREATE OR REPLACE FUNCTION "record_rsvp_status_change"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  change_reason text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."status" IS NOT DISTINCT FROM NEW."status" THEN
      RETURN NULL;
    END IF;
  END IF;
  BEGIN
    IF TG_OP = 'DELETE' THEN
      IF OLD."eventId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Event" WHERE "id" = OLD."eventId") THEN
        RETURN NULL;
      END IF;
      IF OLD."eventInstanceId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "EventInstance" WHERE "id" = OLD."eventInstanceId") THEN
        RETURN NULL;
      END IF;
    END IF;
    change_reason := current_setting('yuyu.rsvp_change_reason', true);
    IF change_reason IS NULL OR change_reason NOT IN (
      'register', 'guest-cancel', 'attendance-decline', 'pass-cancel', 'organiser-remove', 'restore',
      'approve', 'decline', 'promote', 'reaccept', 'auto-promote', 'team', 'walk-in', 'walk-in-undo',
      'crew'
    ) THEN
      change_reason := 'unknown';
    END IF;
    IF TG_OP = 'DELETE' THEN
      INSERT INTO "RsvpStatusChange" ("id", "eventId", "eventInstanceId", "rsvpId", "fromStatus", "toStatus", "reason", "isCrew", "isWalkIn", "occurredAt")
      VALUES (gen_random_uuid()::text, OLD."eventId", OLD."eventInstanceId", OLD."id", OLD."status", NULL, change_reason, OLD."isCrew", OLD."isWalkIn", clock_timestamp() AT TIME ZONE 'UTC');
    ELSIF TG_OP = 'INSERT' THEN
      INSERT INTO "RsvpStatusChange" ("id", "eventId", "eventInstanceId", "rsvpId", "fromStatus", "toStatus", "reason", "isCrew", "isWalkIn", "occurredAt")
      VALUES (gen_random_uuid()::text, NEW."eventId", NEW."eventInstanceId", NEW."id", NULL, NEW."status", change_reason, NEW."isCrew", NEW."isWalkIn", clock_timestamp() AT TIME ZONE 'UTC');
    ELSE
      INSERT INTO "RsvpStatusChange" ("id", "eventId", "eventInstanceId", "rsvpId", "fromStatus", "toStatus", "reason", "isCrew", "isWalkIn", "occurredAt")
      VALUES (gen_random_uuid()::text, NEW."eventId", NEW."eventInstanceId", NEW."id", OLD."status", NEW."status", change_reason, NEW."isCrew", NEW."isWalkIn", clock_timestamp() AT TIME ZONE 'UTC');
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'rsvp_status_history: change not recorded (SQLSTATE %)', SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "rsvp_status_history" ON "RSVP";
CREATE TRIGGER "rsvp_status_history"
  AFTER INSERT OR DELETE OR UPDATE OF "status" ON "RSVP"
  FOR EACH ROW EXECUTE FUNCTION "record_rsvp_status_change"();

-- Retention: history is kept for the life of its event or occurrence. These
-- fire after the foreign-key cascades of the same delete (trigger names sort
-- after "RI_ConstraintTrigger_*"), so the registrations are already gone.
CREATE OR REPLACE FUNCTION "delete_rsvp_status_history"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_TABLE_NAME = 'Event' THEN
    DELETE FROM "RsvpStatusChange" WHERE "eventId" = OLD."id";
  ELSE
    DELETE FROM "RsvpStatusChange" WHERE "eventInstanceId" = OLD."id";
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "rsvp_status_history_cleanup_event" ON "Event";
CREATE TRIGGER "rsvp_status_history_cleanup_event"
  AFTER DELETE ON "Event"
  FOR EACH ROW EXECUTE FUNCTION "delete_rsvp_status_history"();

DROP TRIGGER IF EXISTS "rsvp_status_history_cleanup_instance" ON "EventInstance";
CREATE TRIGGER "rsvp_status_history_cleanup_instance"
  AFTER DELETE ON "EventInstance"
  FOR EACH ROW EXECUTE FUNCTION "delete_rsvp_status_history"();
