# Unsubscribe and email preferences

[Documentation index](README.md) · [Roadmap 2027, item 1.2](ROADMAP_2027.md#12-unsubscribe-and-email-preferences--l)

Guests can stop the emails an organiser sends to an audience, and every such
email supports one-click unsubscribe (RFC 8058), which Gmail and Yahoo require
of bulk senders. Mail people need or asked for (tickets, account mail, links
they requested) is never affected. The user guide is the help article
`attending/stopping-emails`.

This page is the design contract. Part 1 (this page as written) covers the
categories, the data, the token, the headers, the one-click endpoint,
enforcement and the template value. Part 2 (`feat/email-preferences-ui`) adds
the preferences page at `/email/preferences/:token`, **Account → Email
preferences**, the skipped count on the broadcast confirmation step, and the
organiser's "Unsubscribed from event emails" marker and CSV column.

For part 2: opting out of an organisation's announcements (`org_announcements`)
also ends following that organisation ([Following organisations](FOLLOWERS.md)),
and resubscribing on the preferences page removes only the opt-out, not the
ended follow. The page's copy for that category must say it unfollows the
organisation and that following again happens from the organisation's page.

## Categories

`lib/email/categories.ts` maps every outbox kind to one category. A unit test
(`email-categories`) reads the kinds from the source (every `kind` next to an
outbox insert and every delivery branch in `lib/outbox.ts`) and fails when one
is missing, so a new email kind cannot ship without a category.

| Category | Kinds | Opt out? |
| --- | --- | --- |
| `essential` | `rsvp-confirmation`, `rsvp-status`, `registration-sign-in`, `group-booking`, `team-created`, `team-member-added`, `submission-received`, `submission-link`, `proposal-received`, `feedback-certificate`, `follower-confirm`, `password-reset`, `email-verification`, `mfa-lockout-notice`, `collaborator-invite`, `event-broadcast-test`, `email-template-test`, `retention-notice`, `sponsor-portal-invite`, `sponsor-share-kit`, `account-deletion-scheduled`, `email-change-verification`, `email-changed-notice`, `crew-removed-notice` ([Account deletion](ACCOUNT_DELETION.md)) | Never; no unsubscribe link or header |
| `event_messages` | `event-broadcast`, `event-invite`, `attendance-check`, `results-published`, `crew-shift-schedule`, `crew-shift-change` | Per event, or for the whole organisation |
| `org_announcements` | `follower-new-event` (an organiser telling followers about a new event, [Followers](FOLLOWERS.md)) | Per organisation only; opting out also ends the follow |

Every kind in `BULK_OUTBOX_KINDS` (an organiser's send to an audience) must be
opt-out-able; the test checks that too.

### Essential notices

Yuyu has no system email for a cancelled or moved event: organisers announce
those with a broadcast. So that the roadmap's essential "event cancelled or
moved" reaches everyone, the organiser can mark a broadcast as an **essential
notice** on the confirmation step ("This is an essential notice": only for a
cancellation or a change of date, time or venue). The mark is stored on
`EventBroadcast.essentialNotice`, recorded in the `EVENT_BROADCAST_QUEUED`
audit row (`essentialNotice: true`), shown on the confirmation step and in the
"Sent before" list, and part of the send's idempotency check. The worker
delivers a marked broadcast as essential mail: to every recipient, opted out
or not, with no unsubscribe header or link. The kind stays `event-broadcast`
(`event_messages`); only the mark changes delivery. The mark is off each time
the confirmation step opens and is not saved in drafts; the mobile API cannot
set it (its broadcasts are always event messages).

## Data

`EmailPreference` (migration `20270201141800_email_preferences`):

| Column | Meaning |
| --- | --- |
| `emailKey` | HMAC-SHA256 of the normalised address under the `yuyu-email-key-v1` HKDF subkey of `MFA_ENCRYPTION_KEY` (`lib/email/emailKey.ts`), 43 base64url characters. Never the address. |
| `organisationId` | The organisation the opt-out is about (cascades on delete). |
| `eventId` | The event, or null for the whole organisation (cascades on delete). |
| `category` | `event_messages` or `org_announcements` (a CHECK refuses anything else, and an event for `org_announcements`). |
| `optedOutAt` | When. |

- No row means subscribed. One row per scope: two partial unique indexes,
  `EmailPreference_organisation_scope_key` (`eventId IS NULL`) and
  `EmailPreference_event_scope_key`, because NULLs never conflict in a plain
  unique index and Prisma cannot model partial indexes.
- An organisation-wide row covers every event of that organisation; an event
  row covers that event only. Categories are independent.
- The address is normalised by trimming, Unicode NFC and lower case only.
  Plus tags and dots are kept: `name+news@` may be a separate mailbox, and one
  person's opt-out must never silence another address. (Rate limits fold
  those spellings together through `lib/mailboxKey.ts`; preferences
  deliberately don't.)
- The table is not a mailing list: without `MFA_ENCRYPTION_KEY` a row says
  nothing about who opted out. Rotating that key changes every email key, so
  stored opt-outs would stop matching and sent links would stop working;
  never rotate it without a re-keying plan.
- No row is written per email sent; the token in each email is the record.

## Unsubscribe token

`lib/email/unsubscribeToken.ts`. `u1.` followed by base64url of a random IV,
the AES-256-GCM ciphertext and its tag, under the
`yuyu-email-unsubscribe-token-v1` HKDF subkey of `MFA_ENCRYPTION_KEY` with
fixed associated data. The plaintext is `{ k: emailKey, o: organisationId,
e?: eventId, c: category code, t: issued-at seconds }`.

- **Authenticated**: an altered token, or one made with another instance's
  key, does not decrypt and is refused. Only the canonical base64url
  spelling is accepted, so no two strings are the same token.
- **Reveals nothing**: not the email key, not the ids.
- **Versioned**: `u1` names the format and key label.
- **Never expires**: unsubscribing must always work. A token only lets its
  holder change one address's preferences for one organisation.
- About 200 characters, so it fits in a URL path.

Tokens are bearer values: never logged, audited or shown in errors. Every
email gets a fresh token (random IV); each one stays valid.

## Headers and links

For a non-essential email the worker builds links with
`unsubscribeLinksFor` (`lib/email/unsubscribeLinks.ts`):

- `List-Unsubscribe: <https://…/api/email/unsubscribe?token=…>` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
- A footer link to `/email/preferences/:token` ("Unsubscribe or change your
  email preferences"): in every broadcast design's footer, through
  `{{unsubscribeUrl}}` in organisation templates, or Yuyu's footer line,
  which `withUnsubscribeFooter` adds before `</body>` (and to the text part)
  whenever the email does not already carry its token.

Links need an absolute public address: without `NEXT_PUBLIC_BASE_URL`
(https, or http outside production) or without `MFA_ENCRYPTION_KEY`, mail goes
out without them rather than with a localhost link. Production has both.

## One-click endpoint

`POST /api/email/unsubscribe` (`app/api/email/unsubscribe/route.ts`):

- No login, cookie or same-origin check: mail apps post from their own
  servers. The token, from `?token=` or a `token` form field or JSON property,
  is the only authorisation.
- Opts the token's recipient out of the token's scope: the event for event
  email. Unsubscribing from one event's email does not silence the
  organisation's other events; the preferences page offers the
  organisation-wide choice.
- Idempotent. `200 { ok: true }` for every valid token whether or not anything
  changed (the message differs only by the token's category: an
  `org_announcements` opt-out also ends following the organisation, see
  [Following organisations](FOLLOWERS.md), and says so), including an organisation or event deleted since and a scope whose
  event is not in the organisation (nothing is recorded then); `400` with one
  message for anything else. Bodies over 4 KB are refused unread.
- Rate limited per client address (`emailUnsubscribe`, 120 a minute: mail
  providers share addresses), counted in memory when Redis is down so an
  outage never loses an unsubscribe. The proxy's global API bucket does the
  same for this one path (`proxy.ts`), so it does not refuse the request
  before the route runs.
- `GET` never changes anything (link scanners open links): it answers
  `303` to `/email/preferences/:token` on the configured public address.
- Not audited: the actor is an anonymous recipient, and a row tying an
  organisation to an email key would serve no operator.

## Enforcement

Bounce and complaint suppressions ([Bounce handling](EMAIL_BOUNCES.md)) are
checked first, in the same call: a suppressed address is dropped like an
opt-out (a broadcast recipient counts as skipped), and essential mail is
never checked.

At delivery, not at enqueue (`deliveryPreference` in `lib/email/preferences.ts`,
called by `deliverOutboxBatchWithCount` in `lib/outbox.ts`), so an opt-out made
while a large broadcast drains stops the rest of it:

- `event-broadcast`: an opted-out recipient is dropped and counted in
  `EventBroadcast.skippedCount`, in the same transaction that removes the
  message. A broadcast marked as an essential notice is sent to everyone,
  without unsubscribe links.
- `attendance-check`, `results-published`, `event-invite`: the message is
  dropped (neither sent nor failed). An invitation finds its event by the
  `eventId` stored in its payload (slugs may change after queueing) and links
  the event's current address; an invitation queued before the id was stored
  is found by its organisation and event slugs. An invitation whose event
  cannot be found is dropped, never sent with an organisation-wide
  unsubscribe.
- `crew-shift-schedule`, `crew-shift-change` (volunteer shifts,
  docs/VOLUNTEER_SHIFTS.md): an opted-out crew member's message is dropped
  (neither sent nor failed), scoped to the shift's event.
- Essential kinds never look at preferences.

"Are you still coming?" questions and their reminders also leave opted-out
guests out when they are queued (`lib/core/attendanceCheck.ts`): no
`AttendanceCheck` row is made for them, so they never count as asked, not
replied or remindable. The confirmation step says how many unsubscribed guests
won't be asked, the result toast says how many were skipped, and the audit row
records `skippedCount`. Part 2 also takes them out of the card's "not asked"
count (today they stay in it, since they were not asked). The worker still
checks again at delivery, for an opt-out made after queueing.

`optedOutAddresses` answers which of a list of addresses opted out (for the
part 2 broadcast confirmation count and guest marker); organisers never see a
token or a key.

## Organisation templates

The layout and the three opt-out-able kinds offer `{{unsubscribeUrl}}`
(`secretUrl`: a whole link or visible text only). It is empty in every other
email, and the renderer passes it to the layout only for opt-out-able kinds.
`checkEmailTemplate` warns (never refuses) when a layout, or a complete HTML
email of an opt-out-able kind, leaves it out; the sender then appends Yuyu's
footer line. Every layout preset includes it. See [Email templates](EMAIL_TEMPLATES.md).

## Personal data

- **Export**: the personal data export lists the opt-outs of the account's
  verified address (organisation, event, category, time), found through its
  email key (a plain index on `emailKey` serves this lookup across
  organisations); an unverified address finds nothing. The key is never
  exported.
- **Account deletion**: preferences survive it. They are keyed by an HMAC,
  not the account, so an opt-out outlives the account and the person does
  not start receiving the emails again.
- **Retention**: none; a row lasts until the person resubscribes or the
  organisation or event is deleted.

## Rollout

The migration adds one table, one `EventBroadcast` column with a constant
default (`essentialNotice`) and no enum values, so the previous release
ignores both. While both releases run, the previous release's worker does not
enforce opt-outs or add unsubscribe links, so an opted-out guest may still get
a message it delivers. A previous-release worker ignores the `eventId` an
invitation payload now carries. No new outbox kind was added, so
`OUTBOX_KINDS_ADDED_AFTER_1_1` (created here for the roadmap's new kinds) is
empty.
