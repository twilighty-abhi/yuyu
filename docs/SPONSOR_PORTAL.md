# Sponsor portal

[Documentation index](README.md) · [Features](FEATURES.md#sponsor-portal) · [Permissions](PERMISSIONS.md) · [Security](SECURITY.md)

Roadmap 2027 item 6.2, part 1 (`feat/sponsor-portal`): sponsor contacts with a
private portal link, profile changes that wait for approval, an organiser
checklist of deliverables, and emailing a sponsor's share kit. Part 2
(`feat/sponsor-staff`): [staff passes](#staff-passes), booth staff a sponsor
names who get confirmed tickets outside capacity. Lead capture and the
sponsor report are later parts (`feat/sponsor-leads`, `feat/sponsor-report`).
The portal never takes money: it tracks deliverables, never payments or
invoices.

The user guide is the help article `event-page/sponsor-portal`.

## Who uses it

- **Organisers** with the new event grant `MANAGE_SPONSORS` (organisation
  owners and admins hold it through their role) work in **Event page →
  Sponsors** (`/dashboard/:orgSlug/event/:eventId?tab=page&sub=sponsors`).
  Sponsors themselves are still added, edited and published in **Page &
  programme** with **Edit details**, as before.
- **Sponsor contacts** are people at a sponsor whom an organiser adds by name
  and email. They are not accounts and never sign in: their portal link is
  their only credential.

An organisation that never adds a contact sees no change: the sub-tab shows
an empty checklist, nothing is emailed, and no public route answers.

## Data

| Model | Holds |
| --- | --- |
| `EventSponsorContact` | `sponsorId`, `name`, `email` (lower case, CHECK), `portalTokenHash` (hex SHA-256, CHECK; null until invited and after access is turned off; unique), `invitedAt`, `lastOpenedAt`. Unique `(sponsorId, email)`; at most 10 per sponsor, counted under the `EventSponsor` row lock |
| `EventSponsorRevision` | A proposed profile change: `description`, `websiteUrl`, and `logoUrl` only when a new logo was sent (null means "keep the logo"). `status` is `PENDING`, `APPROVED` or `REJECTED`; `reviewedAt`/`reviewedByUserId`/`reviewNote` are set on review (CHECK: reviewed exactly when not pending). The partial unique index `EventSponsorRevision_one_pending` allows one pending change per sponsor |
| `EventSponsorDeliverable` | One checklist item per event: `title`, `description`, `dueOn` (a `DATE` in the event's time zone), `requiresFile`, `tiers` (empty means every sponsor), `sortOrder`. At most 30 per event, counted under the `Event` row lock |
| `EventSponsor.staffPassLimit` | How many [staff passes](#staff-passes) the sponsor may name: 0 (the default, none) to 100 (CHECK `EventSponsor_staff_pass_limit_range`) |
| `RSVP.sponsorId` | Marks a registration as one of the sponsor's staff passes (`ON DELETE CASCADE`, indexed). CHECK `RSVP_sponsor_staff_shape`: a one-off event registration that is `CONFIRMED`, not crew, not in a team, not a pass, walk-in or child, with the key `sponsor:<sponsorId>:<email>` (or `removed:<id>` once anonymised); CHECK `RSVP_sponsor_key`: only such a registration uses a `sponsor:` key |
| `EventSponsorDeliverableSubmission` | One sponsor's progress on one item (unique `(deliverableId, sponsorId)`): `status` `SUBMITTED`, `ACCEPTED` or `CHANGES_REQUESTED`, the sponsor's `note`, an optional private file (`fileKey`, `fileName`, `fileType`, `fileSize`, all or none, at most 5 MB, CHECK), who sent it and when, and the organiser's review |

Everything cascades with its sponsor or event. Contacts that sent a change or
a file are referenced `ON DELETE SET NULL`, as are reviewing users. Staff
passes cascade with their sponsor too, but **Page & programme** refuses to
delete a sponsor that still has staff passes (checked under the sponsor row
lock), so tickets are only ever removed in Event page → Sponsors.

Personal data (`docs/PERSONAL_DATA.md`): contacts are personal (name, email,
link digest, invitation and opening times); they are not linked to an
account, so the personal export leaves them out and account deletion does not
touch them; the organiser removes a contact, and it goes with its sponsor or
event. Revisions and submissions record the sending contact and the reviewing
organiser (`set null` on account deletion); their content is sponsor
material, not account data. Staff passes are ordinary registrations (`RSVP`)
holding the person's name and email: they follow the registration rules of
the registry (anonymised with the event's guests by a retention policy;
`sponsorId` itself is not personal). They are guest registrations without an
account, so the personal export and account deletion reach them only as
other guest registrations.

## Portal links

- `inviteSponsorContactForUser` (`lib/core/sponsorPortal.ts`) creates 32
  random bytes in base64url (43 characters), stores the SHA-256 digest, sets
  `invitedAt` and queues one `sponsor-portal-invite` email to the contact, in
  one transaction. **Send new link** is the same action: every invitation
  retires the previous link. **Turn off link** clears the digest. Removing a
  contact deletes the row, and with it the link.
- `/sponsor/:token` checks the token's shape before any lookup, finds the
  contact by digest, and needs the portal to be open: links work until
  `SPONSOR_PORTAL_DAYS_AFTER_EVENT` (90) days after the event ends, whatever
  the event's status. Every other case is a plain 404.
- The page is `force-dynamic`, `noindex`, `Referrer-Policy: no-referrer`
  (`next.config.ts`) and `private, no-store` (`proxy.ts`); `robots.txt`
  disallows `/sponsor/`; `sponsor` is a reserved organisation slug.
- Opening the page records `lastOpenedAt`, at most once an hour. Organisers
  see each contact as **Not invited**, **Invited**, **Opened the portal** or
  **Link turned off**; the dashboard never selects the digest.
- The raw token appears only in the queued email. It is never logged,
  audited, put in a webhook or shown in an error; audit metadata holds ids
  and counts only.

## What a contact sees and does

Only their own sponsor on one event: its name, tier, logo, description and
website, the deliverables that apply to its tier with this sponsor's own
progress and the organisers' notes to it, and the share kit once it can be
served. Never other contacts (not even their own email address), other
sponsors, guests or anything else from the dashboard.

- **Profile.** A new description (plain text, up to 4,000 characters),
  website (`http(s)` only) and optionally a new logo (PNG, JPEG, WebP or GIF up
  to 5 MB, through the normal image pipeline: decoded, resized, metadata
  stripped and re-encoded to WebP under the organisation's `event-sponsors`
  uploads). The change is saved as a pending revision; the public page is
  unchanged until an organiser approves. Sending again replaces the pending
  change: the old row is deleted and a new one created under the sponsor row
  lock, so an organiser can never approve content they did not see (the old
  id answers "already reviewed or replaced"). Organiser reviews take the same
  lock; a change reviewed a moment before the replacement keeps its decided
  row and is not deleted.
- **Deliverables.** For each item: a note (up to 1,000 characters) and a file
  (required when the item asks for one). The file's type is read from its
  first bytes, never from its name or the browser: PDF (including modern AI
  files), PNG, JPEG, WebP, GIF, SVG, EPS/PostScript or ZIP, up to 5 MB (the
  Server Action limit is 6 MB). It is stored as sent, privately, under
  `organisations/<id>/sponsor-files/<uuid>` with its detected type and a
  cleaned name whose extension matches the type. Sending again replaces the
  file and puts the item back to **Waiting for review**; the old file is
  deleted after the change commits. **Mark done** and **Ask for changes**
  name the submission time the organiser saw and take the sponsor row lock
  the send takes, so a file sent after the page loaded is refused with "The
  sponsor sent something new" instead of being marked done unseen.
- **Share kit.** The sponsor's kit from [share kits](FEATURES.md#share-kits)
  (image in three sizes, post text, tracked link) once the sponsor is
  published and the event's kits are on.

Portal actions are Server Actions (same-origin only), rate limited per client
address and per link (`action`, or `upload` with a file), and audited without
a user (`SPONSOR_PROFILE_CHANGE_SUBMITTED`, `SPONSOR_DELIVERABLE_SUBMITTED`).

## What organisers do

Every action resolves the event inside the organisation named by the slug,
needs `MANAGE_SPONSORS` (or `events.manage`, which covers it for owners,
admins and custom roles), matches records through that event, and is audited:

| Action | Audit |
| --- | --- |
| Add or remove a contact | `SPONSOR_CONTACT_ADDED`, `SPONSOR_CONTACT_REMOVED` |
| Invite or send a new link; turn a link off | `SPONSOR_PORTAL_INVITED` (`reissued`), `SPONSOR_PORTAL_ACCESS_TURNED_OFF` |
| Approve or decline a profile change (optional note) | `SPONSOR_PROFILE_CHANGE_APPROVED`, `SPONSOR_PROFILE_CHANGE_DECLINED` |
| Add, edit or remove a deliverable | `SPONSOR_DELIVERABLE_CREATED`, `_UPDATED`, `_DELETED` |
| Mark an item done (with or without a submission), ask for changes (note), reopen | `SPONSOR_DELIVERABLE_REVIEWED` (`decision`) |
| Email the share kit to every contact | `SPONSOR_SHARE_KIT_EMAILED` (`recipients`) |
| Set a sponsor's staff pass limit; remove a staff pass | `SPONSOR_STAFF_LIMIT_SET` (`limit`), `SPONSOR_STAFF_REMOVED` (`byOrganiser`, `checkedIn`) |

Approval is a compare-and-set from `PENDING`, so two organisers approving at
once apply it once. Approving copies the description and website, and the
logo when one was sent, onto `EventSponsor`; the old logo is released if
nothing else uses it. Declining discards a new logo. Removing a deliverable
removes every sponsor's submission and file for it.

Files are downloaded from `GET /api/events/:eventId/sponsor-files/:submissionId`:
session plus `MANAGE_SPONSORS` on that event, the submission must belong to
it, and every refusal is the same empty 404. The response is always an
attachment with `Content-Security-Policy: sandbox; default-src 'none'`,
`X-Content-Type-Options: nosniff`, `private, no-store` and `no-referrer`,
so no file (an SVG, say) is ever rendered as a page of the site.
`/api/uploads` never serves these keys.

## Staff passes

Part 2 of the portal. Sponsors name the people working at their stand; each
gets a confirmed ticket that never takes a guest place.

- **The organiser's limit.** In Event page → Sponsors each sponsor has
  **Staff passes for this sponsor** (0 to 100). 0, the default, means none:
  the portal shows no staff section and refuses to name anyone, so a sponsor
  sees no change until an organiser gives passes. The limit can't go below
  the passes the sponsor already named (remove some first). Setting it is
  audited as `SPONSOR_STAFF_LIMIT_SET` (`limit`).
- **Naming staff.** The portal's **Staff passes** card shows "*n* of *m*
  staff passes used" and a name and email form. Each person gets a
  `CONFIRMED` registration with `sponsorId`, the key
  `sponsor:<sponsorId>:<email>` (lower case), and the usual ticket email,
  worded for staff (template kind `sponsor-staff-pass`). The limit is counted
  under the `EventSponsor` row lock, so concurrent sends never go over it.
  Because each pass emails an address the sponsor typed, a sponsor can send
  at most twice its limit (and at least 20) passes in 24 hours, removals
  included (`dailyStaffPassCap`, counted from the `SPONSOR_STAFF_ADDED`
  audit rows under the same lock); the portal actions are also rate limited
  per link.
  Audited without a user as `SPONSOR_STAFF_ADDED` (`used`, `limit`); webhooks
  get `registration.created`.
- **Outside capacity.** `takesCapacity` (`lib/registrationKinds.ts`) is
  `{ isCrew: false, sponsorId: null }`, so every capacity count, the
  waitlist and the walk-in places leave staff passes out, like crew. They
  still count in headcounts and check in at the desk like any ticket.
- **No enumeration.** The key never equals a guest or account key, so naming
  an address that already holds a registration for the event (the person's
  own, crew, or another sponsor's pass) changes nothing about it and gets the
  same answer as anyone else: the person simply has a staff pass as well.
  Only an address the same sponsor already named is refused ("already has one
  of your staff passes"), which is the sponsor's own list. If the person later
  uses the guest form, the usual duplicate protection finds the staff pass
  and sends that ticket instead of making a second registration.
- **What the portal shows.** Names, addresses masked to the first character
  and the domain (`a•••@example.org`, since the portal link is a bearer
  capability), and whether each person has checked in. Never a ticket link,
  token or anything about other registrations.
- **Removing.** A contact removes their own sponsor's passes until the event
  ends and only before the person checked in; another sponsor's pass or a
  guest's registration is "no longer on your staff list". Organisers remove
  any pass at any time, check-in included. Either way the ticket is deleted
  (`SPONSOR_STAFF_REMOVED`, `byOrganiser`, `checkedIn`) and webhooks get
  `registration.status_changed` (`CANCELLED`). The status history records
  `register` and `organiser-remove` (a sponsor acts for the organisers here).
- **Open window.** Naming and removing stop when the event ends or is
  cancelled; the list stays visible for as long as the portal link works.
- **The guest flows refuse a staff pass** like a crew ticket: no self-cancel
  (ticket page, account, mobile API), no organiser edit or remove in Guests ·
  People ("Manage it from Event page → Sponsors"), no team, project or
  attendance question. The ticket page shows a **Staff · *Sponsor*** chip,
  and Guests · People the same chip without edit or remove.
- Analytics count staff passes as confirmed registrations (people
  "Everyone"); they are left out of capacity only. The organisation audience
  mix gives them their own **Sponsor staff passes** bar (shown only when
  there are some). Like group passes and children, they are left out of new
  vs returning people and the cohort filter, which follow account and guest
  keys only.
- **One email, two registrations.** A person can hold their own
  registration and a staff pass. Wherever Yuyu looks a person up by email
  (the guest form's resend, the door's "already registered", organiser
  email checks), their own registration answers first; the pass answers only
  when it is the only one.

## Email

| Outbox kind | Template kind | Sent | Re-checked at delivery |
| --- | --- | --- | --- |
| `sponsor-portal-invite` | `sponsor-portal-invite` (required `portalUrl`, a private link) | When an organiser presses **Invite to portal** or **Send new link**, to that contact | The contact still holds that exact link, at the same address, and the portal is open; otherwise the message is dropped. It carries a capability, so it is deleted after delivery and on a final failure |
| `sponsor-share-kit` | `sponsor-share-kit` (required `kitLink`) | When an organiser presses **Email share kit**, one message per contact | The kit can still be served and the contact still belongs to the sponsor at the same address; public links only |

Neither is automatic or bulk (rule 6 of the roadmap). Both are in
`OUTBOX_KINDS_ADDED_AFTER_1_1`, so a previous release that fails them during
a rolling update has them requeued once. Organisations can design both
(`docs/EMAIL_TEMPLATES.md`); the Standard presets keep the built-in wording.
Both are in the `essential` email category ([Email
preferences](EMAIL_PREFERENCES.md)): messages an organiser sent to named
business contacts, so they carry no unsubscribe link (see
[Decisions](DECISIONS.md)).

A staff pass is an ordinary `rsvp-confirmation` outbox message: the worker
re-reads the registration and, for a staff pass, words the email for staff
and names the sponsor (template kind `sponsor-staff-pass`, required
`ticketUrl`, Standard preset). It answers what the sponsor just did, like a
crew ticket, so it is not an organiser bulk send. No new outbox kind or email
category: `rsvp-confirmation` stays `essential`.

## Mobile and machine APIs

`MANAGE_SPONSORS` is web-only, like `JUDGE`: the mobile API leaves it out of
`GET /me` collaborations and does not list an event to a collaborator whose
only mobile-relevant grants are web-only (`hasMobileGrant`). The mobile
contract is unchanged. The machine API has no sponsor routes. A staff pass
appears in the mobile guest list and check-in like any confirmed ticket;
the mobile API cancels and edits registrations through the same
`lib/core/*` functions, so it refuses a staff pass too.

## Storage clean-up

`EventSponsorRevision.logoUrl` and `EventSponsorDeliverableSubmission.fileKey`
are listed in `lib/uploadCleanup.ts`, so a pending logo or a sent file is
never swept, and a replaced, declined or removed one is deleted once nothing
references it (immediately after the change, or by the hourly sweep for
files whose rows were deleted with their sponsor or event). An organisation's
deletion removes every object under its prefix.
