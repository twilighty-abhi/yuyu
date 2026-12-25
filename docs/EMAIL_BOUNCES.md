# Bounce and complaint handling

[Documentation index](README.md) · [Roadmap 2027, item 1.3](ROADMAP_2027.md#13-bounce-and-complaint-handling--l) · [Email preferences](EMAIL_PREFERENCES.md)

Mail to an address that does not exist keeps bouncing, and every bounce and
spam complaint harms the instance's sender reputation. Yuyu records bounces
and complaints, stops sending non-essential mail to those addresses, shows
organisers which guests' addresses bounce, and gives the super-admin rates,
an alert and a way to look one address up. The user guide is the help
article `guests/bouncing-emails`.

This page is the design contract. Part 1 covers the classification of SMTP
refusals at send time, the data, the rules, enforcement, the super-admin
Email page and the organiser's marker. Part 2 (`feat/email-bounce-mailbox`)
adds [the bounce mailbox](#the-bounce-mailbox) and part 3
(`feat/email-provider-events`) the provider webhooks; all record through the
same functions (`lib/core/emailSuppressions.ts`).

## Sources

| Source | Part | What it records |
| --- | --- | --- |
| `SMTP`: the mail server refuses the recipient while Yuyu sends | 1 (built) | Hard and soft bounces |
| `BOUNCE_MAILBOX`: delivery status notifications and complaint reports (RFC 3464, RFC 5965) in a VERP mailbox | 2 (built) | Hard and soft bounces, complaints |
| `PROVIDER_WEBHOOK`: signed event webhooks from SES, Postmark, SendGrid, Mailgun and Brevo | 3 | Hard and soft bounces, complaints |
| `SUPER_ADMIN`: added by hand on the Email page | 1 (built) | Manual suppressions |

Which source production uses is the owner's configuration choice; all three
are built (docs/DECISIONS.md, 2026-12-25). Each is optional: an instance with
none configured still classifies SMTP refusals, because that needs no setup.

### Classifying an SMTP refusal

`classifySmtpRejection` (`lib/email/bounceClassification.ts`, pure) looks at
the error Nodemailer throws for one message:

- Only a reply to `RCPT TO` or to the message itself (`DATA`) counts. Yuyu
  sends one recipient per message, so a per-message refusal is that
  recipient's. Refusals of the sender, the login or the connection are not
  bounces (connection and login failures keep their own handling in
  `lib/outbox.ts`).
- The decision rests on the RFC 3463 enhanced status code at the start of
  the server's reply, and its class must match the basic reply code. The
  reply's wording is never read, and a reply without an enhanced code is not
  classified: `550` alone is used for spam and policy refusals too.
- **Hard bounce**: `5.1.1` (no such mailbox), `5.1.2` (no such domain),
  `5.1.3` (bad address syntax), `5.1.6` (mailbox moved), `5.1.10` (null MX),
  `5.2.1` (mailbox disabled).
- **Soft bounce**: `4.2.2` or `5.2.2` (mailbox full), `4.2.1` (mailbox
  temporarily not taking mail).
- Everything else, including policy and spam refusals (`5.7.x`), greylisting
  and too many recipients, is an ordinary failure: retried with backoff and
  reported to the alerts webhook as before.

### What the worker does

- **Hard bounce**: the message is finished at once instead of being retried
  for hours: marked `FAILED` with `lastError` `Hard bounce (5.1.1)` (the
  status code only, never the reply text, which can name the address), or
  deleted if it carries a private link, like any terminal failure. In the
  same transaction the address gets a `HARD_BOUNCE` suppression, a broadcast
  recipient counts in `EventBroadcast.bouncedCount` (not `failedCount`), and
  the day's hard-bounce count goes up. The counts change only if this worker
  still held the claim. No alert is raised for one bounce; the daily rate
  alert covers them.
- **Soft bounce**: recorded once per message (`EmailSoftBounce`, unique on
  the outbox message, so retries of a message count once), then the message
  is retried as before. Recording is best effort and never changes how the
  message is handled. No alert either.
- The super-admin **Retry failed email** action leaves hard bounces failed:
  the mailbox does not exist, and they are counted as bounced, not failed.

## The bounce mailbox

Optional, off by default, set up by the super-admin under **Email → Bounce
mailbox**. Most self-hosted setups (including Gmail and other hosted SMTP
relays) accept every message at send time and report a dead mailbox later by
email: a delivery status notification (DSN, RFC 3464) to the envelope
sender. Mailbox providers' feedback loops report spam complaints in the
Abuse Reporting Format (ARF, RFC 5965).

### VERP envelope senders

While the mailbox is on, every outbox message is sent with the envelope
sender (SMTP `MAIL FROM`, which becomes `Return-Path`)

    <local>+<outboxId>.<mac>@<domain>

built from the super-admin's bounce address `<local>@<domain>`
(`lib/email/verp.ts`; a Nodemailer plugin in `lib/email/transporter.ts` sets
it for messages whose Message-ID is the outbox's own). The From header and the
recipient do not change; other mail keeps the plain sender. The super-admin's
**Send test email** (Super admin → Settings, and the same button in the
bounce mailbox panel) uses a VERP sender too while the mailbox is on, built
for a made-up id that names no outbox message, so a mail server that refuses
VERP senders shows up there at once.

- The **mac** is an HMAC-SHA256 of the outbox id under its own HKDF subkey of
  `MFA_ENCRYPTION_KEY` (`yuyu-bounce-verp-v1`), 64 bits in lower-case base32.
  Outbox ids are guessable; the mac is what stops anyone mailing the bounce
  address a forged report about someone else's address.
- Everything is lower case, because some mail systems fold the case of local
  parts. The local part stays within 64 characters: at most 24 for the base,
  `+`, the 25-character outbox id, `.` and 13 for the mac.
- The bounce address needs a mailbox that accepts plus-addressing (or a
  catch-all) and, for deliverability, a domain whose SPF allows the mail
  server. Its domain should be the From address's domain or a subdomain of
  it (`mail.example.org` for `events@example.org`): DMARC passes on SPF only
  when the envelope sender's domain aligns with the From domain. With
  another domain, DMARC then rests on DKIM alone. With a hosted relay such as Gmail SMTP, try the signed-in
  account's own address as the base, since providers usually accept that
  account's plus-addresses as the envelope sender, and confirm it: email an
  address that does not exist on a domain you control, then use **Check
  now**. A provider that rewrites the envelope sender returns no tag, so its
  reports are not matched (use its webhooks, part 3).
- **A refused VERP sender never stops email.** Many authenticated relays
  refuse a `MAIL FROM` the account may not send as. When the mail server
  refuses the VERP sender of an outbox message (`EENVELOPE` at `MAIL FROM`),
  the transport (`addVerpSenderFallback`) sends that message again at once
  with the plain sender, so it keeps its attempts. If that works, the
  process uses the plain sender for an hour (reports about those messages
  are not matched) and one warning alert goes out; a successful test email
  with the VERP sender lifts the hour early, but only in the process that
  sent it (the outbox worker may be another one). If the plain
  sender is refused too, the failure is not about VERP and the message fails
  as usual.

### Send records

A report can arrive minutes to days after the message, when its outbox row is
gone (messages with a private link are deleted as soon as they are sent). So
after the mail server accepts a message while the mailbox is on, the worker
writes an `EmailSendRecord` (`lib/core/bounceMailboxReports.ts`): the outbox
id, the recipient's email key (never the address), the organisation and the
broadcast. A retry keeps the first row; a failure to write it only means a
report about that message is not matched. Records are deleted 30 days after
sending, so later reports are ignored.

### Polling

The scheduler calls `pollBounceMailbox` (`lib/email/bounceMailbox.ts`) beside
every email drain (never after it, so a slow IMAP server never delays email,
and a pass waits for it at most 45 seconds from its start; a longer poll
finishes on its own under its lease):

- One replica at a time, about once a minute: a two-minute lease on the
  one-row `EmailBounceMailboxState`, claimed only when the last poll is at
  least 55 seconds old (the super-admin's **Check now** skips that wait, not
  the lease).
- It connects with `imapflow` (verified TLS 1.2+ in production, by implicit
  TLS or required STARTTLS, with the transport relaxations of
  `scripts/transport-relaxations.mjs`; logging off), opens the folder
  (`INBOX` unless set) and reads messages with a UID above the last one read,
  oldest first: at most 50 and 25 seconds per poll, each only up to its first
  256 KiB, with `BODY.PEEK` so nothing is marked read.
- The first poll of a mailbox starts at its newest message, and so does a
  change of host, port, user or folder (the state keeps a SHA-256 of them) or
  of the folder's UIDVALIDITY: VERP tags only exist on mail sent while the
  mailbox is on, and the mailbox may also be someone's inbox.
- A report that was recorded, or had been already, is deleted from the
  mailbox when **Delete reports once recorded** is on (the default), also
  when a later message in the same poll fails (best effort), since the
  position has moved past it. Nothing else in the mailbox is changed.
- A failure is kept as a category (`auth`, `tls`, `connection`, `mailbox`,
  `password_unreadable`, `other`), never the server's reply. The first
  failure after a working poll raises one operational alert (`warning`,
  source `email`, the category only). A database failure while recording
  stops the poll before that message, so the next poll reads it again.

### Reading a report

`parseBounceReport` and `reportOutcome` (`lib/email/bounceReports.ts`, pure)
parse the message with `postal-mime` under tight limits (16 levels, 64 parts,
256 KiB of headers, one level of attached messages) and never throw:

- **DSN** (`message/delivery-status` or `message/global-delivery-status`):
  per recipient group, the `Action`, the `Status` and the `Final-Recipient`
  and `Original-Recipient` addresses. `reportOutcome` keeps each failed group
  with its own verdict and the mailbox it is about (see Recording). Only
  `Action: failed` counts, classified by
  the SMTP rules above (`classifyEnhancedStatus`): hard for `5.1.1` and the
  rest of that list, soft for a full or unavailable mailbox. `delayed` is a
  warning (the server is still trying) and is ignored; so are policy codes.
  The diagnostic text is never read.
- **ARF** (`message/feedback-report`): a complaint only with
  `Feedback-Type: abuse`.
- **The message it is about**: the VERP address may be in the report's own
  `To`, `Delivered-To`, `X-Original-To`, `Envelope-To` or `X-Envelope-To`,
  the ARF `Original-Mail-From` field, or the `Return-Path` of the returned
  message or headers. The first one built from the bounce address whose mac
  verifies names the outbox id. Messages that are not reports, or name no
  message of Yuyu's, are skipped.

### Recording

`recordMailboxReport` (`lib/core/bounceMailboxReports.ts`) finds the send
record and records with the source `BOUNCE_MAILBOX` through the same rules as
the other sources:

- **Bounce**: only from the report's failed recipient groups that are about
  the record's recipient: the group's `Final-Recipient` has the record's
  email key (its `Original-Recipient` is used only when the group has no
  `Final-Recipient` at all). In an alias or forwarding expansion the
  `Final-Recipient` is the mailbox that failed and the `Original-Recipient`
  the address Yuyu sent to, so that failure is about another mailbox and must
  not silence the address Yuyu sent to (`recipient_mismatch`). The verdict
  (hard or soft) is the hardest of the matching groups only
  (`bounceVerdictFor`), never that of a group about another mailbox.
- **Hard bounce**: claims `hardBouncedAt` with a conditional update and, in
  the same transaction, adds the `HARD_BOUNCE` suppression and the day's
  hard-bounce count, and on a broadcast moves one recipient from delivered to
  bounced (never below zero). A report read twice changes nothing.
- **Soft bounce**: `recordSoftBounce` with the outbox id, so it counts once
  per message, shared with an SMTP soft bounce of the same message.
- **Complaint**: claims `complainedAt` and adds the organisation's
  `COMPLAINT` suppression and count in one transaction. Account mail (no
  organisation), or an organisation deleted since, counts for the instance
  only.

Nothing from a report is stored, logged, audited or shown: not the message,
the diagnostic, the addresses or the key.

## Rules

- **Hard bounce**: no more non-essential mail to that address on the
  instance (`HARD_BOUNCE`, `organisationId` null, no expiry).
- **Three soft bounces in seven days**: no non-essential mail for seven days
  (`SOFT_BOUNCE` with `expiresAt`). A soft bounce while suppressed pushes the
  end back; it never moves earlier. The count is serialised per address with
  a transaction-scoped advisory lock, so concurrent bounces cannot all miss
  the third.
- **Complaint**: no more non-essential mail from that organisation to that
  address (`COMPLAINT` with the organisation), counted against the
  organisation's complaint rate. It goes with the organisation if it is
  deleted.
- **Manual**: a super-admin suppressed the address; instance-wide, no expiry.
- **Essential mail is still attempted** for every reason: password resets,
  sign-in links, verification, tickets, registration status and an
  organiser's essential notice. The person may have fixed their mailbox, and
  they asked for it.

What "non-essential" means is the email category
([Email preferences](EMAIL_PREFERENCES.md#categories)): `event_messages` and
`org_announcements`.

## Data

Migration `20270204150100_email_bounces`.

### `EmailSuppression`

| Column | Meaning |
| --- | --- |
| `emailKey` | The HMAC email key of [Email preferences](EMAIL_PREFERENCES.md#data) (`lib/email/emailKey.ts`). Never the address. |
| `reason` | `HARD_BOUNCE`, `SOFT_BOUNCE`, `COMPLAINT` or `MANUAL` (enum `EmailSuppressionReason`). |
| `source` | `SMTP`, `BOUNCE_MAILBOX`, `PROVIDER_WEBHOOK` or `SUPER_ADMIN` (enum `EmailSuppressionSource`); the first source that recorded it. |
| `organisationId` | Complaints only: the organisation whose email was reported (cascades on delete). Null for the other reasons. |
| `expiresAt` | Soft bounces only: when the suppression ends. |
| `createdAt`, `updatedAt` | First recorded; last confirmed by another bounce or complaint. |

- CHECKs: the key's shape, an organisation exactly for complaints
  (`EmailSuppression_complaint_organisation`) and an expiry exactly for soft
  bounces (`EmailSuppression_soft_bounce_expiry`).
- One row per address and reason (`EmailSuppression_instance_key`, partial
  on `organisationId IS NULL`) and per address, reason and organisation for
  complaints (`EmailSuppression_organisation_key`). Every write is an
  `INSERT … ON CONFLICT` on one of them, so concurrent bounces never make two
  rows.

### `EmailSoftBounce`

One soft bounce of one message (`emailKey`, `outboxMessageId` unique,
`occurredAt`), kept for seven days to count "three in seven days". No foreign
key to the outbox, whose delivered rows are deleted.

### `EmailDeliveryDay`

Counts per UTC day: the row with a null `organisationId` is the whole
instance, the others one organisation each (two partial unique indexes).

| Column | Meaning |
| --- | --- |
| `sent` | Messages handed to the mail server and accepted, or refused as a hard bounce. Added once per worker batch, not per message. |
| `hardBounces`, `softBounces`, `complaints` | Added in the transaction that records each one. |
| `bounceAlertedAt`, `complaintAlertedAt` | When the day's alert went out for this scope; makes it once a day across replicas. |

### `EventBroadcast.bouncedCount`

Recipients refused as a hard bounce, beside `deliveredCount`, `failedCount`
and `skippedCount`. Counted only on broadcasts whose counts are tracked
(`deliveredCount` not null); never negative (CHECK). A late bounce from the
bounce mailbox or a provider (parts 2 and 3) moves one from delivered to
bounced. The Emails tab shows "2 bounced" in a sent email's delivery line and
the Analytics card adds them up.

### `InstanceSetting`

`bounceAlertBasisPoints` and `complaintAlertBasisPoints` (1 = 0.01%, CHECK
1..10000; null uses the defaults).

The bounce mailbox (migration `20270206200500_email_bounce_mailbox`):
`bounceMailboxEnabled` (default off), `bounceMailboxAddress` (lower case),
`bounceImapHost`, `bounceImapPort` (null for 993 with implicit TLS or 143;
CHECK 1..65535), `bounceImapSecure` (default on), `bounceImapUser`,
`bounceImapPasswordEncrypted` (AES-GCM under the instance settings subkey,
`lib/instanceConfigSecrets.ts`, write-only), `bounceImapFolder` (null for
`INBOX`) and `bounceMailboxDeleteReports` (default on). A CHECK
(`InstanceSetting_bounce_mailbox_complete`) allows it on only with an address,
a host, a user and a password.

### `EmailSendRecord`

One message sent while the bounce mailbox was on: `outboxMessageId` (primary
key), `emailKey` (CHECK on its shape), `organisationId`, `broadcastId`,
`createdAt` (indexed for the 30-day purge), `hardBouncedAt` and
`complainedAt` (each message's bounce and complaint count once). No foreign
keys: queue rows are transient.

### `EmailBounceMailboxState`

One row (`id` = `global`, CHECK): `mailboxKey` (a SHA-256 of host, port,
user and folder), `uidValidity` and `lastUid` (the IMAP position),
`leaseUntil`, `lastPolledAt`, `lastSuccessAt`, `lastErrorAt`, `lastError` (a
category, CHECK `^[a-z_]{1,40}$`), `lastRead` and `lastRecorded`.

## Enforcement

At delivery, in `deliveryPreference` (`lib/email/preferences.ts`), before the
opt-out check: an opt-out-able kind to a suppressed address is dropped
(`{ optedOut: true, suppressed: true }`). A broadcast recipient counts as
skipped, like an opt-out; other event messages are dropped without a failure.
`isSuppressed` (`lib/email/suppressions.ts`) applies `HARD_BOUNCE` and
`MANUAL` always, `SOFT_BOUNCE` until `expiresAt`, and `COMPLAINT` for the
message's organisation only. Essential kinds never ask.

## Rates and alerts

`lib/email/deliveryStats.ts`, `lib/email/deliveryRates.ts`.

- **Bounce rate**: hard bounces / sent. **Complaint rate**: complaints /
  sent. One UTC day, per scope (the instance and each organisation). Soft
  bounces are shown but are not part of the rate: they are temporary.
- At the end of every outbox batch the worker writes its sent count and
  checks today's rows. A scope that has sent at least **100** messages today
  and passes a threshold raises one operational alert through the alerts
  webhook (`level: error`, source `email`): "Email bounce rate above 5% today
  for organisation /slug" with counts and rates only. The threshold check is
  exact (`counted × 10000 > sent × threshold`); claiming
  `bounceAlertedAt` or `complaintAlertedAt` with a conditional update makes it
  fire once per scope and day across replicas.
- Defaults **5%** for bounces and **0.3%** for complaints, the limits mailbox
  providers publish for bulk senders. The super-admin can change both on the
  Email page; the 100-message minimum is fixed, so a handful of emails cannot
  read as a double-digit rate.

## Super-admin Email page

`/super-admin/email` (fresh super-admin step-up on every action):

- **Bounces and complaints**: sent today and in seven days, today's bounce and
  complaint rates, the seven-day bounce rate, the 25 busiest organisations
  over seven days with their rates (rates over a threshold are marked once
  the scope sent 100 messages), and how many suppressions are in force by
  reason. Counts only.
- **Look up an address**: the super-admin types an address; the page shows
  its suppressions (reason, what it stops, source, since, until) and its soft
  bounces in the last seven days, and offers **Remove** on each and
  **Suppress this address**. Addresses are never listed, and the address
  travels only in the action's body, never a URL. Removing a bounce
  suppression also forgets the address's soft bounces, so the count starts
  again. Bounce messages are never stored, so there is nothing more to show.
- **Operational alert**: the two thresholds as percentages (empty for the
  default).
- **Bounce mailbox**: when it is on, when it last read the mailbox, whether
  that worked (or the failure's category in words) and how many new messages
  and recorded reports the last read found; the settings form (the password
  is write-only: a blank field keeps the saved one only while the host, port,
  TLS setting and username stay the same; an unreadable saved password is
  flagged); **Save bounce mailbox**, **Send test email** (the Settings test
  email, with the VERP sender while the mailbox is on, so a refusal shows up
  before outbox mail relies on it) and **Check now**, which reads the saved
  mailbox at once and reports the counts or the failure in fixed words.
- The **Failed** tile says how many of the failed messages were hard bounces.

Audit: `BOUNCE_MAILBOX_SETTINGS_UPDATED` (on or off, whether the password,
the server or the address changed, the delete setting; never the password or
address) and `BOUNCE_MAILBOX_CHECKED` (the outcome, counts and error
category), `EMAIL_SUPPRESSION_LOOKED_UP` (how many rows were found),
`EMAIL_SUPPRESSION_REMOVED` and `EMAIL_SUPPRESSION_ADDED` (the suppression id
and reason), `EMAIL_ALERT_THRESHOLDS_UPDATED` (the values). Never the address
or its key.

## Organisers

The guest list (Guests → People) marks a guest **Email bouncing** when their
address has an active hard-bounce or soft-bounce suppression. That is all an
organiser sees: not the reason, the status code or a server reply, and not
complaints or manual suppressions (a complaint is about one organisation and
already works like an unsubscribe). The organiser fixes a typo with the
existing **Edit**; the marker goes away because the corrected address has no
suppression. The marker is a property of the address on the whole instance,
not of this organisation's mail. The lookup is batched per page of the list
and a failure only hides the marker.

## Personal data

- **Export**: the personal data export lists the suppressions of the
  account's verified address (reason, organisation for complaints, since,
  until), found through its email key, in `emailSuppressions`. The key is
  never exported. Soft-bounce rows are not exported (a seven-day counter).
- **Account deletion**: suppressions and soft bounces stay. They are about
  the mailbox, keyed by an HMAC, not the account.
- **Retention**: soft-bounce rows are deleted after seven days and
  soft-bounce suppressions once they end (`purgeExpiredBounceRecords` in
  `lib/retention.ts`, every scheduler pass). Hard-bounce, complaint and
  manual suppressions stay until a super-admin removes them (complaints also
  go with their organisation). Daily counts are deleted after 90 days.
- `EmailDeliveryDay` holds counts only and is not personal data.
- **Bounce mailbox send records** (`EmailSendRecord`): keyed by the email
  HMAC, never exported (a 30-day delivery record with no content; what it
  leads to is in the suppressions), untouched by account deletion (about the
  mailbox) and deleted 30 days after sending (`purgeExpiredBounceRecords`).
  `EmailBounceMailboxState` holds no address or message and is not personal
  data. Reports themselves are never stored.

## Rollout

The migration adds three tables, two enum types used only by them, one
`EventBroadcast` column with a constant default and two nullable
`InstanceSetting` columns. The previous release ignores all of them, so an
image-only rollback stays possible. While both releases run, the previous
release's worker retries hard bounces up to eight times, does not enforce
suppressions and does not count sent mail, so the day's rates read low until
the new release has the worker to itself. No outbox kind was added.

The bounce mailbox migration (`20270206200500_email_bounce_mailbox`) adds
nullable or constant-default `InstanceSetting` columns with CHECKs added
`NOT VALID` and validated separately, and two new tables without foreign
keys; no enum value. The previous release ignores all of it: while it runs,
its worker sends with the plain envelope sender (those messages get no send
record, so reports about them are not matched) and never polls. An
image-only rollback stays possible.
