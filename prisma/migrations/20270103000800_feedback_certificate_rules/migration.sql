-- Certificates only for guests who checked in: an organiser switch, off by
-- default, so existing forms keep issuing certificates to confirmed guests.
-- A constant default is stored without rewriting the table; the brief
-- ACCESS EXCLUSIVE lock is on "EventFeedbackForm" only.
ALTER TABLE "EventFeedbackForm" ADD COLUMN "certificateRequiresCheckIn" BOOLEAN NOT NULL DEFAULT false;

-- "EventFeedbackResponse"."certificateToken" loses its Prisma-side default
-- (`@default(cuid(2))`). That default lived only in the Prisma client, never
-- in the database, so no SQL is needed for it: the column was already
-- nullable and without a database default.
