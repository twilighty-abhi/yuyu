-- Organisation analytics with periods, filters and "activity in"
-- (docs/FEATURES.md, "Organisation analytics"; docs/PERFORMANCE.md).
--
-- Purely additive: CREATE INDEX only. No table, column, constraint, type or
-- row changes, and no index is dropped. Prisma runs a migration inside a
-- transaction, so these cannot be CONCURRENTLY; each takes a SHARE lock on
-- its table (reads continue, writes wait) while it builds. "Event" and
-- "EventFeedbackResponse" are small and build in moments; the "RSVP" index
-- blocks registrations and check-ins until it is built, so run this outside
-- doors-open hours. On a large instance an operator may create the same
-- indexes beforehand with CREATE INDEX CONCURRENTLY and the same names; IF
-- NOT EXISTS then makes this migration a no-op. Rollback: DROP INDEX the
-- three names below (the previous release does not use them).

-- The period scan for every organisation analytics load (events that started in a window).
CREATE INDEX IF NOT EXISTS "Event_organisationId_startDateTime_idx" ON "Event"("organisationId", "startDateTime");

-- "Activity in" and the timing cards for series dates: registrations made in a window.
CREATE INDEX IF NOT EXISTS "RSVP_eventInstanceId_createdAt_idx" ON "RSVP"("eventInstanceId", "createdAt");

-- Feedback counts per form (and responses sent in a window). The table had
-- only its rsvpId index, so these counts read the whole table.
CREATE INDEX IF NOT EXISTS "EventFeedbackResponse_formId_submittedAt_idx" ON "EventFeedbackResponse"("formId", "submittedAt");
