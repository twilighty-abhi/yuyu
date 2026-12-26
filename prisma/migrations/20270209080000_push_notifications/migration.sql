-- Push notifications, part 1: web push and the queue (roadmap 5.4,
-- docs/PUSH_NOTIFICATIONS.md).
-- Two new tables and four columns on the one-row "InstanceSetting" table.
-- No enum values: the platform, categories and kinds are text kept to known
-- values by CHECKs, and the queue reuses "OutboxStatus", so the previous
-- release ignores everything here and an image-only rollback stays possible.
-- Locks: the ALTER TABLE on "InstanceSetting" (one row) adds columns with
-- constant defaults, a catalogue-only change under a brief ACCESS EXCLUSIVE
-- lock. The four foreign keys take a brief SHARE ROW EXCLUSIVE lock on
-- "User", "RSVP", "MobileSession" and the new "PushSubscription" while the
-- catalogue changes; the new tables are empty, so there is nothing to
-- validate. Reads go on, and writes to those tables wait only for that moment.

-- The VAPID key pair and the switch. The private key is AES-GCM ciphertext
-- under the domain-separated instance key; off until a super admin turns it on.
-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "webPushEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "webPushPrivateKeyEncrypted" TEXT,
ADD COLUMN     "webPushPublicKey" TEXT,
ADD COLUMN     "webPushSubject" TEXT;

-- One browser or app per owner: an account, or one registration of a guest
-- without an account (exactly one of the two). The endpoint is a bearer
-- value: ciphertext only, found again by its SHA-256 digest.
-- CreateTable
CREATE TABLE "PushSubscription" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "rsvpId" TEXT,
    "mobileSessionId" TEXT,
    "platform" TEXT NOT NULL,
    "endpointEncrypted" TEXT NOT NULL,
    "endpointHash" TEXT NOT NULL,
    "sessionVersion" INTEGER,
    "mutedCategories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastSuccessAt" TIMESTAMP(3),
    "failureCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PushSubscription_one_owner" CHECK (("userId" IS NULL) <> ("rsvpId" IS NULL)),
    CONSTRAINT "PushSubscription_known_platform" CHECK ("platform" IN ('web', 'android', 'ios')),
    CONSTRAINT "PushSubscription_app_session" CHECK ("mobileSessionId" IS NULL OR ("userId" IS NOT NULL AND "platform" <> 'web')),
    CONSTRAINT "PushSubscription_endpoint_hash_shape" CHECK ("endpointHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "PushSubscription_known_categories" CHECK ("mutedCategories" <@ ARRAY['essential', 'event_messages', 'org_announcements', 'organiser']::TEXT[]),
    CONSTRAINT "PushSubscription_label_length" CHECK ("label" IS NULL OR length("label") <= 80),
    CONSTRAINT "PushSubscription_failure_count" CHECK ("failureCount" >= 0)
);

-- One notification for one device. The link is a path on this site, never
-- an absolute or protocol-relative URL; the text is short.
-- CreateTable
CREATE TABLE "PushMessage" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "organisationId" TEXT,
    "kind" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "dedupeKey" TEXT,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lockedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PushMessage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PushMessage_known_category" CHECK ("category" IN ('essential', 'event_messages', 'org_announcements', 'organiser')),
    CONSTRAINT "PushMessage_site_path" CHECK ("url" ~ '^/([^/\\]|$)' AND length("url") <= 500),
    CONSTRAINT "PushMessage_text_length" CHECK (length("title") BETWEEN 1 AND 120 AND length("body") BETWEEN 1 AND 300),
    CONSTRAINT "PushMessage_kind_shape" CHECK ("kind" ~ '^[a-z][a-z-]{1,40}$')
);

-- An account's and a ticket's devices.
-- CreateIndex
CREATE INDEX "PushSubscription_userId_idx" ON "PushSubscription"("userId");

-- CreateIndex
CREATE INDEX "PushSubscription_rsvpId_idx" ON "PushSubscription"("rsvpId");

-- CreateIndex
CREATE INDEX "PushSubscription_mobileSessionId_idx" ON "PushSubscription"("mobileSessionId");

-- Subscribing again from the same browser updates its row. NULLs never
-- conflict, so each index applies only to its own kind of owner.
-- CreateIndex
CREATE UNIQUE INDEX "PushSubscription_endpointHash_userId_key" ON "PushSubscription"("endpointHash", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "PushSubscription_endpointHash_rsvpId_key" ON "PushSubscription"("endpointHash", "rsvpId");

-- The worker claims due rows; the clean-up purges old ones.
-- CreateIndex
CREATE INDEX "PushMessage_status_availableAt_idx" ON "PushMessage"("status", "availableAt");

-- CreateIndex
CREATE INDEX "PushMessage_createdAt_idx" ON "PushMessage"("createdAt");

-- A repeat (a second edit of an event's time in the same few minutes, a
-- retried organiser send) is not queued twice for one device.
-- CreateIndex
CREATE UNIQUE INDEX "PushMessage_subscriptionId_dedupeKey_key" ON "PushMessage"("subscriptionId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "PushSubscription" ADD CONSTRAINT "PushSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushSubscription" ADD CONSTRAINT "PushSubscription_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushSubscription" ADD CONSTRAINT "PushSubscription_mobileSessionId_fkey" FOREIGN KEY ("mobileSessionId") REFERENCES "MobileSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushMessage" ADD CONSTRAINT "PushMessage_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "PushSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;
