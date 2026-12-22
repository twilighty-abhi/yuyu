-- Configurable outbox send rate (docs/DECISIONS.md, 2026-12-22). Additive:
-- NULL keeps the environment fallback and then the historical 20 a minute.
-- Locks: ADD COLUMN (nullable, no default) and the CHECK validation take
-- ACCESS EXCLUSIVE on the one-row "InstanceSetting" table only, briefly.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "emailSendRatePerMinute" INTEGER;

ALTER TABLE "InstanceSetting" ADD CONSTRAINT "InstanceSetting_email_send_rate_range" CHECK ("emailSendRatePerMinute" IS NULL OR "emailSendRatePerMinute" BETWEEN 1 AND 600);
