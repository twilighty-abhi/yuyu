-- Bounce and complaint handling, part 2 (docs/EMAIL_BOUNCES.md, roadmap 1.3,
-- source 2): the bounce mailbox. Write-only IMAP settings on
-- "InstanceSetting", a 30-day record of each message sent with a VERP
-- envelope sender, and the poll's position.
--
-- Locks: "InstanceSetting" gets nullable columns and booleans with constant
-- defaults: catalogue-only changes in PostgreSQL 11+ under a brief ACCESS
-- EXCLUSIVE lock on a one-row table, no row is rewritten. Its CHECKs are added
-- NOT VALID and validated separately under SHARE UPDATE EXCLUSIVE, which
-- blocks no reads or writes. Two new, empty tables with no foreign keys, so no
-- existing table is locked for them.
--
-- No enum value is added: the source "BOUNCE_MAILBOX" already exists
-- (20270204150100_email_bounces). The previous release ignores every new
-- column and table, so an image-only rollback stays possible; while it runs
-- its worker sends with the plain envelope sender and does not poll.
--
-- "emailKey" is an HMAC of the normalised address (lib/email/emailKey.ts),
-- never the address.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN "bounceMailboxEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "bounceMailboxAddress" TEXT,
ADD COLUMN "bounceImapHost" TEXT,
ADD COLUMN "bounceImapPort" INTEGER,
ADD COLUMN "bounceImapSecure" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "bounceImapUser" TEXT,
ADD COLUMN "bounceImapPasswordEncrypted" TEXT,
ADD COLUMN "bounceImapFolder" TEXT,
ADD COLUMN "bounceMailboxDeleteReports" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "InstanceSetting" ADD CONSTRAINT "InstanceSetting_bounce_imap_port" CHECK (
  "bounceImapPort" IS NULL OR "bounceImapPort" BETWEEN 1 AND 65535
) NOT VALID;
ALTER TABLE "InstanceSetting" VALIDATE CONSTRAINT "InstanceSetting_bounce_imap_port";

-- The mailbox can only be on with an address, a host, a user and a password.
ALTER TABLE "InstanceSetting" ADD CONSTRAINT "InstanceSetting_bounce_mailbox_complete" CHECK (
  NOT "bounceMailboxEnabled" OR (
    "bounceMailboxAddress" IS NOT NULL AND "bounceImapHost" IS NOT NULL
    AND "bounceImapUser" IS NOT NULL AND "bounceImapPasswordEncrypted" IS NOT NULL
  )
) NOT VALID;
ALTER TABLE "InstanceSetting" VALIDATE CONSTRAINT "InstanceSetting_bounce_mailbox_complete";

-- CreateTable
CREATE TABLE "EmailSendRecord" (
    "outboxMessageId" TEXT NOT NULL,
    "emailKey" TEXT NOT NULL,
    "organisationId" TEXT,
    "broadcastId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "hardBouncedAt" TIMESTAMP(3),
    "complainedAt" TIMESTAMP(3),

    CONSTRAINT "EmailSendRecord_pkey" PRIMARY KEY ("outboxMessageId"),
    CONSTRAINT "EmailSendRecord_email_key_shape" CHECK ("emailKey" ~ '^[A-Za-z0-9_-]{43}$')
);

-- CreateTable
CREATE TABLE "EmailBounceMailboxState" (
    "id" TEXT NOT NULL,
    "mailboxKey" TEXT,
    "uidValidity" BIGINT,
    "lastUid" BIGINT,
    "leaseUntil" TIMESTAMP(3),
    "lastPolledAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastErrorAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastRead" INTEGER NOT NULL DEFAULT 0,
    "lastRecorded" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmailBounceMailboxState_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailBounceMailboxState_single_row" CHECK ("id" = 'global'),
    CONSTRAINT "EmailBounceMailboxState_last_error_shape" CHECK ("lastError" IS NULL OR "lastError" ~ '^[a-z_]{1,40}$')
);

-- CreateIndex
CREATE INDEX "EmailSendRecord_createdAt_idx" ON "EmailSendRecord"("createdAt");
