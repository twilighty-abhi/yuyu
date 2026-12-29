# Account deletion and email change

[Documentation index](README.md) · [Personal data registry](PERSONAL_DATA.md) · [Security](SECURITY.md) · [Roadmap 2027](ROADMAP_2027.md)

Design contract for self-service account deletion, changing the account
email, and guests' data requests for people who registered without an
account (`/my-data`; roadmap item 2.2).

Code: `lib/core/accountDeletion.ts`, `lib/core/accountEmail.ts`,
`lib/core/guestData.ts` and `lib/guestData/rules.ts`,
`lib/accountLifecycleMail.ts` (outbox kinds), `lib/email/accountLifecycle.ts`
(wording), `app/actions/account-deletion.ts`, `app/actions/account-email.ts`,
`app/actions/guest-data.ts`.

## Asking for deletion

**Account → Security → Delete account** (`/account/security/delete`).

1. **Sign in again.** The action needs a sign-in within the last 10 minutes
   (`hasRecentAuthentication`, password or Google); otherwise it answers
   `reauthRequired` and the page links to `/login?callbackUrl=…`. With
   two-step verification on, an authenticator or recovery code is also
   required, counted with the account's other second-factor attempts
   (`lib/mfaLockout.ts`, surface `delete_account`). A used recovery code is
   removed and audited as `MFA_RECOVERY_CODE_USED`. Without two-step
   verification, a password account gives its current password
   (`lib/accountProof.ts`); an account that signs in with Google only needs
   nothing beyond the recent sign-in.
2. **Blockers** (`checkAccountDeletion`), listed with links:
   - **Sole owner of an organisation with other members.** Owners whose own
     deletion is pending do not count. Yuyu has no ownership hand-over screen
     yet, so the way out is removing the other members or deleting the
     organisation from its settings. See [Decisions](DECISIONS.md).
   - **Sole member of an organisation.** Not a blocker: the page lists the
     organisation, and the person types its exact name to delete it with the
     account. It is deleted **straight away**, audited as
     `ORGANISATION_DELETED` (`context: account_deletion`), and is not restored
     by Keep my account.
   - **An open judging review**: a review the person started and has not
     submitted, on an event whose judging is open, while they can still judge
     there (a member of the organisation or a co-organiser of the event).
     Submitting it, or an organiser removing them as a judge, clears it.
3. **Confirmation.** One transaction locks the `User` row, then every
   organisation the person owns (id order), re-checks the blockers under those
   locks, deletes confirmed organisations, sets `deleteRequestedAt` and
   `deleteScheduledAt` (now + 7 days), increments `sessionVersion`, deletes web
   sessions, revokes app sessions, ends the personal calendar feed link
   (`revokeUserBoundCredentials`, shared with Sign out everywhere and email
   change), clears a pending email change, stores the
   Keep my account link digest, queues the `account-deletion-scheduled` email
   and audits `ACCOUNT_DELETION_REQUESTED` (source, organisations deleted,
   deletion time). Two co-owners asking at once serialise on the organisation
   lock, so the second sees the first as leaving and is refused.

Sign-in stops at once and stays stopped while a deletion is pending:
password sign-in answers `account_deletion_pending` only after a correct
password and second factor (the mobile app gets `INVALID_REQUEST` with the
same explanation); Google sign-in redirects to
`/login?error=account_deletion_pending`; the JWT callback and
`issueMobileSession` refuse a pending account whatever the path. Push devices,
followers and agenda items do not exist yet; when they ship they register in
the personal data registry and go with the account.

