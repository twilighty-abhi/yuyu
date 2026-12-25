-- Call for speakers, part 3: decisions (docs/SPEAKER_CALL.md, roadmap 4.4).
-- Purely additive: one new enum and four nullable columns on
-- "SpeakerProposal", with one unique index and two CHECKs. No existing row
-- changes and nothing is backfilled.
--
-- Locks: ADD COLUMN without a default is a catalogue change; it takes a
-- brief ACCESS EXCLUSIVE lock on "SpeakerProposal" only. The CHECKs are
-- added NOT VALID (catalogue only) and then validated, which takes SHARE
-- UPDATE EXCLUSIVE (reads and writes go on); every existing row has NULL in
-- the new columns, so validation passes. The unique index is built inside
-- the migration transaction (SHARE lock: proposal writes wait while it
-- builds); a call holds hundreds of proposals, not millions, so this takes
-- milliseconds. No registration, check-in or event table is touched.
--
-- Ordering: named to sort after every migration on the base branch and the
-- open pull requests when it was written (scripts/check-migration-order.mjs).

-- CreateEnum
CREATE TYPE "ProposalDecision" AS ENUM ('ACCEPTED', 'WAITLISTED', 'REJECTED');

-- AlterTable
ALTER TABLE "SpeakerProposal" ADD COLUMN     "decision" "ProposalDecision",
ADD COLUMN     "decisionSentAt" TIMESTAMP(3),
ADD COLUMN     "respondedAt" TIMESTAMP(3),
ADD COLUMN     "responseTokenHash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SpeakerProposal_responseTokenHash_key" ON "SpeakerProposal"("responseTokenHash");

-- The response link is stored only as a hex SHA-256 digest.
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_response_token_hash_shape" CHECK ("responseTokenHash" IS NULL OR "responseTokenHash" ~ '^[0-9a-f]{64}$') NOT VALID;
ALTER TABLE "SpeakerProposal" VALIDATE CONSTRAINT "SpeakerProposal_response_token_hash_shape";

-- An unsent decision only exists on a proposal still waiting for one: sent
-- (SUBMITTED) or waitlisted. Withdrawing clears it in the same update.
ALTER TABLE "SpeakerProposal" ADD CONSTRAINT "SpeakerProposal_decision_pending_only" CHECK ("decision" IS NULL OR "status" IN ('SUBMITTED', 'WAITLISTED')) NOT VALID;
ALTER TABLE "SpeakerProposal" VALIDATE CONSTRAINT "SpeakerProposal_decision_pending_only";
