# Bounce and complaint handling

[Documentation index](README.md) · [Roadmap 2027, item 1.3](ROADMAP_2027.md#13-bounce-and-complaint-handling--l) · [Email preferences](EMAIL_PREFERENCES.md)

Mail to an address that does not exist keeps bouncing, and every bounce and
spam complaint harms the instance's sender reputation. Yuyu records bounces
and complaints, stops sending non-essential mail to those addresses, shows
organisers which guests' addresses bounce, and gives the super-admin rates,
an alert and a way to look one address up. The user guide is the help
article `guests/bouncing-emails`.

This page is the design contract. Part 1 (this page as written) covers the
classification of SMTP refusals at send time, the data, the rules,
enforcement, the super-admin Email page and the organiser's marker. Part 2
(`feat/email-bounce-mailbox`) adds the bounce mailbox and part 3
(`feat/email-provider-events`) the provider webhooks; both record through
the same functions (`lib/core/emailSuppressions.ts`).

## Sources

| Source | Part | What it records |
| --- | --- | --- |
| `SMTP`: the mail server refuses the recipient while Yuyu sends | 1 (built) | Hard and soft bounces |
| `BOUNCE_MAILBOX`: delivery status notifications and complaint reports (RFC 3464, RFC 5965) in a VERP mailbox | 2 | Hard and soft bounces, complaints |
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

Migration `20270202000000_email_bounces`.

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
- The **Failed** tile says how many of the failed messages were hard bounces.

Audit: `EMAIL_SUPPRESSION_LOOKED_UP` (how many rows were found),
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

## Rollout

The migration adds three tables, two enum types used only by them, one
`EventBroadcast` column with a constant default and two nullable
`InstanceSetting` columns. The previous release ignores all of them, so an
image-only rollback stays possible. While both releases run, the previous
release's worker retries hard bounces up to eight times, does not enforce
suppressions and does not count sent mail, so the day's rates read low until
the new release has the worker to itself. No outbox kind was added.
