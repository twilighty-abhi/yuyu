-- Organisation analytics → "New and returning people" and the "New or
-- returning" filter: for each person in the period, one probe for an earlier
-- confirmed place in the organisation by registration key. Without this the
-- probe reads every registration of the organisation's events.
--
-- Kept in its own migration so it can ship, or be held back, on its own: it
-- is the largest new index (one entry per registration) and adds a little
-- write cost to every registration. Purely additive (CREATE INDEX only);
-- takes a SHARE lock on "RSVP" while it builds, which blocks registrations
-- and check-ins: run it outside doors-open hours, or create it first with
-- CREATE INDEX CONCURRENTLY under the same name, which makes this a no-op.
-- Rollback: DROP INDEX "RSVP_attendeeKey_eventId_idx" (the previous release
-- does not use it).

CREATE INDEX IF NOT EXISTS "RSVP_attendeeKey_eventId_idx" ON "RSVP"("attendeeKey", "eventId");
