# Call for speakers

[Documentation index](README.md) · [Features](FEATURES.md) · [Roadmap 2027](ROADMAP_2027.md#44-call-for-speakers--xl)

Roadmap item 4.4. An event's organisers collect talk proposals on a public
page; speakers send them signed in or with just an email address, get a
receipt, and edit or withdraw their proposal while the call is open. Part 1
covers the call, the public form and the receipt; part 2 adds review
(scores, comments, filters, CSV; see [Reviewing proposals](#reviewing-proposals)).
Decisions (accepted, waitlisted and rejected emails, speaker confirmation,
the schedule's **Unscheduled** tray) follow in part 3; their tables already
exist.

The feature is opt-in per event. An event without a call shows nothing new
anywhere.

## Who does what

| Action | Who |
| --- | --- |
| Start, set up, open, close and reopen the call; formats; questions | Owners and admins, and members whose custom role holds `events.manage` (`speakerCallOrganiser` in `lib/core/speakerCalls.ts`). No co-organiser grant reaches it. |
| See a draft call page (preview) | People who can preview the event page (`resolvePublicEventAccess`) |
| Send a proposal | Anyone who can see the event page, while the call is open |
| Edit or withdraw a proposal | Whoever holds its manage link, or the signed-in speaker (their own proposals and ones sent to their verified address) |
| Review proposals (score, recommendation, private comment) | Owners, admins and `events.manage` roles, and co-organisers with the `REVIEW_PROPOSALS` grant (`resolveProposalReviewer` in `lib/core/proposalReviews.ts`); nobody reviews a proposal they are a speaker on |
| See every review, the averages and withdrawn proposals | Owners, admins and `events.manage` roles |
| Download the proposals CSV | Owners, admins and `events.manage` roles who also hold `exports.attendees` |

## Data

All in `prisma/schema.prisma`, migration `20270205020000_speaker_call`.

- `SpeakerCall` (one per event): `status` (`DRAFT`, `OPEN`, `CLOSED`),
  optional `opensAt`/`closesAt` window, plain-text `intro` (up to 4000
  characters), `anonymousReview` (see [Reviewing proposals](#reviewing-proposals)) and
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
  emailed in part 1), `ProposalAnswer`, and `ProposalReview` (one per
  reviewer and proposal: score 1 to 5, optional recommendation, private
  comment up to 2000 characters; part 2 needs no schema change).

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
- Account deletion deletes the same proposals the export includes: those
  sent signed in and those sent signed out to the account's verified
  address (with their co-speakers, answers and reviews). While the address
  is unverified only proposals sent signed in are matched. A programme
  speaker or session an organiser later creates from a proposal is
  organiser content and stays.
- Reviews are deleted with the reviewer's account. They are the
  organisation's review records, so neither the reviewer's nor the speaker's
  personal export includes them (`ProposalReview` in the registry). A
  reviewer whose grant is removed loses access at once; the reviews they
  wrote stay for the organisers.
- Everything else lives as long as the event (organisation retention
  policies add their scope later).

Audit rows (`SPEAKER_CALL_*`, `SPEAKER_PROPOSAL_SUBMITTED`/`UPDATED`/
`WITHDRAWN`) carry ids, counts and "account" or "email"/"link" only: never
the token, the address or the text.

## Reviewing proposals

Part 2. The review list is `/dashboard/{org}/event/{id}/proposals`, one
proposal is `/proposals/{proposalId}`; owners and admins reach it with
**Review proposals** on the call's page and in **Page & programme**,
reviewers with **Proposals to review** on the event dashboard. The layout
checks access before anything renders, so a refusal is a real 404.

### Who reviews

- **Call organisers** (`events.manage`: owners, admins, custom roles with
  it) see every proposal but drafts. Withdrawn proposals are listed only
  when the status filter asks for them. They see speaker names and emails
  and every answer, every review with its reviewer's name, recommendation and
  comment, the average score, the number of reviews and the tally of
  recommendations. They can review too.
- **Reviewers** hold the event's `REVIEW_PROPOSALS` grant (**Review
  proposals** in the co-organiser picker; one-off events only, never a
  series). They see submitted and decided proposals, never withdrawn ones or
  drafts, never an email address, never the answers to EMAIL or PHONE
  questions, and only their own review: no other reviewer's score, comment
  or average, so reviews stay independent. A non-member whose grants are only
  isolated ones (this one, perhaps with `JUDGE`) sees nothing of the event but
  the review link and, if they judge, the judging workspace
  (`isReviewerOnly`, [Permissions](PERMISSIONS.md)).

### Never a proposal you're on

A viewer is a speaker on a proposal when they sent it signed in, it was sent
to their account's email address, or it names that address as a co-speaker
(`isSpeakerOnProposal` in `lib/proposalReview.ts`; any letter case; the
address counts whether or not it is verified, since this rule only ever
hides). Reviewers never see such a proposal: it is left out of the list, the
counts, "next to review" and the filters, and its page and every write answer
exactly like a missing proposal. Organisers see it with "You're a speaker on
this proposal" and can't review it. Speakers choose their co-speakers'
addresses, so a speaker could hide a proposal from one reviewer by naming
them; that costs the proposal a review and gives nobody access, and
organisers see the review count.

The rule is checked again whenever organisers read reviews: if a reviewer
becomes a speaker on a proposal after reviewing it (a speaker can edit
co-speakers while it is submitted), their review is marked "Not counted:
this reviewer is now a speaker on this proposal" and left out of the
average, the counts and the score sort (`reviewerIsNowSpeaker` and
`summariseReviews` in `lib/proposalReview.ts`). The reviewer then answers
like any speaker on it, so the review can no longer be changed or removed.

### Anonymous review

With **Anonymous review** on, reviewers get no speaker names in the list,
the proposal page or the search (which then matches titles only). Organisers
still see the names. What speakers write in their abstract, notes or answers
is shown as written.

### Writing a review

`saveProposalReview` takes a score from 1 to 5, an optional recommendation
(accept, maybe, reject) and a comment up to 2000 characters, the same limits
as the CHECKs. It locks the proposal row (`SELECT … FOR UPDATE`), checks the
proposal belongs to this event's call, the speaker-on rule and the status,
then creates or updates the one review per reviewer
(`(proposalId, reviewerUserId)` is unique). Reviews are written and changed
only while the proposal is `SUBMITTED`; a withdrawal updates the same row, so
a review and a withdrawal never pass each other, and decisions (part 3)
freeze the reviews. `deleteProposalReview` removes the viewer's own review
under the same lock. The Server Actions (`app/actions/proposal-reviews.ts`)
add the per-user `action` rate limit. Audit rows
(`PROPOSAL_REVIEW_SAVED` with `created`, `PROPOSAL_REVIEW_DELETED`) carry the
event and proposal ids only, never the score or the comment.

### The list

Filters live in the URL (`parseReviewListFilters`; unknown values fall back
to defaults): search (titles, and the submitter's and co-speakers' names
for viewers who may see them), review state (**Not reviewed by me**: submitted, not reviewed by you
and not your own; **Reviewed by me**; **No reviews yet**, organisers only),
status, format, level, and sort (newest, oldest, **Highest score**: the
average for organisers and your own score for reviewers, **Fewest reviews**,
organisers only). The list reads up to 5,000 matching proposals, sorts them
in memory and shows 50 a page; past that it says so and points to the CSV.
A proposal page links to the next proposal you can still review, oldest
first.

### The CSV

`GET /api/exports/events/{id}/proposals` with the list's filters: one row per
proposal (oldest first, streamed in batches of 200) with id, title, status,
format and length, level, sent time (UTC), speaker name and email,
co-speakers with emails, number of reviews, average, accept/maybe/reject
counts, reviews not counted (the reviewer is now a speaker on the
proposal), abstract, notes for reviewers, every review comment as
"Reviewer (score, recommendation): comment" (a review not counted is marked
in the brackets), and one column per question.
Call organisers who also hold `exports.attendees` only; everyone else, and
every malformed request, gets the same empty, `no-store` 404. Cells are
neutralised against spreadsheet formulas. Audited as
`SPEAKER_PROPOSALS_EXPORTED` with the row count and the filter names, never
the search text.

## The `REVIEW_PROPOSALS` grant

An `EventPermission` value added by part 1 and assignable since part 2.
It is isolated like `JUDGE`: it opens the review pages and satisfies no
other check, it is never an organiser grant, and the mobile API drops it
from its grants. `events.manage` covers it. `RESERVED_EVENT_GRANTS` in
`lib/permissionCatalogue.ts` is now empty. Rollback note in
[Production release](PRODUCTION_RELEASE.md).
