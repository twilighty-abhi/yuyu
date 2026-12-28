-- Ticket check-in codes (docs/SECURITY.md, "Ticket check-in codes").
--
-- Every registration gets "scanCode": the only value its QR holds from now
-- on. It is separate from "checkInToken" (the guest's own ticket link), so a
-- photographed badge or screenshot no longer carries the link that opens the
-- ticket page. Check-in keeps accepting "checkInToken" too, because tickets
-- issued, printed or saved to a wallet before this migration carry it.
--
-- Shape: 'yyp_t_' followed by 27 base64url characters (162 bits taken from
-- 244 random bits). It matches the event-group pass code shape
-- (^yyp_[A-Za-z0-9_-]{26,40}$) on purpose, so check-in apps released before
-- this change can match its hash offline; it is told apart from a pass code
-- (27 characters after 'yyp_') by the 'yyp_t_' prefix and its length. It can
-- never equal a ticket token: those contain no underscore.
--
-- The value comes from a database function used as the column default, so
-- every insert path gets one: the application, raw SQL, and the previous
-- release while both run. gen_random_uuid() draws from the server's
-- cryptographic random source; sha256 removes the fixed UUID version bits.
--
-- Locks (docs/production-operations.md, lock checklist): ALTER TABLE "RSVP"
-- takes ACCESS EXCLUSIVE until the migration commits. The default is
-- volatile, so PostgreSQL rewrites the table and its indexes to give each
-- existing row its own code, and checks the new CHECK in the same pass;
-- registration, check-in and every read of "RSVP" wait for it. A rewrite was
-- chosen over ADD COLUMN + UPDATE because an UPDATE would fire the row
-- triggers on "RSVP" (one audit row per registration) and leave the table
-- twice its size. Run it outside doors-open hours.
--
-- Additive: the previous release ignores the column, and its inserts get the
-- default.
CREATE FUNCTION ticket_scan_code() RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT 'yyp_t_' || substr(translate(encode(sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())), 'base64'), '+/', '-_'), 1, 27)
$$;

ALTER TABLE "RSVP"
  ADD COLUMN "scanCode" TEXT NOT NULL DEFAULT ticket_scan_code(),
  ADD CONSTRAINT "RSVP_scan_code_shape" CHECK ("scanCode" ~ '^yyp_t_[A-Za-z0-9_-]{27}$');

CREATE UNIQUE INDEX "RSVP_scanCode_key" ON "RSVP"("scanCode");
