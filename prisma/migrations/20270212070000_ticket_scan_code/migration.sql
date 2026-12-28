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

-- Wallet passes handed out with live updates on (docs/WALLET_PASSES.md) hold
-- the ticket token in their barcode. Mark the passes of confirmed
-- registrations due, so the update worker of this release rebuilds each one
-- and, because its digest now carries the QR generation marker
-- (lib/wallet/content.ts), delivers it again with the check-in code. The
-- worker paces that work (50 passes a batch, 120 Apple devices a minute).
-- Row locks on "WalletPass" only; it holds one row per pass handed out under
-- live updates and is empty while that setting has never been on. No trigger
-- fires: the only trigger on "WalletPass" watches "rsvpId" and "passId".
-- A worker of the previous release that checks a marked pass first finds
-- nothing changed and clears the mark: see docs/PRODUCTION_RELEASE.md for
-- running this statement again after a rolling upgrade.
UPDATE "WalletPass" w
SET "refreshAt" = (now() AT TIME ZONE 'UTC')::timestamp(3)
FROM "RSVP" r
WHERE w."rsvpId" = r."id"
  AND r."status" = 'CONFIRMED'
  AND (w."refreshAt" IS NULL OR w."refreshAt" > (now() AT TIME ZONE 'UTC')::timestamp(3));
