# Routes and HTTP endpoints

[Documentation index](README.md)

Dynamic segments are shown as `:name` for readability.

## Public pages

| Route | Purpose |
| --- | --- |
| `/` | Landing page, or a 307 redirect to the super-admin's same-site home page path when one is set (Super admin → Settings → Branding and home page) |
| `/about`, `/features` | Product story and feature overview |
| `/privacy`, `/terms` | Privacy policy and terms of use |
| `/help`, `/help/:section/:article` | In-app help centre built from `content/help` (see `content/help/README.md`); it replaces the PDF user manual. Public sections for everyone; "Connecting other tools" only for owners and admins of any organisation, "Instance administration" only for the super-admin, otherwise a real 404 (as is any unknown path). Shared-cacheable for signed-out visitors, `private, no-store` with a session cookie |
| `/discover` | Paginated public event discovery |
| `/search` | Public event search UI |
| `/:orgSlug` | Public organisation page. A slug equal to a first-level route or public folder, a few other reserved words, or starting with `api` or `favicon` cannot be registered (`lib/reservedSlugs.ts`, checked in `createOrganisation` and the form's availability check; `tests/unit/reserved-slugs.test.ts` fails when a new top-level route is not reserved). Organisations created before a word was reserved keep their slug |
| `/:orgSlug/:eventSlug` | Public event details and RSVP |
| `/embed/:orgSlug/:eventSlug` | Framable public event details and RSVP for a host website |
| `/:orgSlug/:eventSlug/schedule` | Event programme and live running order (published sessions only) |
| `/:orgSlug/:eventSlug/sessions/:sessionSlug` | Public session page (published sessions and resources only) |
| `/:orgSlug/:eventSlug/speakers/:speakerSlug` | Public speaker page (published speakers only) |
| `/:orgSlug/:eventSlug/feedback` | Event feedback form when open, for the same audience as the event page (404 for an unreleased event, and for an invite-only event unless the viewer is signed in and invited). `?t=<ticket token>` is the guest's personal feedback link: it opens the form for that confirmed registration (also on an invite-only event) and issues the certificate without asking for an address. `noindex`, `no-referrer` |
| `/:orgSlug/:eventSlug/feedback/certificate?c=…` | Page an e-mailed certificate link opens (signed, 14 days). Opening it changes nothing; the guest confirms with a button, which links that one anonymous response to their registration and offers the download. `noindex`, `no-referrer` |
| `/:orgSlug/:eventSlug/team/:joinToken` | Team join link ([Team registration](TEAMS.md)): the registration form with the team fixed. Same access rules as the event page; shows only the team name, size and maximum size; unknown, retired and other events' tokens are a 404; a signed-in person's own solo registration for the event (or a ticket this browser remembers) can join the team instead of registering again; `noindex`, `no-referrer` |
| `/:orgSlug/:eventSlug/projects` | Hackathon project gallery ([Hackathon judging](HACKATHON.md)): submitted projects' titles, summaries, team or entrant names, and links, once the submission window has closed and the organiser made the gallery public. `?q=` search, `?sort=newest\|az\|awards`, `?filter=winners` and award badges (the last two once results are published), `?page=N`; invalid values fall back to the defaults. Same access rules as the event page; otherwise a real 404 |
| `/:orgSlug/:eventSlug/results` | Hackathon results: awards, places, winning project titles, team or entrant names, and links, once the organiser has published results, with a `?q=` search once more than 10 winners are listed. Never scores or judge comments. Same access rules as the event page; otherwise a real 404 |
| `/:orgSlug/:eventSlug/check-in` | PIN-protected venue check-in station; usable by trusted on-site staff without an account. Prints badges with the event's shared badge design, which it can read but never save |
| `/:orgSlug/:eventSlug/now` | "Now and next" venue screen ([Features](FEATURES.md#now-and-next-screen)): clock in the event's time zone, what runs now in each track with progress, what is next, live delays and the organiser's notice. `?track=` / `?room=` narrow it to tracks by name (`track` also by id). Same access rules as the event page (organisers who can edit the page or programme preview it); otherwise a real 404. Kiosk layout without organiser chrome, `noindex`, no page-visit beacon |
| `/:orgSlug/g/:groupSlug` | Public event group page ([Event groups](EVENT_GROUPS.md)): the group's details, its open events (main entry first, then activities, with places left or **Full**), registration through the group, and a lost-pass form. Unpublished and unknown groups are a 404, except that the organisation's owners and admins see an unpublished group as a preview. Owners and admins publish a group from its dashboard page. A published group's page counts visits for everyone else ([Event groups](EVENT_GROUPS.md#page-visits)) |
| `/:orgSlug/i/:instanceId` | Recurring-series instance and RSVP |
| `/:orgSlug/i/:instanceId/schedule` | Programme for one recurring occurrence |
| `/:shortCode` | Event or event group short link: a 7-character code (letters and digits, always at least one uppercase letter, so it never matches a lowercase organisation slug) that temporarily redirects to the event's current public page, or to the group page `/:orgSlug/g/:groupSlug` for a published event group. Unknown, unpublished, and unreleased codes, and lookups over the `shortLink` limit (30/min per IP), return the same not-found page as an unknown organisation. Publishing releases the event page in the same step, so a Live event's code works immediately. A resolved code counts a short-link visit for its event or group after the redirect is sent ([Features](FEATURES.md), "Page visits") |
| `/ticket/:token` | Attendee ticket status and QR page; A ticket link for an event-group pass registration redirects to that pass at `/pass/:viewToken`, never to the manage page; tears off the QR stub live when the attendee is checked in. On a team event it also shows the team (name, leader, member names), leaving the team, **Join a team** with a pasted join link for a solo registration, and the *Looking for a team* profile and list. A crew ticket ([Event crew](CREW.md)) shows a **Crew** chip and no cancel or team controls |
| `/pass/:viewToken` | One event-group pass, read-only ([Event groups](EVENT_GROUPS.md#the-pass-page)): the person's name, their QR code and each event with its status and check-in. Never shows the manage link, the contact's email or the rest of the booking. Malformed and unknown tokens are a 404. `no-store` and disallowed in `robots.txt` |
| `/pass/manage/:token` | The booking's manage page, opened by the emailed manage token (stored only as a SHA-256 hash; a lost-pass request replaces it and retires the old link): add events to a pass, cancel one event, all of one person's events or the whole booking (checked-in places stay), through the ordinary cancel path so the waitlist moves up; links to **Print all passes** when the booking has several. `no-store` and disallowed in `robots.txt` |
| `/pass/print/:viewTokens` | Every pass of one booking on one printable page, one pass per printed page ([Event groups](EVENT_GROUPS.md#registering-children)). The link is the passes' read-only view tokens joined by `.` (never the manage token), at most 20, all from one booking; anything else is a 404. No site header or footer. `no-store`, `no-referrer` and disallowed in `robots.txt` |
| `/submit/:token` | A solo registrant's project page, opened by the emailed submission link (requested from the ticket page; stored only as a SHA-256 hash; requesting a new one retires the old link). Draft, submit, edit while the window is open, and withdraw. Unknown and retired tokens are a 404; `noindex`, `no-referrer`, never cached |
| `/crew/:token` | Crew sign-up link ([Event crew](CREW.md)): the crew profile form for one event, showing only the event and organisation names and time. Malformed, rotated and disabled tokens are a 404; closed for cancelled and ended events. New members start hidden from the event page, and an email already on the crew or registered gets the same answer as a new sign-up. Generic metadata, `noindex`, `no-referrer`, never cached |
| `/display/:token` | "Now and next" screen through an owner's or admin's display link ([Features](FEATURES.md#now-and-next-screen)), for events whose page isn't public. The 43-character base64url token is stored only as a SHA-256 hash; replacing or turning off the link retires it. Works only while the event is live (published, page released), whatever its privacy. Unknown, malformed, replaced and revoked tokens, and events that aren't live, are a real 404. Generic metadata, `noindex`, `no-referrer`, `private, no-store`, disallowed in `robots.txt` |
| `/attend/:token` | Attendance confirmation form ("Are you still coming?", [Features](FEATURES.md)), opened from the organiser's manual attendance email or from a link an owner/admin shared by hand (Guests · People **Share attendance link**). The 43-character base64url token is stored only as a SHA-256 hash and replaced (retiring the old link) by a reminder or a newly shared link. `?answer=yes\|no` preselects an answer and never submits it. Shows the event summary and only this registration's own name and email; never other attendees, the ticket or check-in token. Closed after the event starts, when the event is cancelled, or when the registration is no longer confirmed. Unknown, malformed, replaced and released tokens are a real 404; `noindex`, `no-referrer`, `private, no-store`; site chrome |
| `/team/:token` | Team page for the leader ([Team registration](TEAMS.md)), opened by the opaque management token (stored only as a SHA-256 hash; regenerating it retires the old link). A signed-in leader reaches the same page at `/account/teams/:teamId` without the token. `noindex`, private cache, `no-referrer`; the ticket's check-in token never opens it |
| `/join/org/:token` | Accept an organisation invitation |
| `/join/event-collaborator/:token` | Accept an event co-organiser invitation |
| `/login` | Password and Google sign-in/signup |
| `/verify-email` | Consume a one-time email-verification link and activate a password account |
| `/reset-password` | Password-reset request and completion |
| `/account` | Authenticated account profile settings |
| `/account/security` | Authenticated password, MFA, recovery-code, and session controls |
| `/account/registrations` | Authenticated list of the signed-in user's own registrations, tickets, certificates, and personal data download |
| `/account/teams/:teamId` | Authenticated team page for the team's signed-in leader (linked from `/account/registrations`); a 404 for anyone else. Same controls as `/team/:token` except resetting the management link; `noindex`, private cache |
| `/account/submissions/:eventId` | Authenticated project page for a signed-in entrant (any member of a team, or the owner of a solo registration), linked from `/account/registrations` and the ticket. A 404 for anyone without a registration on the event; `noindex`, `no-referrer` |
| `/account/organisations` | Authenticated list of the user's memberships and roles, event co-organiser roles, pending co-organiser invites, and leave-organisation control (blocked for the sole owner) |

## User and organisation dashboard

| Route | Purpose |
| --- | --- |
| `/dashboard` | User's organisations |
| `/dashboard/security` | Legacy redirect to `/account/security` |
| `/dashboard/org/new` | Create an organisation |
| `/dashboard/:orgSlug` | Organisation events and series |
| `/dashboard/:orgSlug/settings` | Organisation settings |
| `/dashboard/:orgSlug/members` | Members, roles, and invitations |
| `/dashboard/:orgSlug/analytics` | Organisation analytics (owners and admins) in tabs `?view=overview\|audience\|timing\|events\|traffic`, for `?range=30d\|90d\|12m\|year\|lastyear\|all` (default `12m`) or `?from=YYYY-MM-DD&to=YYYY-MM-DD`, `tz` (IANA zone; default the organisation's most common event zone), `basis=held\|activity`, `compare=off\|previous\|year`, event filters `tag` (up to 3), `format`, `privacy`, `kind`, `group`, `reg`, `size`, `minPeople`, `maxPeople`, people filters `people`, `crew=exclude\|include`, `cohort=all\|new\|returning`, and table order `sort=date\|going\|turnout\|fill\|feedback`; unknown or invalid values fall back to the defaults (a bad date range with a notice); 120 loads a minute per user (`orgAnalyticsView`, then a notice instead of the numbers) |
| `/dashboard/:orgSlug/event/:eventId` | Event dashboard with eight tabs: Overview, Guests, Event page, Emails, Check-in, Feedback, Analytics, and Settings (`?tab=` and `?sub=` deep links; old `?tab=details\|registration\|invites` links still work; the server renders only the tab in `?tab=`, and switching tabs navigates so the next panel is rendered on demand), plus **Judging** (`?tab=judging`) for hackathon submissions, rubric, judges, progress and automatic assignment (`&sub=judging-progress`), awards, and results, shown only once the event uses judging (until then owners and admins turn submissions on under Settings, and a link to `?tab=judging` opens Overview). A co-organiser whose only grant is `JUDGE` sees just the judging workspace. Guests → Crew (`?tab=guests&sub=crew`) manages the [event crew](CREW.md) and its sign-up link. The paged lists keep their filters in the query string too (saved views, allow-listed per list: People `status`/`kind`/`team`/`attendance`/`q`, Teams `status`/`q`, Submissions `status`/`q`, Results `scored`/`q`, Progress `show`; e.g. `?tab=guests&sub=people&status=waitlist`); the filters never grant access |
| `/dashboard/:orgSlug/event/:eventId/schedule` | Standalone-event programme planning and live delay management, and the "Now and next" screen settings (notice; display link for owners and admins) |
| `/dashboard/:orgSlug/event/:eventId/check-in` | Online/offline check-in station; organisation admin or exact event `CHECK_IN` grant. `?list=<id>` opens the desk for one open custom check-in list instead of entry. The badge designer's **Save for all desks** is the Server Action `saveBadgeDesign` (`app/actions/badge-design.ts` → `lib/core/badgeDesigns.ts`): `CHECK_IN`, version check, `badgeDesign` rate limit, audited |
| `/dashboard/:orgSlug/series/:seriesId` | Recurring-series management |
| `/dashboard/:orgSlug/groups` | [Event groups](EVENT_GROUPS.md) of the organisation, and **New event group** (owners and admins) |
| `/dashboard/:orgSlug/groups/:groupId` | One event group: details and settings, its events with their role (add, change role, remove), the group questions, a **Page visits** card once the group page has counted visits, and delete (owners and admins; another organisation's id is a 404) |
| `/dashboard/:orgSlug/settings/api` | Machine API clients (owners; fresh re-authentication for mutations) |
| `/dashboard/:orgSlug/settings/email-templates` | [Organisation email templates](EMAIL_TEMPLATES.md): the layout and every organisation email with its status (owners and admins) |
| `/dashboard/:orgSlug/settings/email-templates/:kind` | Template editor for `layout` or one kind: presets, HTML upload/download, live preview, test send, reset (owners and admins; an unknown kind is a 404) |
| `/dashboard/:orgSlug/settings/webhooks` | Outgoing webhook endpoints (owners and admins); add, and the secret shown once |
| `/dashboard/:orgSlug/settings/webhooks/:endpointId` | One endpoint: edit, rotate secret, send test, enable/disable, delete, and the last 50 deliveries with Redeliver (owners and admins; another organisation's id is a 404) |

Dashboard pages require authentication and enforce membership/role permissions on the server.

## Super-admin pages

The `/super-admin` area includes overview, activity, adoption (which features organisations use), audit log, auth, email, events, invites, monitoring, operations, organisations (with a detail page per organisation), security, settings, storage, and users (with a detail page per user at `/super-admin/users/:userId`). The Auth page includes the instance-wide new-account creation control. `/super-admin/settings` manages SMTP, Google SSO, displayed backup posture, wallet passes (Apple and Google Wallet credentials, docs/WALLET_PASSES.md), and the operational alerts webhook; secrets (including the webhook URL and wallet keys) entered there are write-only. `/super-admin/settings/legal` edits the text of the public privacy policy and terms of use (docs/CONFIGURATION.md#legal-pages). Access requires the authenticated email configured in `SUPER_ADMIN_EMAIL`; other users receive a not-found response.

Every super-admin page additionally requires a current TOTP verification, and each `page.tsx` calls `requireSuperAdminMfa()` itself because layout checks do not re-run on client navigation (`tests/unit/super-admin-page-guards.test.ts` enforces this). Users without a valid 10-minute step-up proof are sent to the `/super-admin-mfa` verification page; authenticator MFA must be enrolled first from `/account/security`.

## Public and application APIs

| Method and route | Authentication | Purpose |
| --- | --- | --- |
| `POST /api/rsvp` | Optional session | Submit an event or instance RSVP; on a team event the optional `team` field creates a team, joins one by join token, or registers solo. An event in an event group refuses with 409 and code `PASS_REQUIRED` ([Event groups](EVENT_GROUPS.md#registration-on-grouped-events)); other refusals stay 400. The optional `visit` credits a new registration to how the visit began, and `funnel: true` (sent by the event page's form) counts how the request ended for the registration form numbers; neither changes the answer |
| `POST /api/feedback` | Public, rate-limited; optional session or mobile bearer | Submit feedback. An invite-only event accepts it only from a signed-in invited caller or with the guest's `ticketToken`. On a certificate form, `ticketToken` or the caller's own registration returns the certificate token; a typed `email` returns no token, the same answer for every address, and queues a certificate link to a matching registration's own address |
| `POST /api/feedback/certificate/claim` | Signed claim in the body, rate-limited | Confirm an e-mailed certificate link; returns the certificate token |
| `POST /api/check-in/station` | PIN-scoped station session, rate-limited | Open and operate a venue check-in station |
| `GET /api/search?q=...` | Public, rate-limited | Return matching public events |
| `GET /api/help/search-index` | Optional session, global API rate limit | Plain text of the guide articles the viewer may read, for the guide search box; `private, no-store` |
| `POST /api/client-errors` | Public, same-origin, rate-limited per IP (`clientError`, 10/min), 4 KB body cap | Browser crash report from the app error boundaries; forwarded (redacted) to the alert webhook when configured. Always an empty `204` |
| `GET /api/ticket/:token/download` | Opaque token | Download the attendee ticket |
| `GET /api/ticket/:token/share-card` | Opaque token; renders count against the per-IP `ogImage` limit | The confirmed guest's "I'm going" share image (`format=square\|story\|landscape`, `name=1` adds their name, `download=1`); never the QR code; `private, no-store`, `no-referrer`; empty 404 when the registration or event may not be shared |
| `GET /api/share-kit/:kind/:id` | Public; renders count against the per-IP `ogImage` limit | A published speaker's or sponsor's share kit image (`kind` is `speaker` or `sponsor`; `format=square\|story\|landscape`, `download=1`); only for published, released, non-invite-only events with kits on, otherwise one empty 404; `public, max-age=300` |
| `GET /api/ticket/:token/status` | Opaque token, rate-limited per IP (`ticketStatus`, 120/min) | Return only `{ checkedIn, checkedInAt }` for the ticket (`no-store`, `no-referrer`; empty 404 for unknown tokens) |
| `GET /api/now/:orgSlug/:eventSlug` | Same visibility as the event page, rate-limited per IP (`nowScreen`, 240/min) | The "Now and next" screen's data: event title, time zone and dates, the notice, and each track's running and upcoming published sessions (titles, types, published speakers' names, live times). Strong `ETag`; `304` to a matching `If-None-Match`; `private, no-store`; generic 404 |
| `GET /api/display/:token` | Display link token (shape-checked, compared as a SHA-256 digest), rate-limited per IP (`nowScreen`) | The same data for a live event through its display link; `no-referrer`, `private, no-store`; the same 404 for unknown, revoked and malformed tokens and events that aren't live |
| `GET /api/ticket/:token/events` | Opaque token, rate-limited per IP (`ticketEvents`, 60/min) | Server-Sent Events: initial `state`, then one `checked-in` event when the attendee is admitted; `: ping` every 25 s, closes after at most 10 minutes |
| `GET /api/ticket/:token/wallet/:provider` | Opaque token, rate-limited per IP (`walletPass`, 60/min) | [Wallet passes](WALLET_PASSES.md): `apple` returns a signed `.pkpass`, `google` a `303` to Google's save page; only for a confirmed, unused ticket of an event that isn't cancelled and only for a wallet the instance has set up. Every refusal is the same 404; `private, no-store`, `no-referrer` |
| `GET /api/pass/:viewToken/wallet/:provider` | Pass view token, rate-limited per IP (`walletPass`) | The same for an event-group pass with at least one confirmed place; the pass holds the scan code, never the view or manage token |
| `GET /api/wallet/images/:variant/:key` | Public, rate-limited per IP (`walletImage`, 120/min) | PNG rendition (`hero` or `logo`) of a public event cover or organisation logo derivative for Google Wallet; any other key is a 404. Immutable, like `/api/uploads` |
| `GET /api/feedback/certificate/:token` | Opaque token, 20 per minute per IP | Download an eligible JPEG certificate (rendered once per process and cached) |
| `GET /api/exports/events/:eventId/attendees` | Authenticated organisation admin or event collaborator with `MANAGE_REGISTRATIONS` | Audited (`ATTENDEE_LIST_EXPORTED`, surface and filter names only) attendee CSV: every registration without parameters; with the Guests · People filters (`status`, `kind`, `team`, `attendance`, `q`) only the matching ones, same columns, ending with **Attendance confirmation** and **Attendance note**; streamed in keyset batches of 500; `private, no-store`, empty 404 otherwise (also for a malformed filter) |
| `POST /api/form-events` | Anonymous, same-origin browser fetch only | Registration form steps ([Features](FEATURES.md), "Registration form"): `{ e, k, v?, n?, l?, x?, p? }` (event id, step `open`/`start`/`blocked`/`abandon`/`resume`, question references `q:<key>` or `b:<code>`; strict, 1 KiB cap), `formEvent` rate limit (60/min per address); counts only published events with a released website and question keys on the live form, never with Do Not Track / Global Privacy Control, from crawlers or while the instance setting is off; always an empty `204`, `no-store`, no cookie read or set |
| `POST /api/visits` | Anonymous, same-origin browser fetch only | Page visit beacon ([Features](FEATURES.md), "Page visits"): `{ e, i?, h?, s?, m?, c? }` (event id, internal move, referring host name, utm values; strict, 2 KiB cap), `pageView` rate limit (120/min per address); counts only published events with a released website, never with Do Not Track / Global Privacy Control, from crawlers or while the instance setting is off; always an empty `204`, `no-store`, no cookie read or set |
| `POST /api/visits` (event group page) | Same as above | The same beacon for a published event group page ([Event groups](EVENT_GROUPS.md#page-visits)): `{ g, i?, h?, s?, m?, c? }` with the group id instead of the event id; exactly one of `e` or `g` (strict union). Counts only published groups, never for owners and admins (the beacon is not rendered for them); same limits, same empty `204` |
| `GET /api/exports/orgs/:orgSlug/analytics` | Authenticated owner or admin of the organisation | Organisation analytics CSV for the page's parameters (period, `tz`, `basis`, event and people filters; `view` ignored), parsed strictly: one row per counted event and series date, newest first, the original eleven columns first, counts and titles only (no names or emails); audited (`ORG_ANALYTICS_EXPORTED` with range, from, to, basis, zone, filter names and row count; never filter values); 20 an hour per user (`orgAnalyticsExport`, 429); 503 when the read times out; `private, no-store`, empty 404 for every refusal and any malformed parameter |
| `GET /api/exports/events/:eventId/teams` | Authenticated organisation admin or event collaborator with `MANAGE_REGISTRATIONS`, TEAM events | Audited (`TEAM_LIST_EXPORTED`, filter names only) Guests · Teams CSV for the view's `status` and `q`: team, status, size, incomplete, looking for members, leader and email, members, submission status, created; read through the Teams query in keyset batches of 200; `private, no-store`, empty 404 otherwise |
| `GET /api/exports/events/:eventId/attendee-emails` | Authenticated organisation admin or event collaborator with `MANAGE_REGISTRATIONS` | Audited (`ATTENDEE_LIST_EXPORTED`, format `emails`) unique names and emails for every registration matching the Guests · People filters (`status`, `kind`, `team`, `q`); `private, no-store`, empty 404 otherwise |
| `GET /api/exports/events/:eventId/feedback` | Authenticated organisation owner or admin | Audited (`FEEDBACK_RESPONSES_EXPORTED`) feedback responses CSV; `private, no-store`, empty 404 otherwise |
| `GET /api/exports/events/:eventId/judging` | Authenticated organisation owner or admin | Audited (`JUDGING_SCORES_EXPORTED`) judging scores CSV: one row per judge review with the rank and result score, plus both the raw and the adjusted score, judge names, no emails or comments. Results filters: `q` (search; ranks stay those of the whole ranking), `scored`, and `method` (`RAW`/`ZSCORE`, the method the table shows; the saved one when omitted). `view=submissions` exports Judging → Submissions instead (`status`, `q`; `status=notSubmitted` lists entrants without a submitted project), audited `JUDGING_SUBMISSIONS_EXPORTED`. Streamed in batches of 200 projects; audits record filter names only; `private, no-store`, empty 404 otherwise (also for a malformed or other-view parameter) |
| `GET /api/events/:eventId/analytics/live` | Authenticated organisation owner or admin, or event collaborator with `MANAGE_REGISTRATIONS` (the Analytics tab's `canViewAnalytics`, derived on the server) | The Analytics tab's **Live now** counts: `{ asOf, going, checkedIn, day, arrivalsLast15Minutes, arrivalsLastHour, lists: [{ id, collected, eligible }] }`, no names; `analyticsLive` limit (60 a minute per user, 429 before any lookup); `private, no-store`; the same empty 404 for signed-out callers, malformed or unknown ids, other organisations' events and viewers without the capability |
| `GET /api/reports/event/:eventId` | Authenticated organisation owner or admin, after the event ends | Audited (`EVENT_REPORT_DOWNLOADED`) post-event PDF report; `private, no-store`, empty 404 otherwise |
| `GET /api/reports/instance/:instanceId` | Authenticated organisation owner or admin, after the occurrence ends | Audited (`EVENT_OCCURRENCE_REPORT_DOWNLOADED`) PDF report for one recurring occurrence |
| `GET /api/exports/account` | Authenticated user (own data only), rate limited per user (`dataExport`, 5/hour) | Audited (`ACCOUNT_DATA_EXPORTED`) personal JSON export; excludes secrets, hashes, and all bearer tokens |
| `GET /api/uploads/:key` | Public application route | Stream an allowlisted organisation, user or instance-logo WebP derivative with immutable/nosniff response controls |
| `GET /api/instance-logo/:uuid.png` | Public application route | The super-admin's instance logo converted to PNG for email clients, with immutable/nosniff response controls; 404 for an unknown or malformed id |
| `/api/auth/*` | Auth.js | Session, provider, callback, and credential endpoints |
| `GET /api/v1/events` | Machine bearer credential + `events:read` | Paginated tenant event metadata |
| `GET /api/v1/events/:eventId` | Machine bearer credential + `events:read` | Tenant-scoped event metadata |
| `GET /api/v1/events/:eventId/participants` | Machine bearer credential + `participants:read` | Paginated minimal confirmed-participant roster, with attendance filtering; `include=attendance` also requires `participants:attendance:read` |
| `GET /api/v1/events/:eventId/sessions` | Machine bearer credential + `programme:read` | Paginated published sessions with public fields, live programme times and published speaker ids |
| `GET /api/v1/events/:eventId/speakers` | Machine bearer credential + `programme:read` | Paginated published speakers with public fields and published session ids |
| `GET /api/v1/events/:eventId/teams` | Machine bearer credential + `teams:read` | Paginated teams (name, status, size, looking-for-members flag); no member details or links |
| `GET /api/v1/events/:eventId/feedback` | Machine bearer credential + `feedback:read` | Feedback totals per question (counts, averages); never written answers or who responded |
| `GET /api/v1/series` | Machine bearer credential + `series:read` | Paginated tenant recurring series |
| `GET /api/v1/series/:seriesId` | Machine bearer credential + `series:read` | Tenant-scoped series |
| `GET /api/v1/series/:seriesId/dates` | Machine bearer credential + `series:read` | Paginated series dates, earliest first, with `from`/`to` filters |
| `/api/mobile/v1/*` | Mobile session bearer (user identity); `auth/login`, `auth/google`, `auth/refresh`, `auth/config` and `public/*`/`rsvp` work without one | Yuyu mobile apps (Android and iOS): sign-in and token refresh, own registrations and team, public events, organiser guests, teams, check-in, emails, the programme with speakers and day-of controls, and the judge's scoring workspace. Same permission checks and core functions as the website; unknown paths answer the JSON `NOT_FOUND` envelope; see [Mobile API](MOBILE_API.md) |
| `GET /.well-known/assetlinks.json` | Public | Android App Links statement from `ANDROID_APP_SHA256_CERT_FINGERPRINTS` (`[]` when unset) |
| `GET /.well-known/apple-app-site-association` | Public | iOS Universal Links association (JSON, no extension) from `APPLE_APP_IDS` (empty details when unset) |

Opaque ticket, certificate, team join, team management, submission, and crew sign-up URLs are bearer capabilities. Do not log them or place them in analytics payloads.

## Metadata routes

| Route | Purpose |
| --- | --- |
| `/manifest.webmanifest` | PWA manifest (`app/manifest.ts`): name "Yuyu", `id` `/`, start URL `/dashboard` |
| `/robots.txt` | Crawler rules (`app/robots.ts`); disallows `/dashboard/`, `/super-admin/`, `/ticket/`, `/team/`, `/{org}/{event}/team/`, `/submit/`, `/attend/`, `/join/`, `/crew/`, `/pass/` and `/display/` |
| `/sitemap.xml` | Public sitemap (`app/sitemap.ts`) |
| `/:orgSlug/:eventSlug/opengraph-image`, `/:orgSlug/i/:instanceId/opengraph-image` | Generated social share cards for events and occurrences |

## Health and scheduler APIs

| Method and route | Protection | Purpose |
| --- | --- | --- |
| `GET /api/health` | Public | Process liveness without database or Redis dependency; returns only `ok` and the time |
| `GET /api/health/db` | `Authorization: Bearer $HEALTHCHECK_SECRET` | Database readiness check |
| `POST /api/internal/outbox` | `Authorization: Bearer $CRON_SECRET` | Deliver queued email and purge expired operational data |

Self-hosted Node.js instances run the outbox worker every minute. The endpoint remains available for an independent scheduler or manual recovery. Protected operational endpoints return a generic not-found response when authorization fails.

## Mutation endpoints

Most authenticated dashboard mutations are Next.js Server Actions under `app/actions/`, not conventional REST routes. They still require server-side authentication, role checks, validation, rate limiting, and audit behavior.

Organisation owners manage machine clients at `/dashboard/:orgSlug/settings/api`. This page requires a fresh human authentication before credential, scope, or client-state mutations.
