-- Speaker portal (roadmap 4.5; docs/SPEAKER_PORTAL.md): a private portal link
-- per programme speaker, profile changes that can wait for approval, private
-- speaker questions, slides as session resources, per-session confirmation
-- and speaker tickets outside capacity. Additive only: one new
-- EventPermission value, one new enum type, three new tables and nullable
-- or constant-default columns. Every existing speaker keeps a null email and
-- no link, every registration a null speakerId and every resource a null
-- speakerId, so nothing changes until an organiser invites a speaker.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on
-- "EventPage" (two NOT NULL columns with constant defaults), "EventResource",
-- "EventSessionSpeaker", "EventSpeaker" and "RSVP" (nullable) is stored
-- without a table rewrite but takes ACCESS EXCLUSIVE on each table until
-- commit, so every later step runs while reads and writes of those tables
-- wait: NOT VALID followed by VALIDATE gives no lighter lock inside this
-- transaction. With every new column null, the foreign key validations are
-- quick scans; the CHECK validations scan "EventSpeaker" and "RSVP" once
-- each; the new indexes on "RSVP"(speakerId), "EventSpeaker"(email,
-- portalTokenHash) and "EventResource"(speakerId; eventSessionId, speakerId)
-- are built with one scan each ("RSVP_speakerId_idx" also serves the foreign
-- key's ON DELETE CASCADE, so deleting a speaker never scans "RSVP").
-- Registration and check-in wait for the migration: run it in a quiet window
-- on large instances. The new tables are empty; their foreign keys take a
-- brief SHARE ROW EXCLUSIVE lock on "EventSpeaker", "Event" and "User".
--
-- ALTER TYPE ... ADD VALUE takes a brief lock on the enum type only; the new
-- MANAGE_SPEAKERS value is not used by this migration, so adding it inside
-- the transaction is safe on PostgreSQL 12 and later (as for MANAGE_SPONSORS).
--
-- Rollback: the previous release's Prisma client cannot read MANAGE_SPEAKERS,
-- so remove the grant before an image-only rollback once one has been saved
-- (docs/PRODUCTION_RELEASE.md, "20270209110000_speaker_portal"). The previous
-- release ignores the new tables and columns; a speaker ticket stays a
-- confirmed registration it counts against capacity until removed.

-- CreateEnum
CREATE TYPE "SpeakerRevisionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterEnum
ALTER TYPE "EventPermission" ADD VALUE 'MANAGE_SPEAKERS';

-- AlterTable
ALTER TABLE "EventPage" ADD COLUMN     "speakerEditsLive" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "speakerTickets" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "EventResource" ADD COLUMN     "fileName" TEXT,
ADD COLUMN     "fileSize" INTEGER,
ADD COLUMN     "speakerId" TEXT;

-- AlterTable
ALTER TABLE "EventSessionSpeaker" ADD COLUMN     "confirmedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "EventSpeaker" ADD COLUMN     "email" TEXT,
ADD COLUMN     "invitedAt" TIMESTAMP(3),
ADD COLUMN     "lastOpenedAt" TIMESTAMP(3),
ADD COLUMN     "portalTokenHash" TEXT;

-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN     "speakerId" TEXT;

-- CreateTable
CREATE TABLE "EventSpeakerRevision" (
    "id" TEXT NOT NULL,
    "speakerId" TEXT NOT NULL,
    "status" "SpeakerRevisionStatus" NOT NULL DEFAULT 'PENDING',
    "name" TEXT NOT NULL,
    "headline" TEXT NOT NULL DEFAULT '',
    "organisation" TEXT NOT NULL DEFAULT '',
    "bioHtml" TEXT NOT NULL DEFAULT '',
    "photoUrl" TEXT,
    "websiteUrl" TEXT,
    "linkedinUrl" TEXT,
    "xUrl" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "EventSpeakerRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSpeakerQuestion" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "type" "RegistrationFieldType" NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "options" JSONB,
    "helpText" TEXT NOT NULL DEFAULT '',
    "placeholder" TEXT NOT NULL DEFAULT '',
    "settings" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventSpeakerQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSpeakerAnswer" (
    "id" TEXT NOT NULL,
    "speakerId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "valueText" TEXT,
    "valueBool" BOOLEAN,
    "valueNumber" DOUBLE PRECISION,
    "valueDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventSpeakerAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EventSpeakerRevision_speakerId_submittedAt_idx" ON "EventSpeakerRevision"("speakerId", "submittedAt");

-- CreateIndex
CREATE INDEX "EventSpeakerRevision_reviewedByUserId_idx" ON "EventSpeakerRevision"("reviewedByUserId");

-- CreateIndex
CREATE INDEX "EventSpeakerQuestion_eventId_sortOrder_idx" ON "EventSpeakerQuestion"("eventId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "EventSpeakerQuestion_eventId_key_key" ON "EventSpeakerQuestion"("eventId", "key");

-- CreateIndex
CREATE INDEX "EventSpeakerAnswer_questionId_idx" ON "EventSpeakerAnswer"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "EventSpeakerAnswer_speakerId_questionId_key" ON "EventSpeakerAnswer"("speakerId", "questionId");

-- CreateIndex
CREATE INDEX "EventResource_speakerId_idx" ON "EventResource"("speakerId");

-- CreateIndex
CREATE UNIQUE INDEX "EventResource_eventSessionId_speakerId_key" ON "EventResource"("eventSessionId", "speakerId");

-- CreateIndex
CREATE UNIQUE INDEX "EventSpeaker_portalTokenHash_key" ON "EventSpeaker"("portalTokenHash");

-- CreateIndex
CREATE INDEX "EventSpeaker_email_idx" ON "EventSpeaker"("email");

-- CreateIndex
CREATE INDEX "RSVP_speakerId_idx" ON "RSVP"("speakerId");

-- AddForeignKey
ALTER TABLE "EventSpeakerRevision" ADD CONSTRAINT "EventSpeakerRevision_speakerId_fkey" FOREIGN KEY ("speakerId") REFERENCES "EventSpeaker"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSpeakerRevision" ADD CONSTRAINT "EventSpeakerRevision_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSpeakerQuestion" ADD CONSTRAINT "EventSpeakerQuestion_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSpeakerAnswer" ADD CONSTRAINT "EventSpeakerAnswer_speakerId_fkey" FOREIGN KEY ("speakerId") REFERENCES "EventSpeaker"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSpeakerAnswer" ADD CONSTRAINT "EventSpeakerAnswer_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "EventSpeakerQuestion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventResource" ADD CONSTRAINT "EventResource_speakerId_fkey" FOREIGN KEY ("speakerId") REFERENCES "EventSpeaker"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_speakerId_fkey" FOREIGN KEY ("speakerId") REFERENCES "EventSpeaker"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- At most one profile change waits for approval per speaker; a newer
-- submission replaces it (lib/core/speakerPortalPublic.ts).
CREATE UNIQUE INDEX "EventSpeakerRevision_one_pending" ON "EventSpeakerRevision"("speakerId") WHERE "status" = 'PENDING';

-- A reviewed revision records when.
ALTER TABLE "EventSpeakerRevision" ADD CONSTRAINT "EventSpeakerRevision_review_shape"
  CHECK (("status" = 'PENDING') = ("reviewedAt" IS NULL));

-- The private address is stored lower case; the link digest is hex SHA-256.
ALTER TABLE "EventSpeaker" ADD CONSTRAINT "EventSpeaker_email_lower"
  CHECK ("email" IS NULL OR ("email" = lower("email") AND length("email") BETWEEN 3 AND 254)) NOT VALID;
ALTER TABLE "EventSpeaker" VALIDATE CONSTRAINT "EventSpeaker_email_lower";
ALTER TABLE "EventSpeaker" ADD CONSTRAINT "EventSpeaker_portal_token_hash_shape"
  CHECK ("portalTokenHash" IS NULL OR "portalTokenHash" ~ '^[0-9a-f]{64}$') NOT VALID;
ALTER TABLE "EventSpeaker" VALIDATE CONSTRAINT "EventSpeaker_portal_token_hash_shape";

-- Slides: a session resource of one speaker always has its private key,
-- name and a size of at most 25 MB; other resources carry none of these.
ALTER TABLE "EventResource" ADD CONSTRAINT "EventResource_speaker_slides_shape"
  CHECK (
    ("speakerId" IS NULL AND "fileName" IS NULL AND "fileSize" IS NULL)
    OR ("speakerId" IS NOT NULL AND "eventSessionId" IS NOT NULL AND "assetKey" IS NOT NULL
        AND "fileName" IS NOT NULL AND "fileSize" BETWEEN 1 AND 26214400)
  ) NOT VALID;
ALTER TABLE "EventResource" VALIDATE CONSTRAINT "EventResource_speaker_slides_shape";

-- A speaker ticket is a confirmed one-off event registration of its own:
-- never crew, a staff pass, in a team, a pass, a walk-in or a child. Its key
-- is speaker:<speakerId>, or removed:<id> once anonymised
-- (lib/personalData/anonymise.ts).
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_speaker_ticket_shape"
  CHECK (
    "speakerId" IS NULL OR (
      "eventId" IS NOT NULL
      AND "eventInstanceId" IS NULL
      AND "status" = 'CONFIRMED'
      AND "teamId" IS NULL
      AND NOT "isCrew"
      AND "sponsorId" IS NULL
      AND "passId" IS NULL
      AND NOT "isWalkIn"
      AND "guardianRsvpId" IS NULL
      AND ("attendeeKey" = 'speaker:' || "speakerId" OR "attendeeKey" LIKE 'removed:%')
    )
  ) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_speaker_ticket_shape";

-- Only a speaker ticket uses a speaker: key.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_speaker_key"
  CHECK ("attendeeKey" NOT LIKE 'speaker:%' OR "speakerId" IS NOT NULL) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_speaker_key";
