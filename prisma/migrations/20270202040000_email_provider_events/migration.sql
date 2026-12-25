-- Bounce and complaint handling, part 3 (docs/EMAIL_BOUNCES.md, roadmap 1.3):
-- signed email-provider event webhooks (POST /api/email-events/:provider)
-- and the receipts that count one bounce or complaint once per message.
--
-- Locks: two new, empty tables and one new enum type used only by one of
-- them. No existing table is altered and there is no foreign key, so no lock
-- is taken on any existing table.
--
-- Ordering: this migration depends on nothing from 20270204150100_email_bounces
-- ("reason" is plain text with a CHECK, not the suppression enum), so it
-- applies cleanly before or after it.
--
-- Rollback: the previous release never reads either table or the
-- "EmailEventProvider" type, so an image-only rollback stays possible
-- (docs/PRODUCTION_RELEASE.md, rollback notes). It does not add the reference
-- header to outgoing mail, so provider reports of mail it sent are recorded
-- without an organisation or broadcast.
--
-- No address or email key is stored here, and secrets are AES-GCM
-- ciphertext (lib/instanceConfigSecrets.ts).

-- CreateEnum
CREATE TYPE "EmailEventProvider" AS ENUM ('SES', 'POSTMARK', 'SENDGRID', 'MAILGUN', 'BREVO');

-- CreateTable
CREATE TABLE "EmailFeedbackReceipt" (
    "outboxMessageId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailFeedbackReceipt_pkey" PRIMARY KEY ("outboxMessageId","reason"),
    CONSTRAINT "EmailFeedbackReceipt_reason_shape" CHECK ("reason" IN ('HARD_BOUNCE', 'COMPLAINT')),
    CONSTRAINT "EmailFeedbackReceipt_outbox_id_shape" CHECK ("outboxMessageId" ~ '^[A-Za-z0-9_-]{1,64}$')
);

-- CreateTable
CREATE TABLE "EmailProviderWebhook" (
    "provider" "EmailEventProvider" NOT NULL,
    "secretEncrypted" TEXT,
    "publicValue" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailProviderWebhook_pkey" PRIMARY KEY ("provider"),
    -- SES (topic ARN) and SendGrid (public key) are checked with a public
    -- value; Postmark, Mailgun and Brevo with an encrypted secret.
    CONSTRAINT "EmailProviderWebhook_value_shape" CHECK (
      CASE WHEN "provider" IN ('SES', 'SENDGRID')
        THEN "publicValue" IS NOT NULL AND "secretEncrypted" IS NULL AND length("publicValue") BETWEEN 1 AND 2048
        ELSE "secretEncrypted" IS NOT NULL AND "publicValue" IS NULL AND length("secretEncrypted") BETWEEN 1 AND 2048
      END
    )
);

-- CreateIndex
CREATE INDEX "EmailFeedbackReceipt_receivedAt_idx" ON "EmailFeedbackReceipt"("receivedAt");
