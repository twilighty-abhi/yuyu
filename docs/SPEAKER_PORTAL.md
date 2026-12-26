# Speaker portal

[Documentation index](README.md) · [Features](FEATURES.md#speaker-portal) · [Permissions](PERMISSIONS.md) · [Security](SECURITY.md)

Roadmap 2027 item 4.5 (`feat/speaker-portal`): a private portal for each
programme speaker. Speakers update their profile (live or after approval),
confirm each session's room and time, upload slides that become session
resources, answer the organisers' private questions and pick up their share
kit. Organisers follow each speaker's progress, and confirmed speakers get a
ticket outside capacity, like crew (open question 5: recommended option
accepted by the owner, 2026-12-25).

The user guide is the help article `event-page/speaker-portal`.

## Who uses it

- **Organisers** with the new event grant `MANAGE_SPEAKERS` (organisation
  owners and admins, and custom roles with `events.manage`, hold it through
  their role) work in **Event page → Speakers**
  (`/dashboard/:orgSlug/event/:eventId?tab=page&sub=speakers`). Speakers are
  still added, edited and published in **Page & programme** (`EDIT_DETAILS`)
  and placed in sessions in the schedule (`PUBLISH_AND_SCHEDULE`), as before.
  `MANAGE_SPEAKERS` is one-off-event only and web-only, like
  `MANAGE_SPONSORS`.
- **Speakers** are programme speakers (`EventSpeaker`), not accounts. Their
  portal link is their credential. A signed-in user whose **verified**
  address is the speaker's private address also reaches the portal from
  **Account → Speaking**, but only while the speaker's link is on.

An organisation that never invites a speaker sees no change: the sub-tab
shows the settings, an empty question list and its speakers, nothing is
emailed, no public route answers, and nobody's account shows a Speaking tab.

## Data

Migration `20270209110000_speaker_portal` (additive).

| Model / column | Holds |
| --- | --- |
| `EventSpeaker.email` | The speaker's private address, lower case (CHECK `EventSpeaker_email_lower`, 3 to 254 characters). Set by an organiser, or from the proposal when a speaker confirms an accepted talk (`createDraftSpeaker`, `lib/core/proposalDecisions.ts`). Never on a public page, in a webhook, in the machine API or in MCP. Indexed for Account → Speaking |
| `EventSpeaker.portalTokenHash` | Hex SHA-256 of the portal link (CHECK `EventSpeaker_portal_token_hash_shape`, unique). Null until the first invitation and after access is turned off |
| `EventSpeaker.invitedAt`, `lastOpenedAt` | When the latest link was sent and when the portal was last opened (recorded at most once an hour) |
| `EventSessionSpeaker.confirmedAt` | When the speaker confirmed that session. Kept when an organiser saves the session with the speaker still on it and the same start, end and track (room); cleared when the save moves the session, so the speaker confirms the new room and time. A live delay (`delayMinutes`) keeps it |
| `EventSpeakerRevision` | A proposed profile change (name, headline, organisation, sanitised bio, links, and `photoUrl` only when a new photo was sent). `status` `PENDING`, `APPROVED` or `REJECTED` (new enum type `SpeakerRevisionStatus`); CHECK `EventSpeakerRevision_review_shape`: reviewed exactly when not pending. Partial unique index `EventSpeakerRevision_one_pending`: one pending change per speaker. Reviewer `ON DELETE SET NULL` |
| `EventSpeakerQuestion` | The event's private questions, with the same columns and `settings` shape as `EventRegistrationField` (at most 20 per event, counted under the `Event` row lock) |
| `EventSpeakerAnswer` | One speaker's answer to one question (unique per speaker and question), stored like registration answers |
| `EventResource.speakerId`, `fileName`, `fileSize` | Slides: a session resource (`eventSessionId` set, `eventId` null, so it never appears in the event page's own resource list) whose `assetKey` is a private PDF key. CHECK `EventResource_speaker_slides_shape`: a speaker resource always has its session, key, name and a size of 1 byte to 25 MB; other resources carry none of these. Unique `(eventSessionId, speakerId)`: one slides file per speaker and session |
| `EventPage.speakerEditsLive` | Profile changes go live at once (true) or wait for approval (false, the default) |
| `EventPage.speakerTickets` | A speaker who confirms a session gets a ticket (true, the default) |
| `RSVP.speakerId` | Marks a speaker ticket (`ON DELETE CASCADE`, indexed). CHECK `RSVP_speaker_ticket_shape`: a one-off event registration that is `CONFIRMED`, not crew, not a staff pass, not in a team, not a pass, walk-in or child, with the key `speaker:<speakerId>` (or `removed:<id>` once anonymised); CHECK `RSVP_speaker_key`: only such a registration uses a `speaker:` key |

Everything cascades with its speaker, session or event. **Page &
programme** refuses to delete a speaker that still holds a ticket (checked
under the speaker row lock), so tickets are only ever removed in Event page
→ Speakers. Deleting a speaker or a session releases its slides and pending
photos at once; taking a speaker off a session in the schedule deletes their
slides for it.

### Personal data

Registered in `lib/personalData/registry.ts` ([Personal data](PERSONAL_DATA.md)):

- `EventSpeaker` stays organiser content not linked to an account. The new
  fields (address, link digest, invitation and opening times) are listed;
  the personal export leaves the speaker out (the portal shows the speaker
  their own profile, sessions, slides and answers), and account deletion does
  not touch it: Account → Speaking only matches the verified address while
  the link is on, which is not ownership. Organisers remove a speaker.
- `EventSpeakerRevision`: personal (the speaker's proposed profile and the
  reviewer's note). Not exported; the reviewer link is set null on account
  deletion; deleted with the speaker or event.
- `EventSpeakerAnswer`: personal (travel, AV, dietary needs). Seen only by
  `MANAGE_SPEAKERS` organisers on the speaker's card. Not exported (not
  linked to an account); deleted with the speaker, the question or the event.
- `EventSpeakerQuestion` and `EventResource` (slides are conference
  material) are not personal.
- A speaker ticket is an ordinary `RSVP` holding the speaker's name and
  address: it follows the registration rules (anonymised by a retention
  policy, where the key becomes `removed:<id>`; found by a guest data request
  to `/my-data` for that address, where it is "the organisers' to remove"
  until the event ends; its address reaches a machine API client only with
  the owner-granted `participants:contact:read` scope, like every
  registration's).

## Portal links

- `inviteSpeakerForUser` (`lib/core/speakerPortal.ts`) needs the speaker's
  address and an open portal, creates 32 random bytes in base64url (43
  characters), stores the SHA-256 digest, sets `invitedAt` and queues one
  `speaker-portal-invite` email, in one transaction under the speaker row
  lock (and only while the address is still the one the page showed). **Send
  new link** is the same action: every invitation retires the previous link.
  **Turn off link** clears the digest. Changing the address clears the digest
  and the invitation and opening times.
- `/speaker/:token` checks the token's shape before any lookup, finds the
  speaker by digest, and needs the portal to be open: links work until
  `SPEAKER_PORTAL_DAYS_AFTER_EVENT` (30) days after the event ends, whatever
  the event's status, so speakers can add slides afterwards. Every other case
  is a plain 404.
- The page is `force-dynamic`, `noindex`, `Referrer-Policy: no-referrer`
  (`next.config.ts`) and `private, no-store` (`proxy.ts`, which also covers
  `/account/speaking/:speakerId`); `robots.txt` disallows `/speaker/`;
  `speaker` is a reserved organisation slug.
- The raw token appears only in the queued email. It is never logged,
  audited, put in a webhook or shown in an error; audit metadata holds ids,
  flags and counts only. The dashboard never receives the digest
  (`lib/eventDashboard/speakerPortal.ts`; the event dashboard context omits
  `email` and `portalTokenHash`).

## Account → Speaking

`listSpeakingForUser` and `speakerForCredential` (`lib/core/speakerPortalPublic.ts`)
match `EventSpeaker.email` against the signed-in user's address only when it
is verified, and only speakers whose link is on (`portalTokenHash` not
null) on an event whose portal is open. The **Speaking** tab appears in the
account area only when there is at least one; `/account/speaking/:speakerId`
renders the same portal, and every portal action re-checks the match. An
unverified address, another person's speaker id, or a link that was turned
off is a plain 404.

## What a speaker sees and does

Only their own speaker on one event: their profile, their sessions (with
day, time and room or track, published or not), their slides, the event's
private questions with their own answers, whether they hold a ticket (never
the ticket link, which is only in its email) and their share kit once it can
be served. Never other speakers, guests or anything else from the dashboard.

- **Profile.** Name, headline, organisation, bio (rich text, sanitised by
  `sanitizeRichText`), website, LinkedIn and X (`http(s)` only), and
  optionally a new photo (PNG, JPEG, WebP or GIF up to 5 MB, through the
  normal image pipeline: decoded, cropped to a square, metadata stripped and
  re-encoded to WebP under the organisation's `event-speakers` uploads). With
  `speakerEditsLive` the speaker row changes now (any waiting change is
  discarded); otherwise a pending revision is saved and replaces an earlier
  one under the speaker row lock, so an organiser never approves content they
  did not see. The slug never changes from the portal, so the speaker's page
  address stays the same.
- **Confirm a session.** `confirmSpeakerSession` locks the speaker row,
  checks the session is the speaker's on this event and the event has not
  ended or been cancelled, and sets `confirmedAt`. A new confirmation also
  issues the speaker ticket (below) when the event's setting is on.
- **Slides.** A PDF of up to 25 MB per session. The browser sends it in
  parts of at most 4 MB (`uploadSlidesChunk`), each a Server Action under the
  6 MB limit, stored privately as `organisations/<id>/speaker-slides/<uploadId>.part<n>`;
  the first part must start with `%PDF-`. `finishSlidesUpload` reads the
  parts back, refuses a missing part or a total over 25 MB, checks the joined
  bytes again, stores them as `organisations/<id>/speaker-slides/<uuid>`
  (`application/pdf`) and upserts the session resource under the speaker row
  lock; the parts and any replaced file are deleted once it commits. New
  slides start hidden (`DRAFT`); replacing shown slides keeps them shown only
  when edits go live at once. Parts of an upload that never finishes are
  never referenced, so the hourly orphan sweep removes them a day later. The
  speaker can remove their slides.
- **Questions.** The event's private questions with the registration form's
  question fields; `saveSpeakerAnswers` validates them like registration
  answers (`validateAndNormalizeAnswers`) under the `Event` row in share
  mode, so a question being changed or removed never crosses a save, and
  replaces the speaker's earlier answers.
- **Share kit.** The speaker's kit from [share kits](FEATURES.md#share-kits)
  once the speaker is published and the event's kits are on.

Portal actions are Server Actions (same-origin only) and rate limited. Most
use `action`, per client address and per link or account. A photo or a
slides part uses `speakerPortalUpload` per link (or per signed-in person)
plus, for links only, the much wider `speakerPortalUploadIp` per client
address, so speakers behind one venue or company network do not share one
small budget (a 25 MB slides file is seven parts). They are audited without a user: `SPEAKER_PROFILE_CHANGE_SUBMITTED`
or `SPEAKER_PROFILE_UPDATED`, `SPEAKER_SESSION_CONFIRMED`,
`SPEAKER_ANSWERS_SAVED` (count only), `SPEAKER_SLIDES_UPLOADED`,
`SPEAKER_SLIDES_REMOVED`.

## What organisers do

Every action resolves the event inside the organisation named by the slug,
needs `MANAGE_SPEAKERS`, matches records through that event, and is audited:

| Action | Audit |
| --- | --- |
| Set or clear a speaker's private address (refused while they hold a ticket) | `SPEAKER_EMAIL_SET` (`cleared`) |
| Invite or send a new link; turn a link off | `SPEAKER_PORTAL_INVITED` (`reissued`), `SPEAKER_PORTAL_ACCESS_TURNED_OFF` |
| Choose whether edits go live at once and whether confirmations send tickets | `SPEAKER_PORTAL_SETTINGS_SAVED` (`editsLive`, `tickets`) |
| Approve or decline a profile change (optional note) | `SPEAKER_PROFILE_CHANGE_APPROVED`, `SPEAKER_PROFILE_CHANGE_DECLINED` |
| Add, change, reorder or remove a private question | `SPEAKER_QUESTION_SAVED` (`created`), `SPEAKER_QUESTION_DELETED` |
| Show slides on the session page, or hide them | `SPEAKER_SLIDES_VISIBILITY_SET` (`visible`) |
| Send a speaker ticket now; remove a ticket | `SPEAKER_TICKET_ISSUED` (`byOrganiser`), `SPEAKER_TICKET_REMOVED` (`checkedIn`) |
| Email the share kit to the speaker | `SPEAKER_SHARE_KIT_EMAILED` |

Approval is a compare-and-set from `PENDING` under the speaker row lock, so
two organisers approving at once apply it once. Approving copies the profile,
and the photo when one was sent, onto `EventSpeaker`; the old photo is
released if nothing else uses it. Declining discards a new photo.

Each speaker's card shows their progress: **Invited**, **Opened**,
**Profile complete** (name, headline, bio and photo), **Slides uploaded** and
**Confirmed**, the last two counted per session (`speakerProgressSteps`,
`lib/speakerPortal.ts`), plus their sessions with confirmation and slides,
their answers and their ticket.

Slides are downloaded from `GET /api/events/:eventId/speaker-slides/:resourceId`:
session plus `MANAGE_SPEAKERS` on that event, the resource must be a speaker
resource of one of its sessions, and every refusal is the same empty 404.

## Session resources

`GET /api/session-resources/:resourceId` serves slides an organiser chose to
show, on a published session of an event whose page the visitor may see (the
event page's own rule, `resolvePublicEventAccess`, invite-only events
included); everything else is the same empty 404. The session page
(`/:orgSlug/:eventSlug/sessions/:sessionSlug`) lists published resources:
slides as a download, other resources as an outside link (`http(s)` only).
Both slides routes answer with an attachment, `Content-Type: application/pdf`,
`Content-Security-Policy: sandbox; default-src 'none'`,
`X-Content-Type-Options: nosniff`, `no-store` and `no-referrer`.
`/api/uploads` never serves these keys. Each public download reads the whole
file, so the public route has its own `slidesDownload` bucket (30 a minute per
client address, checked before any read; 429 with `Retry-After`). It stays
`no-store` rather than cached, because an organiser may hide slides at any
time.

## Speaker tickets

- `issueSpeakerTicket` (`lib/core/speakerTickets.ts`) runs under the speaker
  row lock: it needs the speaker's address and an event that has not ended or
  been cancelled, finds any ticket the speaker already holds, and otherwise
  creates a `CONFIRMED` registration with `speakerId`, the key
  `speaker:<speakerId>` and the speaker's name and address, and queues the
  usual `rsvp-confirmation` email, all in the caller's transaction (inside a
  savepoint, so a concurrent create's unique violation leaves it usable).
  Webhooks get `registration.created`.
- It runs when a speaker newly confirms a session and the event's
  **Give confirmed speakers a ticket** is on, or when an organiser presses
  **Send ticket** (whatever the setting). Tapping Confirm again on a
  confirmed session sends nothing, so a ticket an organiser removed is not
  re-sent by accident.
- **Outside capacity.** `takesCapacity` (`lib/registrationKinds.ts`) is
  `{ isCrew: false, sponsorId: null, speakerId: null }`, so every capacity
  count, the waitlist and walk-in places leave speaker tickets out, like crew
  and staff passes. They still count in headcounts and check in like any
  ticket. The organisation audience mix gives them their own **Speaker
  tickets** bar (only when there are some).
- **No enumeration, no collision.** The key never equals a guest or account
  key: a speaker who also registered keeps both, and wherever Yuyu looks a
  person up by email their own registration answers first.
- **The guest flows refuse a speaker ticket** like a crew ticket or staff
  pass (`isIssuedTicket`): no self-cancel (ticket page, account, mobile API,
  `/my-data`), no organiser edit or remove in Guests · People ("Manage it from
  Event page → Speakers"), no team, project or attendance question. The
  ticket page and Guests · People show a **Speaker** chip.
- **Removing.** Organisers remove a ticket at any time, check-in included
  (`registration.status_changed`, `CANCELLED`). The speaker's address can't
  change while they hold one (the ticket went to it).
- The email is worded for a speaker (template kind `speaker-ticket`,
  required `ticketUrl`, Standard and Short presets): no new outbox kind, and
  `rsvp-confirmation` stays `essential`. It answers what the speaker just
  did, or what an organiser pressed, so it is not an automatic bulk send.

## Email

| Outbox kind | Template kind | Sent | Re-checked at delivery |
| --- | --- | --- | --- |
| `speaker-portal-invite` | `speaker-portal-invite` (required `portalUrl`, a private link) | When an organiser presses **Invite to portal** or **Send new link** | The speaker still holds that exact link, at the same address, and the portal is open; otherwise dropped. It carries a capability, so it is deleted after delivery and on a final failure |
| `speaker-share-kit` | `speaker-share-kit` (required `kitLink`) | When an organiser presses **Email share kit** | The kit can still be served and the speaker's address is unchanged; public links only |

Both are `essential` ([Email preferences](EMAIL_PREFERENCES.md)): business
mail an organiser sends to one named speaker, so no unsubscribe link (as for
the sponsor portal). Both are in `OUTBOX_KINDS_ADDED_AFTER_1_1`. Organisations
design all three speaker emails under **Settings → Email templates →
Speakers**; the Standard presets keep the built-in wording.

## Mobile and machine APIs

`MANAGE_SPEAKERS` is web-only: the mobile API leaves it out of `GET /me`
collaborations and a grant made only of web-only permissions opens no
organiser route. The mobile contract is unchanged. A speaker ticket appears
in the mobile guest list and check-in like any confirmed ticket; the mobile
API cancels and edits through the same `lib/core/*` functions, so it refuses
a speaker ticket too. The machine API and MCP programme reads select speaker
fields explicitly and never return `EventSpeaker.email` or the link. A
speaker ticket is a registration: registration reads list it like any
other, and its address only with the `participants:contact:read` scope.

## Storage clean-up

`EventSpeakerRevision.photoUrl` and `EventResource.assetKey` are listed in
`lib/uploadCleanup.ts`, so a pending photo or shown slides are never swept,
and a replaced, declined or removed one is deleted once nothing references
it. Slides keys and their parts are private keys (`isPrivateSpeakerSlidesKey`,
`lib/storage/index.ts`). An organisation's deletion removes every object
under its prefix.
