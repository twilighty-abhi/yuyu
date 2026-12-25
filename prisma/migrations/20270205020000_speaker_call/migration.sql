-- Call for speakers, part 1 (docs/SPEAKER_CALL.md, roadmap 4.4). Purely
-- additive: four new enums, one new EventPermission value and seven new
-- tables. No existing table gains a column and no existing row changes.
--
-- The new REVIEW_PROPOSALS value is not used by this migration, so adding it
-- inside the migration transaction is safe on PostgreSQL 12 and later. It is
-- reserved (nothing can assign it yet); see the rollback note in
-- docs/PRODUCTION_RELEASE.md.
--
-- Locks: the new tables are empty, so their indexes and CHECKs cost nothing.
-- Each foreign key to an existing table takes a brief SHARE ROW EXCLUSIVE
-- lock on that table ("Event", "User", "EventSpeaker", "EventSession") for
-- the catalogue change only: reads go on, writes to those tables wait for
-- the moment the statement takes. No registration or check-in table
-- ("RSVP", "CheckInEvent") is touched.

-- CreateEnum
CREATE TYPE "SpeakerCallStatus" AS ENUM ('DRAFT', 'OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "SpeakerProposalStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'WITHDRAWN', 'ACCEPTED', 'WAITLISTED', 'REJECTED', 'CONFIRMED', 'DECLINED');

-- CreateEnum
CREATE TYPE "ProposalLevel" AS ENUM ('BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'ALL_LEVELS');

-- CreateEnum
CREATE TYPE "ProposalRecommendation" AS ENUM ('ACCEPT', 'MAYBE', 'REJECT');

-- AlterEnum
ALTER TYPE "EventPermission" ADD VALUE 'REVIEW_PROPOSALS';

-- CreateTable
CREATE TABLE "SpeakerCall" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "status" "SpeakerCallStatus" NOT NULL DEFAULT 'DRAFT',
    "opensAt" TIMESTAMP(3),
    "closesAt" TIMESTAMP(3),
    "intro" TEXT NOT NULL DEFAULT '',
    "anonymousReview" BOOLEAN NOT NULL DEFAULT false,
    "maxProposalsPerPerson" INTEGER NOT NULL DEFAULT 3,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpeakerCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpeakerCallFormat" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpeakerCallFormat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpeakerCallField" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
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

    CONSTRAINT "SpeakerCallField_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpeakerProposal" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "formatId" TEXT,
    "title" TEXT NOT NULL,
    "abstract" TEXT NOT NULL DEFAULT '',
    "details" TEXT NOT NULL DEFAULT '',
    "level" "ProposalLevel",
    "status" "SpeakerProposalStatus" NOT NULL DEFAULT 'SUBMITTED',
    "submitterName" TEXT NOT NULL,
    "submitterEmail" TEXT NOT NULL,
    "userId" TEXT,
    "manageTokenHash" TEXT,
    "eventSpeakerId" TEXT,
    "eventSessionId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpeakerProposal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProposalSpeaker" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProposalSpeaker_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProposalAnswer" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "valueText" TEXT,
    "valueBool" BOOLEAN,
    "valueNumber" DOUBLE PRECISION,
    "valueDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProposalAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProposalReview" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "reviewerUserId" TEXT NOT NULL,
    "score" INTEGER NOT NULL,
    "comment" TEXT NOT NULL DEFAULT '',
    "recommendation" "ProposalRecommendation",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProposalReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SpeakerCall_eventId_key" ON "SpeakerCall"("eventId");

-- CreateIndex
CREATE INDEX "SpeakerCallFormat_callId_sortOrder_idx" ON "SpeakerCallFormat"("callId", "sortOrder");

-- CreateIndex
CREATE INDEX "SpeakerCallField_callId_sortOrder_idx" ON "SpeakerCallField"("callId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "SpeakerCallField_callId_key_key" ON "SpeakerCallField"("callId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "SpeakerProposal_manageTokenHash_key" ON "SpeakerProposal"("manageTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "SpeakerProposal_eventSpeakerId_key" ON "SpeakerProposal"("eventSpeakerId");

-- CreateIndex
CREATE UNIQUE INDEX "SpeakerProposal_eventSessionId_key" ON "SpeakerProposal"("eventSessionId");

-- CreateIndex
CREATE INDEX "SpeakerProposal_callId_status_createdAt_idx" ON "SpeakerProposal"("callId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "SpeakerProposal_callId_submitterEmail_idx" ON "SpeakerProposal"("callId", "submitterEmail");

-- CreateIndex
CREATE INDEX "SpeakerProposal_submitterEmail_idx" ON "SpeakerProposal"("submitterEmail");

-- CreateIndex
CREATE INDEX "SpeakerProposal_userId_idx" ON "SpeakerProposal"("userId");

-- CreateIndex
CREATE INDEX "SpeakerProposal_formatId_idx" ON "SpeakerProposal"("formatId");

-- CreateIndex
CREATE INDEX "ProposalSpeaker_proposalId_sortOrder_idx" ON "ProposalSpeaker"("proposalId", "sortOrder");

-- CreateIndex
CREATE INDEX "ProposalAnswer_proposalId_idx" ON "ProposalAnswer"("proposalId");

-- CreateIndex
CREATE INDEX "ProposalAnswer_fieldId_idx" ON "ProposalAnswer"("fieldId");

-- CreateIndex
CREATE INDEX "ProposalReview_reviewerUserId_idx" ON "ProposalReview"("reviewerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "ProposalReview_proposalId_reviewerUserId_key" ON "ProposalReview"("proposalId", "reviewerUserId");

-- AddForeignKey
ALTER TABLE "SpeakerCall" ADD CONSTRAINT "SpeakerCall_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerCallFormat" ADD CONSTRAINT "SpeakerCallFormat_callId_fkey" FOREIGN KEY ("callId") REFERENCES "SpeakerCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerCallField" ADD CONSTRAINT "SpeakerCallField_callId_fkey" FOREIGN KEY ("callId") REFERENCES "SpeakerCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_callId_fkey" FOREIGN KEY ("callId") REFERENCES "SpeakerCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_formatId_fkey" FOREIGN KEY ("formatId") REFERENCES "SpeakerCallFormat"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_eventSpeakerId_fkey" FOREIGN KEY ("eventSpeakerId") REFERENCES "EventSpeaker"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_eventSessionId_fkey" FOREIGN KEY ("eventSessionId") REFERENCES "EventSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProposalSpeaker" ADD CONSTRAINT "ProposalSpeaker_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "SpeakerProposal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProposalAnswer" ADD CONSTRAINT "ProposalAnswer_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "SpeakerProposal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProposalAnswer" ADD CONSTRAINT "ProposalAnswer_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "SpeakerCallField"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProposalReview" ADD CONSTRAINT "ProposalReview_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "SpeakerProposal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProposalReview" ADD CONSTRAINT "ProposalReview_reviewerUserId_fkey" FOREIGN KEY ("reviewerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Shape checks, the database's last word on the limits lib/speakerCall.ts
-- enforces first. The tables are empty, so each is validated instantly.
ALTER TABLE "SpeakerCall" ADD CONSTRAINT "SpeakerCall_intro_length" CHECK (char_length("intro") <= 4000);
ALTER TABLE "SpeakerCall" ADD CONSTRAINT "SpeakerCall_max_proposals_range" CHECK ("maxProposalsPerPerson" BETWEEN 1 AND 20);
ALTER TABLE "SpeakerCall" ADD CONSTRAINT "SpeakerCall_window_order" CHECK ("opensAt" IS NULL OR "closesAt" IS NULL OR "closesAt" > "opensAt");
ALTER TABLE "SpeakerCallFormat" ADD CONSTRAINT "SpeakerCallFormat_name_length" CHECK (char_length(btrim("name")) BETWEEN 1 AND 60);
ALTER TABLE "SpeakerCallFormat" ADD CONSTRAINT "SpeakerCallFormat_duration_range" CHECK ("durationMinutes" BETWEEN 1 AND 1440);
ALTER TABLE "SpeakerCallFormat" ADD CONSTRAINT "SpeakerCallFormat_description_length" CHECK (char_length("description") <= 300);
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_title_length" CHECK (char_length(btrim("title")) BETWEEN 1 AND 150);
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_text_length" CHECK (char_length("abstract") <= 1500 AND char_length("details") <= 5000);
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_submitter_shape" CHECK (char_length(btrim("submitterName")) BETWEEN 1 AND 120 AND char_length("submitterEmail") BETWEEN 3 AND 254 AND "submitterEmail" = lower("submitterEmail"));
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_manage_token_hash_shape" CHECK ("manageTokenHash" IS NULL OR "manageTokenHash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "ProposalSpeaker" ADD CONSTRAINT "ProposalSpeaker_shape" CHECK (char_length(btrim("name")) BETWEEN 1 AND 120 AND ("email" IS NULL OR (char_length("email") BETWEEN 3 AND 254 AND "email" = lower("email"))));
ALTER TABLE "ProposalReview" ADD CONSTRAINT "ProposalReview_score_range" CHECK ("score" BETWEEN 1 AND 5);
ALTER TABLE "ProposalReview" ADD CONSTRAINT "ProposalReview_comment_length" CHECK (char_length("comment") <= 2000);
