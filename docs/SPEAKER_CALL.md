# Call for speakers

[Documentation index](README.md) · [Features](FEATURES.md) · [Roadmap 2027](ROADMAP_2027.md#44-call-for-speakers--xl)

Roadmap item 4.4, complete. An event's organisers collect talk proposals on
a public page; speakers send them signed in or with just an email address,
get a receipt, and edit or withdraw their proposal while the call is open.
Part 1 covers the call, the public form and the receipt; part 2 adds review
(scores, comments, filters, CSV; see [Reviewing proposals](#reviewing-proposals));
part 3 adds decisions (accepted, waitlisted and not selected emails sent
with **Send decisions**), the speaker's confirmation and the schedule's
**Unscheduled** tray (see [Decisions](#decisions)).

The feature is opt-in per event. An event without a call shows nothing new
anywhere.

## Who does what

| Action | Who |
| --- | --- |
| Start, set up, open, close and reopen the call; formats; questions | Owners and admins, and members whose custom role holds `events.manage` (`speakerCallOrganiser` in `lib/core/speakerCalls.ts`). No co-organiser grant reaches it. |
| See a draft call page (preview) | People who can preview the event page (`resolvePublicEventAccess`) |
| Send a proposal | Anyone who can see the event page, while the call is open |
| Edit or withdraw a proposal | Whoever holds its manage link, or the signed-in speaker (their own proposals and ones sent signed out to their verified address) |
| Review proposals (score, recommendation, private comment) | Owners, admins and `events.manage` roles, and co-organisers with the `REVIEW_PROPOSALS` grant (`resolveProposalReviewer` in `lib/core/proposalReviews.ts`); nobody reviews a proposal they are a speaker on |
| See every review, the averages and withdrawn proposals | Owners, admins and `events.manage` roles |
| Download the proposals CSV | Owners, admins and `events.manage` roles who also hold `exports.attendees` |
| Set a decision, press **Send decisions** | Owners, admins and `events.manage` roles (`lib/core/proposalDecisions.ts`); never on a proposal they are a speaker on |
| Confirm or decline an acceptance | Whoever holds the proposal's manage link or acceptance link, or the signed-in speaker (as for edits) |
| Place an accepted proposal in the schedule (**Unscheduled** tray) | Owners, admins and `events.manage` roles |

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
  one sent by email, and `eventSpeakerId`/`eventSessionId`: the programme
  speaker and session it became. Part 3 (migration
  `20270209060000_proposal_decisions`) adds `decision` (the organisers'
  unsent decision: `ProposalDecision` `ACCEPTED`, `WAITLISTED` or
  `REJECTED`), `decisionSentAt`, `respondedAt` and `responseTokenHash` (the
  acceptance link's SHA-256 digest; CHECK
  `SpeakerProposal_response_token_hash_shape`). CHECK
  `SpeakerProposal_decision_pending_only` allows a `decision` only while the
  status is `SUBMITTED` or `WAITLISTED`.
- `ProposalSpeaker` (up to four co-speakers: name, optional email, never
  emailed in part 1), `ProposalAnswer`, and `ProposalReview` (one per
  reviewer and proposal: score 1 to 5, optional recommendation, private
  comment up to 2000 characters; part 2 needs no schema change).

CHECK constraints hold every limit the Zod schemas in `lib/speakerCall.ts`
apply first. `status` is what the speaker has been told: `SUBMITTED` and
`WITHDRAWN` (the speaker), `ACCEPTED`, `WAITLISTED` and `REJECTED` (**Send
decisions**), `CONFIRMED` and `DECLINED` (the speaker's answer). `DRAFT` is
unused.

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

Requests are rate limited per client address and per mailbox
(`proposalSubmit`, 20 an hour; `lib/mailboxKey.ts`); edits and withdrawals per link or account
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
sent signed in, and ones sent signed out to their verified email address (an
unverified address finds nothing). That is also the way back for a speaker who
lost their link: sign in with the same, verified address. A proposal sent
signed in belongs to that account alone: another account that later verifies
the same address never sees, edits, withdraws or answers it, and neither its
export nor its deletion includes it.

## Personal data

Registered in `lib/personalData/registry.ts` (see
[Personal data](PERSONAL_DATA.md)):

- The personal export has a `speakerProposals` section: proposals sent
  signed in, or signed out to the verified address, with co-speakers, answers, the
  status the speaker was told, `decisionSentAt` and `respondedAt`. Never the
  link digests, an unsent `decision` (the organisers' working note, like a
  review) or reviews.
- Account deletion deletes the same proposals the export includes: those
  sent signed in and those sent signed out to the account's verified
  address (with their co-speakers, answers and reviews). While the address
  is unverified only proposals sent signed in are matched. A programme
  speaker or session created from a proposal (a confirmation, a placement
  in the schedule, or by hand) is organiser content and stays, even while
  still a draft; the proposal's links to it are removed with the proposal.
  Organisers edit or remove it like any speaker (`EventSpeaker` in the
  registry).
- Reviews are deleted with the reviewer's account. They are the
  organisation's review records, so neither the reviewer's nor the speaker's
  personal export includes them (`ProposalReview` in the registry). A
  reviewer whose grant is removed loses access at once; the reviews they
  wrote stay for the organisers.
- Everything else lives as long as the event (organisation retention
  policies add their scope later).

Audit rows (`SPEAKER_CALL_*`, `SPEAKER_PROPOSAL_SUBMITTED`/`UPDATED`/
`WITHDRAWN`, and part 3's `SPEAKER_PROPOSAL_DECISION_SET`, `_DECISIONS_SENT`,
`_CONFIRMED`, `_DECLINED` and `_SCHEDULED`) carry ids, decisions, counts and
"account" or "email"/"link" only: never a token, an address or the text.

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
a review and a withdrawal never pass each other, and a sent decision
freezes the reviews (an unsent one doesn't: see [Decisions](#decisions)). `deleteProposalReview` removes the viewer's own review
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

## Decisions

Part 3. Organisers decide in two steps, so nothing reaches a speaker by
accident and a whole round of decisions goes out together (roadmap rule 6:
mail to an audience only when an organiser presses a button).

### Setting a decision

On a proposal's page, call organisers choose **Accept**, **Waitlist**,
**Reject** or **No decision** under **Decision** and save
(`setProposalDecision`). That sets the private `decision` column only:
the speaker's page, their personal export, the reviewers' list and the
review form still show **Submitted**, and reviews stay open. The list shows
"Accepted, not sent" next to the status for organisers only.

Which decisions are possible depends on what the speaker has been told
(`canSetDecision` in `lib/proposalDecisions.ts`, held again by the
`SpeakerProposal_decision_pending_only` CHECK):

| Status | Decisions |
| --- | --- |
| `SUBMITTED` | Accept, waitlist, reject, or none |
| `WAITLISTED` (sent) | Accept or reject, or keep waitlisted |
| `ACCEPTED`, `REJECTED` (sent), `CONFIRMED`, `DECLINED`, `WITHDRAWN` | None: a sent acceptance or rejection is final |

Nobody decides on a proposal they are a speaker on (the review rule:
account, submitter address or co-speaker address); another organiser does.
A speaker who withdraws a proposal with an unsent decision withdraws it as
usual; the decision is cleared in the same update.

The decision locks the `SpeakerCall` row, then the proposal row, like
submissions and withdrawals, so it never crosses a withdrawal or a send.

### Send decisions

The proposal list shows organisers a **Decisions** panel: what is ready to
send (accepted, waitlisted, not selected), how many submitted proposals have
no decision, what was sent so far, and a link to the email templates.
**Send decisions** asks for confirmation, then `sendProposalDecisions`, in
one transaction under the call lock:

1. reads every proposal with a pending decision, and refuses when they
   differ in any way from what the organiser saw on the page: the panel
   carries a fingerprint (`pendingDigest`, SHA-256 of the sorted
   `id:decision` pairs) and the server recomputes it under the lock, so a
   decision another organiser added, cleared or flipped meanwhile is never
   sent unseen, even when the total stays the same;
2. sets each status to its decision, clears `decision` and stamps
   `decisionSentAt`;
3. for an acceptance of a proposal sent without signing in, creates a fresh
   256-bit response token, stores only its SHA-256 digest in
   `responseTokenHash`, and puts the raw value in the queued email only;
4. queues one email per proposal (`proposal-accepted`,
   `proposal-waitlisted`, `proposal-rejected`).

Two organisers pressing at once send once: the second finds nothing left to
send. Audited as `SPEAKER_PROPOSAL_DECISIONS_SENT` with the counts.

### The emails

All three are `essential` mail (they answer the person's own proposal; no
unsubscribe), listed in `OUTBOX_KINDS_ADDED_AFTER_1_1`, and not bulk kinds
(bulk kinds are opt-out-able by rule). Each is an organisation email
template under **Settings → Email templates → Call for speakers**
(**Proposal accepted**, **Proposal waitlisted**, **Proposal not selected**)
with Standard, Friendly and Short presets; the Standard preset keeps
Yuyu's wording. Values: `event`, `proposalTitle`, `formatName`,
`eventUrl`, and for the acceptance `respondUrl` (required, a private link
value) and `privateLink`.

The acceptance's button goes to `/proposal/{token}` with the response
token when the proposal was sent without signing in, and to the call page
(where **Your proposals** shows the answer buttons) when it was sent signed
in. At delivery (`lib/proposalDecisionMail.ts`) the worker drops a message
that is no longer true: the proposal is gone, its status is no longer the
decision the email announces (a waitlisted speaker accepted before the
waitlist email went, an accepted speaker who already answered), or the
response digest no longer matches. An acceptance carrying a link is removed
from the outbox once delivered or failed for good, like the receipt.

## The speaker's answer

An accepted speaker sees "The organisers accepted this proposal" with
**Confirm I'll speak** and **I can't speak** on their proposal: through the
acceptance link, their original manage link (both open `/proposal/{token}`;
`loadProposalByManageToken` matches either digest) or, signed in, under
**Your proposals** on the call page. The answer is open while the status is
`ACCEPTED` and the event hasn't ended (`canRespondToProposal`), and is rate
limited per link or account (`proposalManage`).

`respondToProposal` locks the call and the proposal, then:

- **Confirm**: creates a draft `EventSpeaker` for the event (the
  submitter's name, a unique slug, hidden until an organiser completes and
  publishes it), links it as `eventSpeakerId`, adds it to the proposal's
  session if it was already placed, and sets `CONFIRMED` and `respondedAt`.
  When the same submitter (the same account or the same email address)
  already confirmed another proposal in this call, the existing speaker is
  reused instead, so a person with several accepted talks (a call with
  **Proposals per person** above 1) is one speaker on the programme with
  several sessions.
- **Decline**: sets `DECLINED` and `respondedAt`. Nothing else changes; a
  session already placed stays for the organisers to remove.

A second answer is refused ("You already answered"), so two clicks or two
links create one speaker. Co-speakers are not turned into programme
speakers; organisers add them by hand. The speaker portal (roadmap 4.5) will
take over from the confirmation page when it ships.

## Placing accepted talks

The schedule editor (`/dashboard/{org}/event/{id}/schedule`) shows call
organisers an **Unscheduled** tray above the tracks when the event has a
call: accepted and confirmed proposals without a session, with the speaker
names, format and whether the speaker confirmed. **Place in schedule**
asks for a track, a start and an end (prefilled with the event's start and
the format's length, 30 minutes without one). `scheduleProposal` locks the
call and the proposal, checks the proposal is still unplaced and accepted
or confirmed and the track is this event's, then creates a **draft**
session: the proposal's title, its abstract as escaped paragraphs (never
the notes for reviewers or the answers), the format name as the type, and
the confirmed speaker attached. Overlaps in the track are allowed and
reported, as in the session editor. Deleting the session puts the proposal
back in the tray. Placing is audited as `SPEAKER_PROPOSAL_SCHEDULED`.

A co-organiser with only **Publish & schedule** edits the schedule as before
but doesn't see the tray: proposals belong to the call's organisers.
