-- Push notifications, part 2: the Android (FCM HTTP v1) and iOS (APNs token
-- auth) channels (roadmap 5.4, docs/PUSH_NOTIFICATIONS.md).
-- Nine columns on the one-row "InstanceSetting" table, nothing else. App
-- devices use the "PushSubscription" table part 1 created (platform
-- 'android' or 'ios', with the app session that registered them).
-- No enum values and no new constraints: the previous release ignores these
-- columns and an image-only rollback stays possible.
-- Locks: one ALTER TABLE on "InstanceSetting" (one row) adding nullable
-- columns and two with constant defaults, a catalogue-only change under a
-- brief ACCESS EXCLUSIVE lock on that table alone.

-- The switches are off until a super admin saves credentials and turns them
-- on. The FCM service account and the APNs signing key are AES-GCM
-- ciphertext under the domain-separated instance key; the project, team,
-- key and bundle ids are identifiers, not secrets.
-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "fcmEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "fcmProjectId" TEXT,
ADD COLUMN     "fcmServiceAccountEncrypted" TEXT,
ADD COLUMN     "apnsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "apnsTeamId" TEXT,
ADD COLUMN     "apnsKeyId" TEXT,
ADD COLUMN     "apnsBundleId" TEXT,
ADD COLUMN     "apnsPrivateKeyEncrypted" TEXT,
ADD COLUMN     "apnsSandbox" BOOLEAN NOT NULL DEFAULT false;
