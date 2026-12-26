import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

describe("production migration safety contracts", () => {
  it("preserves standalone schedule rows before replacing their legacy column", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20260828130000_event_website_program/migration.sql"), "utf8");
    const backup = sql.indexOf('CREATE TEMP TABLE "_standalone_schedule_migration"');
    const deletion = sql.indexOf('DELETE FROM "EventScheduleItem" WHERE "eventId" IS NOT NULL');
    const restore = sql.indexOf('FROM "_standalone_schedule_migration";');
    expect(backup).toBeGreaterThanOrEqual(0);
    expect(deletion).toBeGreaterThan(backup);
    expect(restore).toBeGreaterThan(deletion);
  });

  it("restores cascade-safe auditing and covers collaborator security tables", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20260829180000_production_readiness_integrity/migration.sql"), "utf8");
    expect(sql).toContain("IF TG_OP = 'DELETE' THEN\n    organisation_id := NULL;");
    expect(sql).toContain('audit_fallback_eventcollaborator"');
    expect(sql).toContain('audit_fallback_eventcollaboratorinvite"');
  });

  it("backfills immutable feedback field semantics before allowing field removal", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20260830020000_feedback_answer_snapshots/migration.sql"), "utf8");
    const addSnapshots = sql.indexOf('ADD COLUMN "fieldKey"');
    const backfill = sql.indexOf('UPDATE "EventFeedbackAnswer" AS answer');
    const notNull = sql.indexOf('ALTER COLUMN "fieldKey" SET NOT NULL');
    const setNull = sql.indexOf('ON DELETE SET NULL');
    expect(addSnapshots).toBeGreaterThanOrEqual(0);
    expect(backfill).toBeGreaterThan(addSnapshots);
    expect(notNull).toBeGreaterThan(backfill);
    expect(setNull).toBeGreaterThan(notNull);
  });

  it("normalizes outbox rows before enforcing the queue state machine", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20260830030000_outbox_state_integrity/migration.sql"), "utf8");
    const removeCapabilities = sql.indexOf('DELETE FROM "OutboxMessage"');
    const redactLegacyErrors = sql.indexOf("Legacy delivery failure detail redacted");
    const clearLocks = sql.indexOf('SET "lockedAt" = NULL');
    const repairSent = sql.indexOf('SET "sentAt" = COALESCE');
    const constraint = sql.indexOf('ADD CONSTRAINT "OutboxMessage_state_shape"');
    expect(removeCapabilities).toBeGreaterThanOrEqual(0);
    expect(redactLegacyErrors).toBeGreaterThan(removeCapabilities);
    expect(clearLocks).toBeGreaterThan(redactLegacyErrors);
    expect(repairSent).toBeGreaterThan(clearLocks);
    expect(constraint).toBeGreaterThan(repairSent);
  });

  it("adds event broadcasts without touching existing tables, types, or indexes", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261013000000_event_broadcasts/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!EventBroadcast")/);
    expect(sql).toContain('CREATE TABLE "EventBroadcast"');
    expect(sql).toContain('"EventBroadcast_statuses_nonempty" CHECK (cardinality("statuses") > 0)');
    expect(sql).toContain('REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('REFERENCES "User"("id") ON DELETE SET NULL');
  });

  it("adds broadcast drafts as a new table that cascades with its event and author", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261022000000_event_broadcast_drafts/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!EventBroadcastDraft")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).toContain('CREATE TABLE "EventBroadcastDraft"');
    expect(sql).toContain('CREATE UNIQUE INDEX "EventBroadcastDraft_eventId_userId_key" ON "EventBroadcastDraft"("eventId", "userId")');
    expect(sql).toContain('CHECK (char_length("subject") <= 150)');
    expect(sql).toContain('FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE');
  });

  it("adds organisation webhooks as new tables only, cascading with the organisation", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261023010000_org_webhooks/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!WebhookEndpoint"|WebhookDelivery")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).toContain('CREATE TABLE "WebhookEndpoint"');
    expect(sql).toContain('CREATE TABLE "WebhookDelivery"');
    expect(sql).toContain('CREATE UNIQUE INDEX "WebhookDelivery_endpointId_eventId_key"');
    expect(sql).toContain('FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE');
    expect(sql).toContain('FOREIGN KEY ("endpointId") REFERENCES "WebhookEndpoint"("id") ON DELETE CASCADE');
    expect(sql).toContain('CHECK (("status" = \'PROCESSING\') = ("lockedAt" IS NOT NULL))');
  });

  it("adds check-in lists as new tables without touching entry check-in", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261023000000_check_in_lists/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!CheckInList(Record|Event)?")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).toContain('CREATE UNIQUE INDEX "CheckInList_eventId_active_name_key" ON "CheckInList"("eventId", lower("name")) WHERE NOT "archived"');
    expect(sql).toContain('CREATE UNIQUE INDEX "CheckInListRecord_listId_rsvpId_key" ON "CheckInListRecord"("listId", "rsvpId")');
    expect(sql).toContain('FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('"CheckInListRecord_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE');
    expect(sql).toContain('"CheckInListRecord_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL');
    expect(sql).toContain('"CheckInListEvent_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE SET NULL');
    expect(sql).toContain(`CHECK ("source" IN ('online', 'mobile-scan', 'mobile-manual'))`);
  });

  it("adds team registration without rewriting existing rows", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261024000000_team_registration/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).toContain('ADD COLUMN     "registrationMode" "RegistrationMode" NOT NULL DEFAULT \'INDIVIDUAL\'');
    expect(sql).toContain('ALTER TABLE "RSVP" ADD COLUMN     "teamId" TEXT;');
    expect(sql).toContain('"Event_team_min_size_positive" CHECK ("teamMinSize" IS NULL OR "teamMinSize" >= 1)');
    expect(sql).toContain('"Event_team_max_size_at_least_two" CHECK ("teamMaxSize" IS NULL OR "teamMaxSize" >= 2)');
    expect(sql).toContain('"Event_team_size_order" CHECK ("teamMinSize" IS NULL OR "teamMaxSize" IS NULL OR "teamMaxSize" >= "teamMinSize")');
    expect(sql).toContain('"Event_team_mode_requires_max_size" CHECK ("registrationMode" <> \'TEAM\' OR "teamMaxSize" IS NOT NULL)');
    expect(sql).toContain('CREATE UNIQUE INDEX "TeamJoinRequest_one_pending_per_team_rsvp" ON "TeamJoinRequest"("teamId", "rsvpId") WHERE "status" = \'PENDING\'');
    expect(sql).toContain('CREATE UNIQUE INDEX "Team_eventId_nameKey_key"');
    expect(sql).toContain('CREATE UNIQUE INDEX "Team_manageTokenHash_key"');
    expect(sql).toContain('"RSVP_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE SET NULL');
    expect(sql).toContain('"Team_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('"TeamSeekerProfile_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE');
    expect(sql).toContain('"TeamJoinRequest_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE');
  });

  it("adds hackathon judging without rewriting existing rows", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261024010000_hackathon_judging/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).toContain(`ALTER TYPE "EventPermission" ADD VALUE 'JUDGE';`);
    expect(sql).toContain('ADD COLUMN     "submissionsEnabled" BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('ADD COLUMN     "judgingStatus" "JudgingStatus" NOT NULL DEFAULT \'NOT_STARTED\'');
    expect(sql).toContain('"Submission_exactly_one_entrant" CHECK (num_nonnulls("teamId", "rsvpId") = 1)');
    expect(sql).toContain('"Event_submission_window_order" CHECK ("submissionsOpenAt" IS NULL OR "submissionsCloseAt" IS NULL OR "submissionsCloseAt" > "submissionsOpenAt")');
    expect(sql).toContain('"JudgingCriterion_weight_range" CHECK ("weight" BETWEEN 1 AND 10)');
    expect(sql).toContain('"JudgingCriterion_max_score_range" CHECK ("maxScore" BETWEEN 1 AND 10)');
    expect(sql).toContain('"JudgeScore_score_range" CHECK ("score" BETWEEN 0 AND 10)');
    expect(sql).toContain('"EventAwardWinner_place_positive" CHECK ("place" >= 1)');
    expect(sql).toContain('CREATE UNIQUE INDEX "Submission_teamId_key"');
    expect(sql).toContain('CREATE UNIQUE INDEX "Submission_rsvpId_key"');
    expect(sql).toContain('CREATE UNIQUE INDEX "SubmissionLink_tokenHash_key"');
    expect(sql).toContain('CREATE UNIQUE INDEX "JudgeScore_submissionId_judgeUserId_criterionId_key"');
    expect(sql).toContain('CREATE UNIQUE INDEX "JudgeReview_submissionId_judgeUserId_key"');
    expect(sql).toContain('CREATE UNIQUE INDEX "EventAwardWinner_awardId_place_key"');
    expect(sql).toContain('"Submission_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE');
    expect(sql).toContain('"Submission_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE');
    expect(sql).toContain('"Submission_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
  });

  it("adds the results announcement marker as a nullable column", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261024020000_judging_results_announced/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).toContain('ALTER TABLE "Event" ADD COLUMN "resultsAnnouncedAt" TIMESTAMP(3);');
  });

  it("adds judging operations settings without rewriting existing rows", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261025000000_judging_ops/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).toContain(`CREATE TYPE "ScoreNormalization" AS ENUM ('RAW', 'ZSCORE');`);
    expect(sql).toContain('ALTER TABLE "Event" ADD COLUMN "reviewsPerProject" INTEGER;');
    expect(sql).toContain('ALTER TABLE "Event" ADD COLUMN "scoreNormalization" "ScoreNormalization" NOT NULL DEFAULT \'RAW\';');
    expect(sql).toContain('"Event_reviews_per_project_range"');
    expect(sql).toContain('CHECK ("reviewsPerProject" IS NULL OR "reviewsPerProject" BETWEEN 1 AND 20)');
  });

  it("adds the hackathon email switches as NOT NULL DEFAULT false columns without rewriting rows", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261028010000_hackathon_email_toggles/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).toContain('ALTER TABLE "Event" ADD COLUMN "emailEntrantsOnResults" BOOLEAN NOT NULL DEFAULT false;');
    expect(sql).toContain('ALTER TABLE "Event" ADD COLUMN "emailSubmissionReceipts" BOOLEAN NOT NULL DEFAULT false;');
    expect(sql.match(/ADD COLUMN/g)).toHaveLength(2);
  });

  it("adds saved views as a new table that cascades from its event, organisation and creator", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261025010000_saved_views/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/ALTER TABLE "(Event|User|Organisation)"/);
    expect(sql).toContain(`CREATE TYPE "SavedViewSurface" AS ENUM ('GUESTS_PEOPLE', 'GUESTS_TEAMS', 'JUDGING_SUBMISSIONS', 'JUDGING_RESULTS', 'JUDGING_PROGRESS');`);
    expect(sql).toContain('"shared" BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('"SavedView_name_length" CHECK (char_length("name") BETWEEN 1 AND 60)');
    expect(sql).toContain(`"SavedView_params_object" CHECK (jsonb_typeof("params") = 'object')`);
    expect(sql).toContain('CREATE INDEX "SavedView_eventId_surface_idx" ON "SavedView"("eventId", "surface");');
    expect(sql).toContain('"SavedView_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('"SavedView_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE');
    expect(sql).toContain('"SavedView_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE');
  });

  it("adds organisation email templates as a new table that cascades from its organisation", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270115000000_organisation_email_templates/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/ALTER TABLE "(User|Organisation)"/);
    expect(sql).not.toMatch(/CREATE TYPE/);
    expect(sql).toContain(`"OrganisationEmailTemplate_kind_shape" CHECK ("kind" ~ '^[a-z][a-z-]{0,62}$')`);
    expect(sql).toContain('"OrganisationEmailTemplate_html_length" CHECK (char_length("html") BETWEEN 1 AND 100000)');
    expect(sql).toContain(`"OrganisationEmailTemplate_accent_shape" CHECK ("accentColor" IS NULL OR "accentColor" ~ '^#[0-9a-fA-F]{6}$')`);
    expect(sql).toContain('CREATE UNIQUE INDEX "OrganisationEmailTemplate_organisationId_kind_key" ON "OrganisationEmailTemplate"("organisationId", "kind");');
    expect(sql).toContain('"OrganisationEmailTemplate_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE');
    expect(sql).toContain('"OrganisationEmailTemplate_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE SET NULL');
  });

  it("adds custom roles as new tables and nullable member-only columns", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270204100000_custom_roles/migration.sql"), "utf8");
    const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/\b(DROP|RENAME|INSERT)\b/i);
    expect(code).not.toMatch(/^\s*(UPDATE|DELETE)\s/im);
    expect(code).not.toMatch(/CREATE TYPE|ALTER TYPE/);
    // The only changes to existing tables: one nullable column each, and their constraints.
    expect(code).toContain('ALTER TABLE "Membership" ADD COLUMN "customRoleId" TEXT;');
    expect(code).toContain('ALTER TABLE "OrganisationInvite" ADD COLUMN "customRoleId" TEXT;');
    expect(code).not.toMatch(/ALTER TABLE "(User|Organisation|Event|RSVP)"/);
    expect(code).toContain(`ADD CONSTRAINT "Membership_custom_role_member_only" CHECK ("customRoleId" IS NULL OR "role" = 'MEMBER') NOT VALID;`);
    expect(code).toContain('VALIDATE CONSTRAINT "Membership_custom_role_member_only";');
    expect(code).toContain(`ADD CONSTRAINT "OrganisationInvite_custom_role_member_only" CHECK ("customRoleId" IS NULL OR "role" = 'MEMBER') NOT VALID;`);
    expect(code).toContain('"Membership_customRoleId_fkey" FOREIGN KEY ("customRoleId") REFERENCES "OrganisationRole"("id") ON DELETE SET NULL');
    expect(code).toContain('"OrganisationInvite_customRoleId_fkey" FOREIGN KEY ("customRoleId") REFERENCES "OrganisationRole"("id") ON DELETE SET NULL');
    expect(code).toContain('"OrganisationRole_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE');
    expect(code).toContain('"CollaboratorPreset_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE');
    expect(code).toContain('CREATE UNIQUE INDEX "OrganisationRole_organisationId_active_name_key" ON "OrganisationRole"("organisationId", lower("name")) WHERE "archivedAt" IS NULL;');
  });

  it("adds the large-event indexes with CREATE INDEX only", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261026000000_large_event_indexes/migration.sql"), "utf8");
    const statements = sql
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(6);
    // Prisma applies a migration in a transaction, so no CONCURRENTLY; IF NOT EXISTS lets operators pre-build them.
    for (const statement of statements) expect(statement).toMatch(/^CREATE INDEX IF NOT EXISTS "[A-Za-z_]+" ON "(RSVP|Team|Submission|EventInvite)"\("[A-Za-z]+"(, "[A-Za-z]+")*\)$/);
    const code = statements.join("\n");
    expect(code).not.toMatch(/\b(DROP|ALTER|UPDATE|DELETE|INSERT|UNIQUE|CONCURRENTLY)\b/i);
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "RSVP_eventId_createdAt_id_idx" ON "RSVP"("eventId", "createdAt", "id");');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "Submission_eventId_status_submittedAt_id_idx" ON "Submission"("eventId", "status", "submittedAt", "id");');
  });
  it("adds attendance confirmation as a new table and one defaulted Event column, with no scheduling fields", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20261028000000_attendance_confirmation/migration.sql"), "utf8");
    const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/\b(DROP|INSERT|RENAME)\b/i);
    expect(code).not.toMatch(/^\s*(UPDATE|DELETE)\s/im);
    // The only change to an existing table is one column with a constant default.
    expect(code.match(/ALTER TABLE "Event"/g)).toHaveLength(1);
    expect(code).toContain('ALTER TABLE "Event" ADD COLUMN "attendanceCheckReleaseOnDecline" BOOLEAN NOT NULL DEFAULT false;');
    expect(code).not.toMatch(/ALTER TABLE "(RSVP|User|Organisation|OutboxMessage)"/);
    // Sending is manual only: nothing in the schema schedules a send.
    expect(code).not.toMatch(/schedul|sendAt|autoSend|leadHours/i);
    expect(code).toContain(`CREATE TYPE "AttendanceResponse" AS ENUM ('ATTENDING', 'NOT_ATTENDING');`);
    expect(code).toContain('CREATE UNIQUE INDEX "AttendanceCheck_rsvpId_key" ON "AttendanceCheck"("rsvpId");');
    expect(code).toContain('CREATE UNIQUE INDEX "AttendanceCheck_tokenHash_key" ON "AttendanceCheck"("tokenHash");');
    expect(code).toContain('CREATE INDEX "AttendanceCheck_eventId_response_idx" ON "AttendanceCheck"("eventId", "response");');
    expect(code).toContain(`"AttendanceCheck_token_hash_shape" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$')`);
    expect(code).toContain('"AttendanceCheck_note_length" CHECK ("note" IS NULL OR char_length("note") <= 500)');
    expect(code).toContain('"AttendanceCheck_response_pair" CHECK (("response" IS NULL) = ("respondedAt" IS NULL))');
    expect(code).toContain('"AttendanceCheck_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE');
    expect(code).toContain('"AttendanceCheck_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
  });

  it("makes the production schema check require both attendance foreign keys to cascade", () => {
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const fk of ["AttendanceCheck_rsvpId_fkey", "AttendanceCheck_eventId_fkey"]) {
      // Queried from pg_constraint, required to exist, and required to be ON DELETE CASCADE.
      expect(script).toContain(`'${fk}'`);
      expect(script).toMatch(new RegExp(`"${fk}"[^\\n]*\\.filter\\(\\(name\\) => !constraintNames\\.has\\(name\\)\\)`));
      expect(script).toContain(`row.conname === "${fk}" && row.confdeltype === "c") ? [] : ["${fk}:ON DELETE CASCADE"]`);
    }
  });

  it("makes the production schema check require the event-group pass and walk-in objects", () => {
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["Pass", "PassBooking", "PassAnswer", "RSVP.passId", "RSVP.isWalkIn", "EventGroup.accentColor", "RSVP_pass_attendee_key", "RSVP_crew_without_pass", "EventGroup_accent_color_hex", "RSVP_walk_in_shape", "Event_walk_in_places_range", "Event_walk_in_places_mode", "RSVP_eventId_passId_key"]) {
      expect(script).toContain(`"${name}"`);
    }
    for (const column of ["entryMode", "walkInPlaces", "stationCanAdmitWalkIns", "stationCanOverrideCapacity"]) expect(script).toContain(`"${column}"`);
    expect(script).toContain(`row.conname === "RSVP_passId_fkey" && row.confdeltype === "a") ? [] : ["RSVP_passId_fkey:ON DELETE NO ACTION"]`);
  });
  it("adds shared badge designs as one new table that cascades with its event", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270201120000_event_badge_designs/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!EventBadgeDesign")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).not.toMatch(/\bCREATE TYPE\b/);
    expect(sql).toContain('CREATE TABLE "EventBadgeDesign"');
    expect(sql).toContain('CREATE UNIQUE INDEX "EventBadgeDesign_eventId_key" ON "EventBadgeDesign"("eventId")');
    expect(sql).toContain(`"EventBadgeDesign_design_object" CHECK (jsonb_typeof("design") = 'object')`);
    expect(sql).toContain('"EventBadgeDesign_design_size" CHECK (octet_length("design"::text) <= 32768)');
    expect(sql).toContain('"EventBadgeDesign_version_positive" CHECK ("version" >= 1)');
    expect(sql).toContain('FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE SET NULL');
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["EventBadgeDesign", "EventBadgeDesign_design_object", "EventBadgeDesign_design_size", "EventBadgeDesign_version_positive", "EventBadgeDesign_eventId_key"]) expect(script).toContain(`"${name}"`);
  });

  it("adds bulk badge print runs as two new tables that cascade with their event and registrations", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270204120100_badge_print_runs/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!BadgePrint"|BadgePrintItem")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).not.toMatch(/\bCREATE TYPE\b/);
    expect(sql).toContain('CREATE TABLE "BadgePrint"');
    expect(sql).toContain('CREATE TABLE "BadgePrintItem"');
    expect(sql).toContain('"BadgePrint_badge_count_range" CHECK ("badgeCount" BETWEEN 1 AND 5000)');
    expect(sql).toContain(`"BadgePrint_known_layout" CHECK ("layout" IN ('single', 'a4', 'letter'))`);
    expect(sql).toContain(`"BadgePrint_known_sort" CHECK ("sort" IN ('firstName', 'lastName', 'team', 'registration'))`);
    expect(sql).toContain('"BadgePrintItem_position_range" CHECK ("position" BETWEEN 0 AND 4999)');
    expect(sql).toContain('CREATE UNIQUE INDEX "BadgePrintItem_badgePrintId_rsvpId_key" ON "BadgePrintItem"("badgePrintId", "rsvpId")');
    expect(sql).toContain('FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    expect(sql).toContain('FOREIGN KEY ("printedByUserId") REFERENCES "User"("id") ON DELETE SET NULL');
    expect(sql).toContain('FOREIGN KEY ("badgePrintId") REFERENCES "BadgePrint"("id") ON DELETE CASCADE');
    expect(sql).toContain('FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE');
    // No ticket token is ever stored with a print run.
    expect(sql.replace(/^--.*$/gm, "")).not.toMatch(/token/i);
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["BadgePrint", "BadgePrintItem", "BadgePrint_badge_count_range", "BadgePrint_known_layout", "BadgePrint_known_sort", "BadgePrintItem_position_range", "BadgePrintItem_badgePrintId_rsvpId_key"]) expect(script).toContain(`"${name}"`);
  });

  it("adds calendar feeds as one Event column, its trigger and one new table, nothing destructive", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270204120000_calendar_feeds/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).not.toMatch(/\bCREATE TYPE\b/);
    expect(sql).toContain('ALTER TABLE "Event" ADD COLUMN "calendarSequence" INTEGER NOT NULL DEFAULT 0;');
    expect(sql).toContain('CREATE TABLE "PersonalCalendarFeed"');
    expect(sql).toContain(`"PersonalCalendarFeed_token_hash_shape" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$')`);
    expect(sql).toContain('CREATE UNIQUE INDEX "PersonalCalendarFeed_tokenHash_key"');
    expect(sql).toContain('FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE');
    expect(sql).toContain('CREATE TRIGGER "Event_calendar_sequence"');
    expect(sql).toContain("BEFORE UPDATE ON \"Event\"");
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["Event_calendar_sequence", "PersonalCalendarFeed", "PersonalCalendarFeed_token_hash_shape", "PersonalCalendarFeed_tokenHash_key"]) expect(script).toContain(`'${name}'`);
  });
  it("adds the personal agenda as one new table with cascading keys, nothing destructive", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270207160000_personal_agenda/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO|ALTER TYPE|CREATE TYPE)\b/m);
    expect(sql).not.toMatch(/ALTER TABLE "(RSVP|EventSession)"/);
    expect(sql).toContain('CREATE TABLE "AgendaItem"');
    expect(sql).toContain('CONSTRAINT "AgendaItem_pkey" PRIMARY KEY ("rsvpId","sessionId")');
    expect(sql).toContain('CREATE INDEX "AgendaItem_sessionId_idx" ON "AgendaItem"("sessionId");');
    expect(sql).toContain('FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE');
    expect(sql).toContain('FOREIGN KEY ("sessionId") REFERENCES "EventSession"("id") ON DELETE CASCADE');
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["AgendaItem", "AgendaItem_pkey", "AgendaItem_sessionId_idx"]) expect(script).toContain(`'${name}'`);
  });
  it("adds the personal agenda switch as one catalogue-only column, off by default", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270207160100_agenda_switch/migration.sql"), "utf8");
    const statements = sql.split("\n").filter((line) => line.trim() && !line.trim().startsWith("--"));
    expect(statements).toEqual(['ALTER TABLE "EventPage" ADD COLUMN "agendaEnabled" BOOLEAN NOT NULL DEFAULT false;']);
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    expect(script).toContain('"EventPage.agendaEnabled"');
  });

  it("adds session check-in additively: catalogue-only columns, widened CHECKs without a scan, and the name index narrowed", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270208180000_session_check_in/migration.sql"), "utf8");
    const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/\b(CREATE|ALTER) TYPE\b/);
    expect(code).not.toMatch(/DROP (TABLE|COLUMN)/i);
    expect(code).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    // The only DROPs: the two source CHECKs (re-added wider) and the name index (re-created narrower).
    expect(code.match(/\bDROP\b/gi)).toHaveLength(3);
    expect(code).toContain('ALTER TABLE "Event" ADD COLUMN     "sessionCheckIn" BOOLEAN NOT NULL DEFAULT false,');
    expect(code).toContain('ADD COLUMN     "stationSessionCheckIn" BOOLEAN NOT NULL DEFAULT false;');
    expect(code).toContain('ALTER TABLE "CheckInList" ADD COLUMN     "sessionId" TEXT,');
    expect(code).toContain('ADD COLUMN     "stationEnabled" BOOLEAN NOT NULL DEFAULT false;');
    expect(code).toContain(`CHECK ("source" IN ('online', 'mobile-scan', 'mobile-manual', 'venue-station')) NOT VALID;`);
    expect(code.match(/'venue-station'/g)).toHaveLength(2);
    expect(code).toContain('CHECK (NOT "stationEnabled" OR "sessionId" IS NULL) NOT VALID;');
    // Not validated inside the migration's transaction: no scan under ACCESS EXCLUSIVE.
    expect(code).not.toMatch(/VALIDATE CONSTRAINT/);
    expect(code).toContain('CREATE UNIQUE INDEX "CheckInList_eventId_active_name_key" ON "CheckInList"("eventId", lower("name")) WHERE NOT "archived" AND "sessionId" IS NULL;');
    expect(code).toContain('CREATE UNIQUE INDEX "CheckInList_sessionId_key" ON "CheckInList"("sessionId");');
    expect(code).toContain('FOREIGN KEY ("sessionId") REFERENCES "EventSession"("id") ON DELETE CASCADE');
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["Event.sessionCheckIn", "Event.stationSessionCheckIn", "CheckInList.sessionId", "CheckInList.stationEnabled", "CheckInList_station_custom_only", "CheckInList_sessionId_fkey", "CheckInList_sessionId_key", "venue-station"]) expect(script).toContain(name);
  });

  it("adds on-the-spot registration additively, relaxing the walk-in CHECK without a scan", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270204150000_standalone_walk_ins/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bCREATE TYPE\b/);
    expect(sql).not.toMatch(/DROP (TABLE|COLUMN|INDEX)/i);
    // The only DROP replaces the stricter walk-in rule with one it implies.
    expect(sql.match(/\bDROP\b/gi)).toHaveLength(1);
    expect(sql).toContain('ALTER TABLE "RSVP" DROP CONSTRAINT "RSVP_walk_in_needs_pass";');
    expect(sql).toContain('ADD CONSTRAINT "RSVP_walk_in_shape"');
    expect(sql).toContain('CHECK (NOT "isWalkIn" OR "passId" IS NOT NULL OR ("eventId" IS NOT NULL AND NOT "isCrew" AND "guardianRsvpId" IS NULL)) NOT VALID;');
    expect(sql).toContain('CHECK (NOT "registeredAtDoor" OR ("isWalkIn" AND "passId" IS NULL)) NOT VALID;');
    // Not validated inside the migration's transaction: no scan of "RSVP" under ACCESS EXCLUSIVE.
    expect(sql).not.toMatch(/VALIDATE CONSTRAINT/);
    expect(sql).toContain('ALTER TABLE "RSVP" ADD COLUMN     "registeredAtDoor" BOOLEAN NOT NULL DEFAULT false;');
    // The only data change resets walk-in settings left behind by a group, on events outside one.
    expect(sql.match(/^UPDATE\b/gm)).toHaveLength(1);
    expect(sql).toMatch(/UPDATE "Event"[\s\S]*WHERE "eventGroupId" IS NULL/);
    expect(sql).not.toMatch(/^\s*(DELETE FROM|INSERT INTO)\b/m);
    expect(sql).toContain('CREATE TABLE "EventDoorRegistration"');
    expect(sql).toContain(`"EventDoorRegistration_key_hash_shape" CHECK ("keyHash" ~ '^[0-9a-f]{64}$')`);
    expect(sql).toContain('"EventDoorRegistration_opens_range" CHECK ("opensMinutesBefore" BETWEEN 0 AND 1440)');
    expect(sql).toContain('CREATE UNIQUE INDEX "EventDoorRegistration_keyHash_key"');
    expect(sql).toContain('FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE');
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["EventDoorRegistration", "RSVP.registeredAtDoor", "EventDoorRegistration_key_hash_shape", "EventDoorRegistration_opens_range", "EventDoorRegistration_keyHash_key", "RSVP_walk_in_shape", "RSVP_door_registration_shape"]) expect(script).toContain(name);
    expect(script).not.toContain("RSVP_walk_in_needs_pass");
  });

  it("adds the call for speakers as new tables and one unused enum value, touching no existing row", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270205020000_speaker_call/migration.sql"), "utf8");
    const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/\bDROP\b/i);
    expect(code).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    // Only new tables are altered (constraints and keys), never an existing one.
    const altered = [...code.matchAll(/ALTER TABLE "([A-Za-z]+)"/g)].map((match) => match[1]);
    expect(new Set(altered)).toEqual(new Set(["SpeakerCall", "SpeakerCallFormat", "SpeakerCallField", "SpeakerProposal", "ProposalSpeaker", "ProposalAnswer", "ProposalReview"]));
    // The new grant is added but never used in the same transaction.
    expect(code).toContain(`ALTER TYPE "EventPermission" ADD VALUE 'REVIEW_PROPOSALS';`);
    expect(code.match(/REVIEW_PROPOSALS/g)).toHaveLength(1);
    expect(code).toContain(`"SpeakerProposal_manage_token_hash_shape" CHECK ("manageTokenHash" IS NULL OR "manageTokenHash" ~ '^[0-9a-f]{64}$')`);
    expect(code).toContain('FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL');
    expect(code).toContain('FOREIGN KEY ("formatId") REFERENCES "SpeakerCallFormat"("id") ON DELETE NO ACTION');
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["SpeakerCall", "SpeakerProposal", "ProposalReview", "SpeakerProposal_manage_token_hash_shape", "SpeakerProposal_manageTokenHash_key"]) expect(script).toContain(`'${name}'`);
  });
  it("adds proposal decisions as one enum and four nullable SpeakerProposal columns and loosens one index, nothing destructive", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270209060000_proposal_decisions/migration.sql"), "utf8");
    const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    // The only drop loosens a uniqueness rule, after its plain replacement index exists.
    const drops = [...code.matchAll(/^.*\bDROP\b.*$/gim)].map((match) => match[0].trim());
    expect(drops).toEqual([`DROP INDEX "SpeakerProposal_eventSpeakerId_key";`]);
    expect(code.indexOf(`CREATE INDEX "SpeakerProposal_eventSpeakerId_idx" ON "SpeakerProposal"("eventSpeakerId");`)).toBeGreaterThan(-1);
    expect(code.indexOf(`CREATE INDEX "SpeakerProposal_eventSpeakerId_idx"`)).toBeLessThan(code.indexOf(`DROP INDEX "SpeakerProposal_eventSpeakerId_key"`));
    expect(code).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(code).not.toMatch(/NOT NULL/);
    expect(code).not.toMatch(/ALTER TYPE/);
    const altered = [...code.matchAll(/ALTER TABLE "([A-Za-z]+)"/g)].map((match) => match[1]);
    expect(new Set(altered)).toEqual(new Set(["SpeakerProposal"]));
    expect(code).toContain(`CREATE TYPE "ProposalDecision" AS ENUM ('ACCEPTED', 'WAITLISTED', 'REJECTED');`);
    // CHECKs on the existing table are added NOT VALID, then validated (no long ACCESS EXCLUSIVE scan).
    for (const name of ["SpeakerProposal_response_token_hash_shape", "SpeakerProposal_decision_pending_only"]) {
      expect(code).toMatch(new RegExp(`ADD CONSTRAINT "${name}" CHECK \\(.+\\) NOT VALID;`));
      expect(code).toContain(`VALIDATE CONSTRAINT "${name}";`);
    }
    expect(code).toContain(`"responseTokenHash" ~ '^[0-9a-f]{64}$'`);
    const script = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    for (const name of ["SpeakerProposal_response_token_hash_shape", "SpeakerProposal_decision_pending_only", "SpeakerProposal_responseTokenHash_key"]) expect(script).toContain(`'${name}'`);
  });
});