While pending, nothing else changes: registrations, tickets, memberships and
organisations stay as they are. That includes what the person set up for
their organisations: integration accounts they connected keep syncing and
webhook endpoints they answer for keep delivering through the grace period,
because the person can still keep the account and the membership still
exists. They stop only when the account is actually deleted (step 4 below),
as when the person leaves ([Permissions](PERMISSIONS.md#when-a-member-loses-access)).
An owner or admin who wants them stopped sooner removes the member, or
disconnects and switches them off by hand. Leaving an organisation does not count a
pending co-owner as an owner either.

## Keep my account

The email links to `/keep-account?token=…`. The token is 32 random bytes as
hex, stored only as its SHA-256 digest in `VerificationToken`
(`keep-account:<userId>`) with `expires` equal to the deletion time; it is
never logged, audited or put in an error. Opening the page changes nothing (a
mail scanner following the link cannot cancel anything); the **Keep my
account** button runs `keepAccount`, which consumes the link once, clears the
deletion fields under the `User` row lock and audits `ACCOUNT_DELETION_CANCELLED`
(`source: link`). The person then signs in as usual. The page is `no-store`,
`noindex` and `no-referrer`, and the action is rate limited per client address
and per link.

The queued email is re-checked at delivery: it goes only while that same
deletion is still pending, to the account's own address.

## Deletion (scheduler)

Each outbox scheduler pass (`runOutboxScheduler`, every minute) calls
`processDueAccountDeletions`, which takes up to 5 accounts whose
`deleteScheduledAt` has passed (indexed) and runs `deleteAccountNow` for each.
Before each attempt it records `deleteAttemptedAt` (which also stops two
replicas working on one account in the same pass). An account that fails, or
has to wait because an organisation would be left without an owner, is tried
again only 30 minutes later (`ACCOUNT_DELETION_RETRY_MS`), after accounts not
yet tried, so a few stuck accounts never hold up the others or re-run their
long transaction every minute. It never throws; a failure is reported as an
operational alert. Keep my account stops working at the deletion time, so it never
races a running deletion; super-admin cancellation is refused from then on too.

`deleteAccountNow`:

1. **Owner check.** If the person is now the sole owner of an organisation
   with other members (it cannot happen through the app), the deletion waits,
   an alert is raised and Super admin → Deletions shows it as waiting.
2. **Upcoming registrations** (event or series date not ended, not checked
   in, not declined) are cancelled one by one through
   `cancelRsvpForUser` (`lib/core/rsvpCancel.ts`), so the waitlist, team
   handover, family and event-group rules apply; children registered with a
   parent go with the parent; an event-group main entry is retried after its
   activities. This covers the account's own registrations, the registrations
   of event-group bookings it made, and (when the account email is verified)
   registrations made with the same address while signed out. A pass
   registration carries its booking's contact address, so it is matched by
   address only when its booking was made signed out: another account's
   booking that names the address is left alone, places and all.
3. **Crew places** on upcoming events are removed through `removeCrewMember`,
   audited `CREW_MEMBER_REMOVED` (`reason: account_deleted`), and each owner
   and admin of the organisation gets a `crew-removed-notice` email naming the
   event and the crew role, never the person.
4. **One transaction**, under the `User` row lock (re-checked: still pending
   and due), then the event groups, events and series dates involved, in that
   order and id order: everything left (past registrations, ones that could
   not be cancelled) is anonymised with `anonymiseRegistrations`, the
   account's bookings with `anonymiseBookings` (those it made, and when its
   email is verified those made signed out with that address as contact;
   never another account's booking that names the address), the rows no foreign key
   reaches are deleted with `deleteForUser`, what the person set up in each
   organisation they still belong to stops as when they leave it
   (`endMembershipAccess`, [Permissions](PERMISSIONS.md#when-a-member-loses-access):
   integrations they connected are disconnected, webhooks they created are
   paused, their unused invites are deleted, audited `MEMBER_ACCESS_ENDED`
   with counts and no actor, and the other owners get a
   `member-access-notice` email), `ACCOUNT_DELETED` is audited
   (counts only, no actor), and the `User` row is deleted. Its cascades and
   set-nulls remove memberships, sessions, accounts, MFA, saved views,
   drafts, co-organiser grants, judge assignments, scores and reviews, and
   clear the person from audit and check-in records ("Removed account").
5. The profile photo is released at once (otherwise the hourly sweep does it).

Email preferences (opt-outs keyed by an HMAC of the address) stay, so the
person does not start getting those emails again. Event counts, analytics and
status history stay correct because anonymised registrations keep their rows.

Judge scores and reviews are still deleted with the account, as before this
change: results count only reviews by someone who can still judge the event,
so a deleted judge's scores stop counting once the account is deleted. The
roadmap plans to keep them as "Removed account"; that is an open follow-up
needing the owner's sign-off ([Roadmap 2027](ROADMAP_2027.md#open-questions-for-the-owner),
question 11; [Decisions](DECISIONS.md)).

## Super admin

- **Super admin → Deletions** (`/super-admin/deletions`) lists pending
  deletions soonest first (name, email, asked, deletion time, state) with
  **Cancel deletion** while the grace period runs.
- **Super admin → Users → a person → Account deletion → Start deletion**
  starts one on a support request: the same blockers apply, an organisation
  the person is the only member of is never deleted by support (refused), the
  person is signed out and gets the same email with a Keep my account link
  (worded as started by support), and it is audited with the super admin as
  actor (`source: support`). A super admin cannot start one for their own
  account here.

Both need the fresh super-admin step-up and are rate limited per admin.

## Changing your email

**Account → Profile → Email → Change email address.**

1. Needs a sign-in within the last 10 minutes and proof of the account
   (`lib/accountProof.ts`): the current password, or with two-step
   verification on a current authenticator code (not a recovery code;
   counted by `lib/mfaLockout.ts`, surface `change_email`); a Google-only
   account needs only the recent sign-in. The new address (trimmed,
   lower case) becomes `User.pendingEmail`; a one-hour link
   (`email-change:<userId>`, 256-bit, SHA-256 digest only) goes to it as
   `email-change-verification`, audited `ACCOUNT_EMAIL_CHANGE_REQUESTED`
   (no addresses). If another account already uses the address, the answer is
   the same and nothing is sent, so the form never reveals who has an account.
   The configured `SUPER_ADMIN_EMAIL` address is treated the same way: an
   existing account can never change to it (and a link issued before the
   setting named the address is refused at confirmation). The current address
   stays the sign-in address until the link is used.
2. `/confirm-email?token=…` needs both the link and a session of the account
   that asked. The link proves the new mailbox; the session proves the
   account. `confirmEmailChange` takes the caller's user id and refuses unless
   it is the user the link was issued for, so the server action is not the
   only gate.
   - Signed out, the page shows no confirm button, only **Sign in to
     continue**, which returns to the page after sign-in
     (`safeAuthRedirect`). The action and the core answer a signed-out caller
     the same for any link, real or not.
   - Signed in to another account, the answer is a refusal that says only
     that the link was not requested from this account. **Use a different
     account** signs out and returns to the page after the next sign-in.
   - Neither of those refusals uses up the link: the account that asked can
     still confirm within the hour. A session that ended after the page
     rendered gets the signed-out answer with `reauthRequired`, and the form
     offers **Sign in to continue**.
   - A refusal to the right account because the address can no longer be
     taken (another account has it, or it is the reserved address) ends the
     request: the link is used up and `pendingEmail` is cleared, so
     Account → Email no longer waits for it.
   - The page does not look the link up when it is opened; only the button
     does (opening the page changes nothing).

   Confirming, under the `User` row lock, swaps the address, marks it
   verified, increments `sessionVersion` (every issued session carries the old
   address), deletes web sessions, revokes app sessions, ends the personal
   calendar feed link (`revokeUserBoundCredentials`), retires reset, MFA
   setup and verification links, queues `email-changed-notice` to the old
   address with the new one masked (`p•••@example.org`), and audits
   `ACCOUNT_EMAIL_CHANGED`. A link is single use; an address taken meanwhile
   is refused.
3. **Cancel change** clears the pending address and its link; a queued link
   email for a cancelled or replaced change is dropped at delivery.

## Guests without an account

People who registered without signing in have no account to delete. They can
still see, cancel and remove the registrations made with their address.

**Asking (`/my-data`).** Anyone types an email address. The answer is always
the same ("If there are registrations made with that address, we've sent it a
link…"), so the form never says whether an address registered anywhere.
The Server Action answers as soon as the rate limits and the address check
pass, and runs the lookup and the link afterwards (`after()` from
`next/server`), so the answer's timing, and any failure, are the same whether
or not the address is known; a failure there is logged without the address.
Behind it (`requestGuestDataLink`):

- The address is trimmed and lower-cased, as guest registrations store it.
  Nothing is sent for an anonymising placeholder, or when the address has no
  **guest registration** (attendee key `guest:<address>`, no account, not a
  child row), no **sponsor staff pass** issued to it (attendee key
  `sponsor:<sponsorId>:<address>`, docs/SPONSOR_PORTAL.md) and no
  **event-group booking** whose contact is that address and that was made
  without an account. Registrations tied to an account are
  managed by signing in (Account → Registrations, or deleting the account).
- Otherwise, under a per-address advisory lock (two requests at once send
  one email), expired links for the address are purged and, unless a link
  was sent in the last five minutes (`GUEST_DATA_RESEND_MS`), a new one is
  made: 32 random bytes as base64url, stored only as its SHA-256 digest in
  `VerificationToken` (`guest-data:<address>`, expiring after one hour) and
  queued as `guest-data-link`. Earlier unexpired links keep working, so
  someone asking for another person's address cannot stop that person's link.
  The audit row `GUEST_DATA_LINK_SENT` has no address, link, organisation or
  actor.
- The Server Action limits requests per client address
  (`guestDataRequestIp`, 20 an hour) and per delivering mailbox
  (`guestDataRequestEmail`, 5 an hour, keyed by a hash of `mailboxKey`, so
  `name+x@` and dotted Gmail spellings share one limit) before any database
  work.

**The linked page (`/my-data/:token`).** Opening it changes nothing (mail
scanners follow links); it is `no-store`, `noindex` and `no-referrer`
(proxy.ts, next.config.ts), and an unknown, malformed or expired link gets
one answer with a link back to the form. It shows the address masked
(`g•••@example.org`), when the link stops working, and the address's guest
registrations and bookings (newest first, at most 200 of each), never a
ticket or other private link:

| Row | Event not ended | Event ended |
| --- | --- | --- |
| Registration | **Cancel registration** (through `cancelRsvpForUser`, like the ticket page's Cancel: the waitlist moves up, team and event-group rules apply, children registered with it go too). A crew place, a sponsor staff pass, a declined registration or a checked-in one cannot be cancelled here; the row says why. Declined children are not listed and stay when the parent cancels. | **Remove my details** |
| Event-group booking | **Cancel booking**: every registration in the booking not checked in, activities before main entries (the manage link's "Cancel everything", `cancelWholeBookingById`) | **Remove my details** |

**Remove my details** (one row, or **Remove all my details** for every past
row) anonymises through the personal data registry, as account deletion does:
the row stays for the event's numbers, the name becomes "Deleted person", the
address a placeholder that never receives mail, answers, agenda stars,
attendance replies and wallet passes are deleted, queued and sent email about
the registration or booking is deleted from the outbox (a pending one is
never sent; one a worker is sending at that moment finishes and goes with the
outbox clean-up), and integration rows are marked for the next sync. Children registered with a registration and every
pass of a booking are included. One transaction locks the event groups, then
the events, then the series dates involved (id order each), re-reads which
rows still belong to the address and have ended, and skips the rest; pressing
twice at once removes once. Each organisation gets one `GUEST_DATA_REMOVED`
audit row with counts only (`source: guest_link`, no actor, no names or
addresses).

Every action needs the link: it re-resolves the link, then finds the row only
among the address's own (another address's, an account's or an anonymised
row answers "no longer on your list"). Actions are limited per link
(`guestDataAction`, 30 a minute) and per client address (`guestDataActionIp`,
120 a minute).

The `guest-data-link` email is essential, goes in the account-access tier
(before other mail), retries within the hour, is removed once delivered, and
is dropped at delivery when the link has expired or no longer exists. An
account's deletion also deletes `guest-data:` links for its address.

## Email kinds

All `essential` (`lib/email/categories.ts`) and in
`OUTBOX_KINDS_ADDED_AFTER_1_1`:

| Kind | To | Notes |
| --- | --- | --- |
| `account-deletion-scheduled` | the account | Keep my account link; in `ACCOUNT_OUTBOX_KINDS`; removed after delivery |
| `email-change-verification` | the new address | One-hour link; in `ACCOUNT_OUTBOX_KINDS`; removed after delivery |
| `email-changed-notice` | the old address | No link |
| `crew-removed-notice` | organisation owners and admins | Event and role only; sent only while the recipient is still an owner or admin |
| `member-access-notice` | the organisation's other owners | Counts only, never the member; also sent on removal, leaving and role changes ([Permissions](PERMISSIONS.md#when-a-member-loses-access)); sent only while the recipient is still an owner |
| `guest-data-link` | the address typed at `/my-data` | One-hour link; in `ACCOUNT_OUTBOX_KINDS`; removed after delivery; only for addresses with guest registrations or bookings |

## Tests

- `tests/integration/account-deletion.db.test.ts`: blockers, typed-name
  organisation deletion, two co-owners racing, MFA and recovery codes,
  sign-in refused while pending, keep link digest/single use/expiry, support
  start and cancel, the scheduled deletion (cancel with waitlist promotion,
  crew removal and notice, anonymised past and signed-out registrations,
  nobody else touched, audit actor cleared, opt-outs kept), and the
  owner-safety wait.
- `tests/integration/account-email-change.db.test.ts`: link digest, same
  answer for a taken address, confirm once, sign-out everywhere, masked
  notice, race for the address, dropped email for a cancelled change.
- `tests/unit/account-lifecycle-mail.test.ts`: wording, escaping, masking,
  payload checks and categories.
- `tests/e2e/account-deletion.spec.ts`: the browser flows.
- `tests/integration/guest-data.db.test.ts`: guests' data requests: one
  answer for every address, a digest-only link for addresses with guest
  registrations only, one email under concurrent requests and per resend
  window, earlier links kept, delivery re-checks, cross-address, account and
  anonymised rows never reached, cancel with waitlist promotion and families,
  refusals, anonymising with counts-only audit, a double press removing once,
  and event-group bookings.
- `tests/unit/guest-data.test.ts`: token shape and digest, row actions, the
  email and its payload check, the route protections and the actions' rate
  limits.
- `tests/e2e/guest-data.spec.ts`: the `/my-data` form and the linked page.
