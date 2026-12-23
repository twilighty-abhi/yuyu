-- Optional share code for an event group's short link (/{shortCode}), like
-- "Event"."shortCode". Nullable, so existing groups are unaffected; the unique
-- index is the final guard against collisions within groups, and the server
-- actions never give a group a code an event already uses (or the reverse).
ALTER TABLE "EventGroup" ADD COLUMN "shortCode" TEXT;

CREATE UNIQUE INDEX "EventGroup_shortCode_key" ON "EventGroup"("shortCode");
