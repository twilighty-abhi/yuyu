# Call for speakers

[Documentation index](README.md) · [Features](FEATURES.md) · [Roadmap 2027](ROADMAP_2027.md#44-call-for-speakers--xl)

Roadmap item 4.4. An event's organisers collect talk proposals on a public
page; speakers send them signed in or with just an email address, get a
receipt, and edit or withdraw their proposal while the call is open. Part 1
(this page) covers the call, the public form and the receipt. Review
(scores, comments, filters, CSV) and decisions (accepted, waitlisted and
rejected emails, speaker confirmation, the schedule's **Unscheduled** tray)
follow in parts 2 and 3; their tables already exist.

The feature is opt-in per event. An event without a call shows nothing new
anywhere.

## Who does what

| Action | Who |
| --- | --- |
| Start, set up, open, close and reopen the call; formats; questions | Owners and admins, and members whose custom role holds `events.manage` (`speakerCallOrganiser` in `lib/core/speakerCalls.ts`). No co-organiser grant reaches it. |
| See a draft call page (preview) | People who can preview the event page (`resolvePublicEventAccess`) |
| Send a proposal | Anyone who can see the event page, while the call is open |
| Edit or withdraw a proposal | Whoever holds its manage link, or the signed-in speaker (their own proposals and ones sent to their verified address) |
| Review proposals | `REVIEW_PROPOSALS` grant: reserved, not assignable yet (part 2) |

## Data

All in `prisma/schema.prisma`, migration `20270205020000_speaker_call`.

- `SpeakerCall` (one per event): `status` (`DRAFT`, `OPEN`, `CLOSED`),
  optional `opensAt`/`closesAt` window, plain-text `intro` (up to 4000
  characters), `anonymousReview` (used by part 2) and
  `maxProposalsPerPerson` (1 to 20, default 3).
- `SpeakerCallFormat`: name, length in minutes (1 to 1440), description,
  order. A new call starts with Talk 30, Workshop 90 and Lightning talk 5.
  A format a proposal uses is archived (`archivedAt`), never deleted; the
  proposal keeps it, and an edit may keep it.
- `SpeakerCallField`: the call's own questions, with the same columns and
  `settings` shape as `EventRegistrationField`, edited with the registration
  question builder and validated by `validateAndNormalizeAnswers`.
- `SpeakerProposal`: title, abstract (public-facing, up to 1500), details
  (for reviewers, up to 5000), format, level, status, submitter name and
  lower-cased email, `userId` for a signed-in speaker, `manageTokenHash` for
  one sent by email, and `eventSpeakerId`/`eventSessionId` for part 3.
- `ProposalSpeaker` (up to four co-speakers: name, optional email, never
  emailed in part 1), `ProposalAnswer`, and `ProposalReview` (part 2).

CHECK constraints hold every limit the Zod schemas in `lib/speakerCall.ts`
apply first. Statuses: part 1 sets `SUBMITTED` and `WITHDRAWN`; `DRAFT` and
the decision values are for later parts.

## When the call takes proposals

`callPhase` (`lib/speakerCall.ts`) turns status and window into one of
`draft` (not public), `upcoming` (open, before `opensAt`), `open` and
`closed` (closed by hand, or at `closesAt`). Only `open` takes new
proposals and edits. Withdrawing a submitted proposal is allowed until a
decision, even after the call closes.

The call page follows the event page's visibility: a draft or hidden event,
an unreleased website or an invite-only event the visitor isn't invited to
answers 404, exactly like the event page. A draft call is shown only to
people who can preview the event page, with a preview notice and no form.

Opening needs at least one active format; an open call keeps at least one.
A call with proposals can't go back to a draft (it would hide the page that
receipts link to); close it instead.

## Sending a proposal

`submitSpeakerProposal` takes the `SpeakerCall` row lock, re-checks the
phase, counts the person's proposals (every status but `WITHDRAWN`, matched
by account and by address), checks the format and answers, creates the
proposal with co-speakers and answers, and queues the receipt, all in one
transaction. Simultaneous proposals from one person therefore can't pass the
limit together, and a proposal can't land after a close that took the lock
first.

- **Signed in**: the proposal is tied to the account and uses the account's
  email; an email in the request is ignored. The name is editable.
- **Signed out**: name and email are required. A 256-bit manage token is
  generated; only its SHA-256 digest is stored, and the raw value goes only
  into the queued receipt.

Requests are rate limited per client address and per email
(`proposalSubmit`, 20 an hour); edits and withdrawals per link or account
(`proposalManage`, 30 a minute).

## The receipt

Outbox kind `proposal-received` (category `essential`: the person just
submitted, so it is never opt-out-able; listed in
`OUTBOX_KINDS_ADDED_AFTER_1_1`). Its payload names the proposal and, for an
email proposal, carries the raw manage token. At delivery the worker drops
the message, without sending, when the proposal is gone, already withdrawn,
or its link digest no longer matches. A signed-in speaker's receipt links to
the call page instead of a private link. Organisations can redesign it
(**Settings → Email templates → Proposal received**, Standard, Friendly and
Short presets); `manageUrl` is a private link value.

## Managing a proposal

`/proposal/{token}` shows the proposal (never the speaker's email), with
**Edit** while the call is open and **Withdraw** while it is submitted. The
token's shape is checked before any lookup; an unknown, malformed or
replaced token shows the same "This link is no longer valid" page. The page
is `no-store`, `no-referrer` and not indexed, and `proposal` is a reserved
organisation slug.

Signed-in speakers see **Your proposals** on the call page: proposals they
sent signed in, and ones sent to their verified email address (an unverified
address finds nothing). That is also the way back for a speaker who lost
their link: sign in with the same, verified address.

## Personal data

Registered in `lib/personalData/registry.ts` (see
[Personal data](PERSONAL_DATA.md)):

- The personal export has a `speakerProposals` section: proposals sent
  signed in or to the verified address, with co-speakers and answers. Never
  the link digest or reviews.
- Account deletion deletes proposals sent signed in (with their
  co-speakers, answers and reviews). Proposals sent signed out are matched
  by account only, never by address, because the account's address may be
  unverified; their manage link can withdraw them, and they go with the
  event. A programme speaker or session an organiser later creates from a
  proposal is organiser content and stays.
- Reviews are deleted with the reviewer's account.
- Everything else lives as long as the event (organisation retention
  policies add their scope later).

Audit rows (`SPEAKER_CALL_*`, `SPEAKER_PROPOSAL_SUBMITTED`/`UPDATED`/
`WITHDRAWN`) carry ids, counts and "account" or "email"/"link" only: never
the token, the address or the text.

## The `REVIEW_PROPOSALS` grant

A new `EventPermission` value for reviewers in part 2: it will open the
proposals and reviews and nothing else. Until then it is reserved
(`RESERVED_EVENT_GRANTS` in `lib/permissionCatalogue.ts`): co-organiser
invites, grant changes and presets refuse it, the co-organiser form doesn't
offer it, and every check treats it like `JUDGE` (an isolated grant that is
never an organiser grant, dropped from the mobile API's grants).
`events.manage` covers it. Rollback note in
[Production release](PRODUCTION_RELEASE.md).
