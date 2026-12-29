# Retention policies

[Documentation index](README.md) · [Personal data registry](PERSONAL_DATA.md) · [Security](SECURITY.md)

Design contract for roadmap item 2.3: removing guests' personal details a
chosen time after each event ends. **Off by default**: with nothing chosen,
no organisation, event or instance sees any change. Built on the
[personal data registry](PERSONAL_DATA.md) (item 2.1).

## Settings

| Where | Who | Setting | Values | Default |
| --- | --- | --- | --- | --- |
| Organisation → Settings → **Retention** | Owner (`org.retention`, after a sign-in within the last 10 minutes; admins read-only) | Guests' personal details | off, 3, 6, 12, 24, 36 months after an event ends | off |
| | | Registration answers (may go sooner) | with the rest, 1, 3, 6, 12, 24, 36 months (never longer than the above) | with the rest |
| | | Feedback free text | keep, 1, 3, 6, 12, 24, 36 months | keep |
| Event → Settings → **Retention** | Owners and admins (`events.manage` and `guests.removeData`, which no custom role holds) | A shorter period for this event | follow the organisation, 1 to 36 months (never longer than the organisation's) | follow |
| Super admin → Settings → **Retention** | Super-admin (MFA) | Longest any organisation may keep guests' details | no limit, 3 to 36 months | no limit |
| | | Audit log | keep every entry, 12, 24, 36, 60, 84 months | keep |

Columns: `Organisation.retentionGuestMonths`, `retentionAnswerMonths`,
`retentionFeedbackTextMonths`; `Event.retentionMonths`;
`InstanceSetting.retentionMaxGuestMonths`, `auditLogRetentionMonths`. CHECK
constraints keep each in its offered list; `lib/retention/policy.ts` holds the
same lists and the rules below, shared by the forms, the dashboard and the job.

## Which period applies

`effectivePeriods` in `lib/retention/policy.ts`, for each of three parts:

- **guests**: the smallest of the instance limit, the organisation's period
  and the event's own shorter period. The instance limit is a maximum for
  every organisation, so it applies even when an organisation's own policy
  is off ([Decisions](DECISIONS.md), 2026-12-25).
- **answers**: the organisation's answers period, never longer than guests.
- **feedbackText**: only when the organisation chose a period for it (capped
  by the event's own period). Anonymised feedback no longer names anyone, so
  without a period it stays.

What a policy applies to (`RetentionTargetKind`):

| Target | Counts from | Own shorter period | Parts |
| --- | --- | --- | --- |
| Event (not grouped) | its end | yes | answers, feedbackText, guests |
| Event in a group | the group's end (the later of the group's end and its last event's end) | no | answers, feedbackText, guests |
| Event group | the same | no | answers (group questions), guests (bookings) |
| Series date | its own end | no | guests |

## What each part removes

Through the registry's `policy` retention handlers
(`lib/personalData/policyRetention.ts`), run by `runPolicyRetention` in
`lib/personalData/run.ts`. Each handler removes at most a batch of rows per
call and returns 0 once nothing is left.

| Part | Event | Event group | Series date |
| --- | --- | --- | --- |
| answers | `RsvpAnswer` deleted | `PassAnswer` deleted | – |
| feedbackText | `EventFeedbackAnswer` of types TEXT, TEXTAREA, EMAIL, PHONE deleted; ratings and choices stay | – | – |
| guests | every `RSVP` anonymised through `anonymiseRegistrations` (and so every model with a `registration` anonymise handler: answers, attendance replies, seeker profiles, team requests, submission links, crew cards, feedback detached and certificates stopped, and their queued and sent email deleted); `EventInvite` deleted; EMAIL and PHONE feedback answers deleted, including on responses no registration points at | every `PassBooking` anonymised through `anonymiseBookings` (passes, answers and pass registrations with it) | every `RSVP` of the date anonymised |

Anonymised values are the registry's ([Personal data registry](PERSONAL_DATA.md#anonymised-values)).
What stays: every row's status, check-ins (`CheckInEvent`, `RsvpDayCheckIn`,
list check-ins), team names, projects and results, `RsvpStatusChange`, the
daily count tables and every analytics number. The registry test pins which
models each part reaches and fails if a model with a registration or
booking anonymise handler is marked "keep".

A series' invite list (`SeriesInvite`) stays while the series exists.
Accounts are never deleted by a retention policy.

## Notice before removal

Nothing is removed sooner than **14 days** after the organisation's owners'
notice was delivered (`RETENTION_NOTICE_DAYS`; `lib/retention/notices.ts`):

1. When a target's first pending part becomes due within 14 days and no
   notice stands for it, the job records one on its `RetentionState` row
   (`noticeAt`, and a random `noticeBatch`) and queues one `retention-notice`
   email per owner for all of that organisation's newly noticed targets:
   titles, dates and what goes first, with a link to Settings
   (`lib/email/retentionNotice.ts`). At most 50 items, then "and N more".
   The email carries the `noticeBatch`.
2. Delivery re-checks that the recipient is still an owner at the address on
   their account, and that the notice is still current (a policy change or a
   resend replaces it), and drops the message otherwise. When the outbox has
   handed the first owner's email to the mail server it sets
   `noticeDeliveredAt` on every row of that batch; the 14 days run from
   there, not from when the email was queued. If SMTP is down or every
   owner's address is refused, nothing is removed. Each permanent failure
   raises the usual "Email delivery failed permanently" operational alert,
   and a notice still undelivered 14 days after it was queued is queued
   again under a new batch. When no owner has an address the email can go to
   (every owner account deleted), nobody can be told: the notice counts as
   delivered when it is recorded (`recipients: 0` in the audit), so the
   policy still applies.
3. A part is removed once its due date has passed **and** the notice was
   delivered at least 14 days ago. The date shown is
   `max(due, delivery + 14 days)`; until the delivery it assumes the notice
   is delivered today, so turning a policy on for events that ended long ago
   gives 14 days' warning, not an immediate removal.
4. Any change to a policy (organisation, event, or the instance limit)
   withdraws every notice that still has a part left to remove: rows that
   only record a notice are deleted, and rows where some part was already
   removed keep their removal times but lose the notice (`noticeAt`,
   `noticeBatch` and `noticeDeliveredAt` cleared). The owners are told again
   under the new policy and the 14 days start again from that delivery.
   Saving the same values again is not a change and withdraws nothing.

The event dashboard's **Overview** shows "Personal details will be removed
on 3 Jun 2027" (or the answers date first) to people who manage its
guests, and the date it happened afterwards.

## The daily job

`lib/retention/job.ts`, called by every one-minute scheduler pass
(`runOutboxScheduler`, both the in-process worker and
`POST /api/internal/outbox`), never failing that pass:

- **Claim.** `claimRetentionRun` upserts the `OperationalHeartbeat` row
  `retention-policies` only when the last complete run is more than a day old
  and no claim is younger than 10 minutes, atomically, so one replica works at
  a time. When the day's run is done, a pass costs one read.
- **Work.** For each organisation with a period of its own or on an event
  (every organisation when the instance limit is set): plan its targets,
  send notices (one transaction per organisation; a row is given a new
  notice only when none stands, and new rows use `createMany ...
  skipDuplicates`, so a racing pass queues nothing twice), then remove due parts in batches
  of 200 rows, each batch in its own transaction under the target's row lock
  (`Event` FOR UPDATE; `EventGroup` FOR UPDATE then its events FOR SHARE in id
  order; `EventInstance` FOR UPDATE). Each batch re-reads the notice, and each
  target re-reads the policy before it starts.
- **Budget.** A pass works for up to 15 seconds. If time runs out it records
  the last organisation it finished in `OperationalHeartbeat.resumeAfter`,
  releases the claim, and the next minute's pass resumes after that
  organisation (organisations are taken in id order), so a long day always
  moves forward. The run is recorded as complete, and the cursor cleared,
  only when everything due is done.
- **Audit log.** With an audit retention set, entries older than that many
  months are deleted in batches of 5,000.
- **Heartbeat.** On a complete run `lastSucceededAt` is set, `lastSent` holds
  the number of targets something was removed from and `lastFailed` the
  targets that failed (each logged as an operational alert and retried the
  next day). A failed run keeps its claim, so the retry waits 10 minutes.
  Super admin → Operations shows the last run.
- **Late additions.** A target whose guests were removed but that has since
  gained a registration or booking (an organiser added someone) is processed
  again at the next run, without a new notice.

## Audit

Counts only, never names, addresses, titles or answers:

| Action | Actor | Metadata |
| --- | --- | --- |
| `RETENTION_POLICY_UPDATED` | owner | the three periods, `noticesWithdrawn` |
| `EVENT_RETENTION_UPDATED` | owner or admin | `months` |
| `INSTANCE_RETENTION_UPDATED` | super-admin | new and previous values, `noticesWithdrawn` |
| `RETENTION_NOTICE_QUEUED` | none (the job) | `targets`, `recipients` |
| `RETENTION_PERSONAL_DATA_REMOVED` | none (the job) | `stage`, `rows`, `finished`; target type and id |
| `AUDIT_LOG_PURGED` | none (the job) | `deleted`, `olderThanMonths` |

## Data model

`RetentionState` (one row per noticed event, event group or series date;
exactly one of `eventId`, `eventGroupId`, `eventInstanceId`, each unique and
cascading): `noticeAt`, `noticeBatch` (indexed), `noticeDeliveredAt`,
`answersRemovedAt`, `feedbackTextRemovedAt`, `guestsRemovedAt`. Ids, a random
batch id and times only, classified not personal in the
registry. The job's hand-over cursor is the nullable
`OperationalHeartbeat.resumeAfter` (an organisation id). Migration
`20270204130100_retention_policies`; see
[Production release](PRODUCTION_RELEASE.md).

## Tests

- `tests/unit/retention-policy.test.ts`: periods, calendar months, schedule,
  notice and removal timing, validation.
- `tests/unit/personal-data-registry.test.ts`: which models each part reaches.
- `tests/unit/retention-notice-email.test.ts`: payload checks and escaping.
- `tests/integration/retention-policies.db.test.ts`: off by default, notice
  then staged removal in batches, other tenants untouched, late additions,
  hand-over between passes and resuming after the cursor, racing passes, an
  event's shorter period, groups and series dates, who may change what,
  withdrawn notices (also after a part was removed, and none when nothing
  changed), the 14 days running from delivery, resent and replaced notices,
  owners who cannot be emailed, the instance limit, the audit log limit, the
  daily claim and notice delivery.
- `tests/e2e/retention-policies.spec.ts`: owner and admin flows in the browser.
