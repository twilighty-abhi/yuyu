# Mobile API v1

[Documentation index](README.md)

`/api/mobile/v1` is the user-authenticated REST API used by the Yuyu mobile
apps (Android and iOS). It covers only phone-first tasks: signing in, an
attendee's own registrations, tickets and team, organiser day-of work (check-in
with check-in lists and room mode,
guest and team approval, emails, live programme delays, feedback open/close,
closing sign-ups), and hackathon judging.

The machine-readable contract is [`mobile-api.openapi.yaml`](mobile-api.openapi.yaml)
(OpenAPI 3.1), with example responses in [`mobile-api-fixtures/`](mobile-api-fixtures/).
`tests/unit/mobile-api-contract.test.ts` fails if the spec, the fixtures, the
server's strict response schemas (`lib/mobile/schemas.ts`) or the implemented
routes drift apart.

It is **not** the machine API (`/api/v1`). Machine clients are tenant-bound
bearer identities; mobile sessions are individual Yuyu users whose permissions
are resolved exactly as on the website. Every mobile mutation calls the same
core function as the matching Server Action (`lib/core/*`), so organisation
isolation, role and event-permission checks, RSVP capacity transactions, rate
limits, emails and audit behaviour are identical.

## Conventions

- JSON in and out. Every response carries `Cache-Control: no-store`.
- Authenticated routes need `Authorization: Bearer <accessToken>`.
- Success: `{ "ok": true, "data": ... }`. Failure:
  `{ "ok": false, "error": { "code": "...", "message": "UI-safe text", "fieldErrors"?: { "field": ["msg"] } } }`.
- Codes: `INVALID_REQUEST` (400), `UNAUTHENTICATED` (401: missing, expired,
  revoked or version-stale access token — refresh once, then sign out),
  `MFA_REQUIRED` (401, sign-in only), `EMAIL_VERIFICATION_REQUIRED` (403,
  sign-in only), `FORBIDDEN` (403), `NOT_FOUND` (404; also every id outside
  what the caller can see, including other organisations'), `CONFLICT` (409),
  `NEEDS_FORCE` (409, check-in status override available), `RATE_LIMITED`
  (429, with `Retry-After`), `TEAM_REQUIRED` (409, `POST /rsvp` on an event
  that registers teams only), `PASS_REQUIRED` (409, `POST /rsvp` on an event
  in an event group, which registers only through the group's web page),
  `NOT_REGISTERED` (409, check-in scan or preview of a valid event-group pass
  that isn't registered for this event; see `docs/EVENT_GROUPS.md`),
  `NO_SESSION` (409, contract 1.9.0: a room-mode check-in when nothing is
  open in the room; see "Check-in lists and rooms" below),
  `INTERNAL_ERROR` (500).
- Authentication failures come in two kinds. A bad access token or refresh
  token always gets the same `UNAUTHENTICATED` (401) with no reason, whatever
  is wrong with it. The sign-in endpoints answer with specific codes instead:
  `POST /auth/login` uses `INVALID_REQUEST` (400, any wrong email, password or
  second factor), `MFA_REQUIRED` (401) and `EMAIL_VERIFICATION_REQUIRED` (403)
  only after a correct password, and `RATE_LIMITED` (429); `POST /auth/google`
  uses `UNAUTHENTICATED` (401) for an ID token that fails verification and
  `FORBIDDEN` (403) when Google sign-in is unavailable, account creation is
  disabled or linking is refused. Do not refresh or sign out in response to a
  sign-in error; show its message.
- Team and judging refusals carry their own codes so the app can react
  without parsing messages:
  - `TEAM_MEMBER` (409): an individual approve, reject, promote or re-accept
    on a guest who belongs to a team. Change the whole team instead
    (`…/teams/:teamId/approve|reject|promote`).
  - `TEAM_INCOMPLETE` (409): approving a team below the event's minimum team
    size.
  - `CAPACITY_FULL` (409): approving or promoting a team with no free unit.
  - `JUDGING_CLOSED` (409): judging is not `OPEN`, so scores and reviews are
    frozen.
  - `INCOMPLETE_SCORES` (409): submitting a review before every criterion is
    scored (or while the event has no rubric).
  - `NOT_VISIBLE` (404): a project this judge may not score (not submitted,
    unassigned, conflict of interest, or another event's). Treat it like
    `NOT_FOUND`.

  Older apps see these as unknown codes with the usual HTTP status and a
  UI-safe message.
- Error messages are the same UI-safe texts as the website (for example
  "Only pending requests can be approved."); show them as-is.
- Timestamps are ISO-8601 UTC strings. Event times come with the IANA `timezone`.
- Image and link URLs are absolute (resolved against `NEXT_PUBLIC_BASE_URL`, or
  the request origin when unset). Uploaded images are served by
  `/api/uploads/...` as public, re-encoded derivatives; no token is needed.
- Collections with `nextCursor` use opaque cursors: send it back unchanged;
  `null` means the end.
- Never log or persist access tokens, refresh tokens, ticket tokens or station
  PINs. Ticket tokens are returned only to their owner, and to holders of the
  event `CHECK_IN` permission through the offline roster.
- Limits: the proxy's per-IP API limit, 300 authenticated requests per minute
  per user, plus each operation's own website limit (check-in, RSVP,
  broadcasts, sign-in…).

## Sessions

Mobile sessions are rows in `MobileSession`; only SHA-256 digests of tokens are
stored. Access tokens (`yma_…`) live 15 minutes, refresh tokens (`ymr_…`) 60
days and rotate on every refresh. If a refresh succeeded but its response was
lost, retrying with the previous refresh token within 30 seconds of the
rotation gets a plain `UNAUTHENTICATED` without revoking anything (the app
should then use the newest tokens it holds, or sign in again); the server
records it as `MOBILE_REFRESH_TOKEN_RETRY_REFUSED`. Presenting a
rotated-away refresh token after that window, or any older rotated-away token
at any time, revokes the whole session (it was copied); the server keeps the
digest of every replaced token for the life of the session to recognise it.
A session ends 180 days after sign-in however often it is refreshed:
`refreshTokenExpiresAt` and `accessTokenExpiresAt` never pass that point, and
the app must then sign in again. Each session is
bound to the user's `sessionVersion`: a password change, password reset, MFA
enable/disable or "sign out everywhere" bumps it and invalidates every mobile
session together with web sessions (the rows are also marked revoked).
Sign-in, sign-out and refresh-token reuse are audited
(`MOBILE_SIGNED_IN`, `MOBILE_SIGNED_OUT`, `MOBILE_REFRESH_TOKEN_REUSED`,
`MOBILE_REFRESH_TOKEN_RETRY_REFUSED`) without token values, and so is a wrong
password for an existing account (`SIGN_IN_PASSWORD_FAILED`, at most once per
account every 15 minutes, shared with the website). Expired and long-revoked rows are removed by the
retention job.

`deviceName` is free text and `platform` (`"android"` or `"ios"`) is optional;
both are stored only for support and audit.

### `POST /auth/login`

```json
{ "email": "a@b.c", "password": "…", "totp": "123456", "deviceName": "Pixel 9", "platform": "android" }
```

`totp` is optional and accepts an authenticator code or a recovery code. Uses
the same verifier as web sign-in (`lib/credentialsAuth.ts`): per-email and
per-IP limits, equal-work bcrypt comparison, inbox verification and MFA.
An optional `X-Yuyu-Device-Token` header (contract 1.6.0) carries the
`deviceToken` from this account's latest `Session`; see "Known-device token"
below. Errors: `INVALID_REQUEST` with "Email or password is incorrect." for any bad
credential or malformed body, `MFA_REQUIRED` only after a correct password,
`EMAIL_VERIFICATION_REQUIRED` for an unverified password account,
`INVALID_REQUEST` with "This account is scheduled for deletion. …" after a
correct password and second factor when the account's deletion is pending
([Account deletion](ACCOUNT_DELETION.md); an existing code, so released apps
show the message), `RATE_LIMITED`.

Success → `Session`:

```json
{
  "accessToken": "yma_…", "accessTokenExpiresAt": "…",
  "refreshToken": "ymr_…", "refreshTokenExpiresAt": "…",
  "user": { "id": "…", "name": "…|null", "email": "…|null", "imageUrl": "…|null", "emailVerified": true, "mfaEnabled": false },
  "deviceToken": "ykd_…"
}
```

#### Known-device token (contract 1.6.0)

Password sign-in is limited per client address, per account and address, and
per account across all addresses (600 an hour; `docs/SECURITY.md`, "Abuse
protection"). Browsers that signed in before skip the account-wide limit with
a known-device cookie; the apps do the same with `deviceToken`:

- Every `Session` (sign-in, Google sign-in, refresh) carries a fresh
  `deviceToken` (`ykd_…`, opaque, 180 days). It names the account, its user id
  and its current `sessionVersion`, signed by the server.
- Store it in the app's encrypted storage, one per account; replace it
  whenever a new one arrives; keep it across sign-out (it is what lets that
  person back in while the account is under attack); delete it when the
  account is removed from the app.
- On `POST /auth/login`, send the stored token for the email being signed in
  as `X-Yuyu-Device-Token`. If it is genuine, unexpired, for that email, and
  the `sessionVersion` is still current, the attempt skips only the
  account-wide key; the per-address keys and every credential check still
  apply. A token stays valid until it expires or the account's
  `sessionVersion` changes: a password change, password reset, turning
  two-step verification on or off, or "sign out everywhere" retires all
  earlier tokens. Signing out one device (`POST /auth/logout`) or the
  revocation of one session (for example after refresh-token reuse) does not
  retire that device's token; "sign out everywhere" does. An invalid token is
  ignored, never an error.
- It grants no access on its own. Never log it. It is a header rather than a
  body field so that a server before 1.6.0 ignores it instead of refusing an
  unknown field.

### `POST /auth/google`

`{ "idToken": "…", "deviceName": "…", "platform": "ios" }`. The server verifies
the Google ID token's signature against Google's JWKS, the issuer
(`accounts.google.com`), expiry, and that `aud` is the instance's web Google
client id or one of `GOOGLE_MOBILE_CLIENT_IDS` (Android and iOS OAuth client
ids). `GOOGLE_MOBILE_CLIENT_IDS` is required: while it is unset the endpoint
answers `FORBIDDEN` and `GET /auth/config` reports Google sign-in disabled.
When `aud` is the web client id (the usual "server client id" flow), the
token's `azp` must be one of those mobile ids. Requires `email_verified: true`.
Applies the same linking and
account-creation policy as web Google sign-in (`lib/googleSignIn.ts`); new
Google links keep identity fields only. Success → `Session`.
`FORBIDDEN` when Google sign-in is not configured on the instance (no web
Google client, or no `GOOGLE_MOBILE_CLIENT_IDS`), account
creation is disabled, or linking is refused (an unverified password account
with that email, or a first link to a password account, or to an account
linked to another Google identity, from an address Google is not
authoritative for: neither `@gmail.com` nor a Workspace `hd` equal to the
email's domain; the person signs in with their password or existing Google
account instead).
`UNAUTHENTICATED` when the token fails verification or has already been
used: each ID token signs in once, so request a new one from Google for
every attempt. An attempt that ends without a session (a refusal or a
server error) gives the token back, so retrying with it is fine; once a
session was issued the token is spent. `RATE_LIMITED` past the per-address
sign-in limit, the same bucket as `POST /auth/login`. No nonce is checked
yet; an app that sends none keeps working. The one-use `jti` record is the
only replay protection until the apps send a nonce, which is the stronger
fix if Credential Manager can return a cached token.

### `POST /auth/refresh`

`{ "refreshToken": "ymr_…" }` → `Session` with new access **and** refresh
tokens (and a fresh `deviceToken`). `UNAUTHENTICATED` for unknown, expired, revoked, reused or
version-stale tokens (indistinguishable). Rate limited per IP.

### `POST /auth/logout` (auth)

Revokes the current mobile session → `null`.

### `POST /auth/logout-all` (auth)

Same transaction as "Sign out everywhere" on the web: bumps `sessionVersion`,
revoking all web and mobile sessions, and is audited as `SESSIONS_REVOKED`.
Unlike the web it does not require a sign-in within the last 10 minutes,
because it can only reduce access (it signs this device out too).

### `GET /auth/config` (public)

`{ "instanceName": "Yuyu", "googleSignIn": { "enabled": true, "webClientId": "…|null" }, "signupEnabled": true, "baseUrl": "https://…" }`.
Google sign-in is enabled when web Google SSO is configured and
`GOOGLE_MOBILE_CLIENT_IDS` lists the apps' OAuth client ids; use `webClientId`
as the server client id when requesting an ID token. Never includes secrets.
Account creation and password reset happen on the website.

## Me

### `GET /me` (auth)

`{ "user": User, "organisations": [OrgSummary], "collaborations": [{ "organisation": { "slug", "name" }, "eventId", "eventTitle", "permissions": ["CHECK_IN", …] }], "judging": [JudgingEvent] }`

`OrgSummary = { "id", "slug", "name", "logoUrl|null", "role": "OWNER|ADMIN|MEMBER" }`.
Collaborations list standalone-event grants only; `JUDGE` is never listed in
`permissions`, and a `JUDGE`-only grant is not a collaboration.

`JudgingEvent = { "organisation": { "slug", "name" }, "eventId", "eventTitle", "startDateTime", "endDateTime", "timezone", "judgingStatus": "NOT_STARTED|OPEN|CLOSED" }`:
events the caller judges through a `JUDGE` grant, once the event takes
submissions. Organisation owners and admins judge through their role: they
find their events through `myPermissions.judge` on the organiser event list.

### `PATCH /me` (auth)

`{ "name": "…" }` → `User`. Same validation, rate limit and audit as the web
profile form; the current profile image is kept.

### `GET /me/following` (auth)

The organisations the caller follows ([Followers](FOLLOWERS.md)): `{ organisations: [{ slug, name, logoUrl, followingSince }] }`. Follows tied to the account and those made with its verified address.

### `PUT /me/following/:orgSlug` and `DELETE /me/following/:orgSlug` (auth)

Follow or unfollow an organisation by its public slug. `PUT` answers `{ status: "following" }` for an account with a verified address and `{ status: "confirmation_sent" }` otherwise (a confirmation link goes to the account's address; nothing changes until it is opened). `DELETE` answers `null`. Both are idempotent, `NOT_FOUND` for an unknown organisation, and rate limited per user (`follow`, shared with the website).

### `GET /me/push-devices` and `POST /me/push-devices` (auth)

Contract 1.10.0 ([Push notifications](PUSH_NOTIFICATIONS.md#the-yuyu-apps)).
`GET` answers `{ available: { android, ios }, categories: [{ key, label, description }], devices: [PushDevice] }`:
which app channels the server has on, every push category with its wording,
and the account's devices (browsers too) with `thisApp` marking the phone
this session registered. Never an endpoint or token.

`POST` registers this phone: `{ "platform": "android" | "ios", "token": "…", "deviceName"?: "…" }`
with the FCM registration token (Android) or the APNs device token in hex
(iOS) → `{ device: PushDevice }`. Call it after every sign-in and whenever
the platform hands the app a new token. Idempotent for the same token; a
new token from the same session replaces the old one; a token another
account registered moves to this one. The device's categories are kept.
`409 CONFLICT` when the platform's channel is off (check `available`
first); `400` for a token of the wrong shape. The phone lasts as long as
this session: logout, logout-all, a password change or refresh-token reuse
deletes it. Rate limited per user (`pushDevice`, 30 a minute, shared with
the website). Never log the token.

Notifications arrive with a title and a body. Android gets `data` with
`url`, `kind` and `tag`; iOS gets `url`, `kind` and `tag` beside `aps`.
`url` is a path on this instance to open; `tag` identifies the notification
so a repeat replaces it. No payload carries a token.

### `PATCH /me/push-devices/:deviceId` and `DELETE /me/push-devices/:deviceId` (auth)

`PATCH { "mutedCategories": [PushCategory] }` sets the categories a device
turned off → `{ device: PushDevice }`. `DELETE` removes it → `null`. Both
act on the caller's own devices only (browsers included); anyone else's,
and a device already removed, is `NOT_FOUND`.

### `GET /me/registrations` (auth)

Built from the same records as the account Registrations page
(`loadAccountRegistrationRecords`: own RSVPs only, the first page of each
section: 50 upcoming, 50 past and 50 certificates). The web page pages further
with `?upcoming=`, `?past=` and `?certificates=`; this endpoint does not.

```json
{
  "upcoming": [Registration], "past": [Registration],
  "certificates": [{ "eventTitle", "organisationName", "issuedAt", "certificateUrl" }]
}
```

`Registration = { "rsvpId", "status", "checkedInAt|null", "registeredAt", "canCancel", "ticketToken|null" (only for CONFIRMED), "scanCode|null" (only for CONFIRMED, contract 1.12.0), "event": EventSummary, "instanceId|null", "team"?: MyTeam }`.
Draw `scanCode` as the ticket's QR. `ticketToken` is the owner's own ticket
link (the ticket page, `/api/ticket/:token/status` and `/events`): keep it
out of the QR, because a QR is photographed and a check-in code only lets
staff check the holder in ([Ticket check-in codes](SECURITY.md#ticket-check-in-codes)).
An app that still draws `ticketToken` keeps working: check-in accepts both,
but the QR it shows then contains the ticket link and must be treated like
it. The `POST /rsvp` result and `registration.myRsvp` of a public event
carry `scanCode` too, so the app has it straight after registering.

**Contract numbers.** 1.11.0 is reserved for pulled notifications
(`me/push-devices/:deviceId/messages`), which the released Android app
already calls by that number and which is not in this document yet. The
check-in code change is therefore 1.12.0.
For a recurring-series occurrence `instanceId` is set and `event` describes the
series (its `id`/`slug`, the occurrence's times, no cover image).

`team` is present only for a registration in a team:
`MyTeam = { "id", "name", "role": "LEADER|MEMBER" (the caller's), "size", "maxSize|null", "members": [{ "displayName", "isLeader" }] }`.
Members are shown as first name and last initial ("Ada L."), as on the
seeker list; never emails, answers, tickets, or the join and management links
(team management stays on the website).

### `GET /me/registrations/:rsvpId/team` (auth)

`{ "team": MyTeam|null }` for one of the caller's own registrations (`null`
for a solo registration). Anyone else's RSVP, including a teammate's, is
`NOT_FOUND`.

### `POST /me/registrations/:rsvpId/cancel` (auth)

Cancels the caller's own RSVP with the website's cancel rules (refused after
check-in, promotes the waitlist, queues emails, audited) → `null`.
`NOT_FOUND` for anyone else's RSVP. A parent's registration that has
children registered with it on the web ([Features](FEATURES.md),
"Registering children") is not cancelled here: the answer is `CONFLICT` with a
message naming the children (the web's `HAS_CHILDREN` refusal; the app has no
way to confirm the whole family). Send the person to their ticket on the web.

### Personal agenda

Contract 1.8.0 ([Features](FEATURES.md#personal-agenda)). The agenda belongs
to one of the caller's own registrations; anyone else's RSVP is `NOT_FOUND`.
Session ids are the ones in `PublicEvent.schedule`.

#### `GET /me/registrations/:rsvpId/agenda` (auth)

`Agenda`: `{ "open": boolean, "sessions": AgendaSession[] }`. The starred,
published sessions at live times (planned times moved by `delayMinutes`),
soonest first, each with `clashesWith`, the ids of the other starred sessions
it overlaps at live times. A session the organisers marked as overrunning
counts as ending that much later for clashes; its `endDateTime` stays the
programme page's end. `open` is `false`, with no sessions, while the
event isn't live (draft, offline, cancelled or website not released) or its
organisers haven't turned personal agendas on (they are off by default),
for a series date and for a declined registration.

#### `PUT /me/registrations/:rsvpId/agenda/:sessionId` (auth)

Stars a published session of the registration's event and answers the
updated `Agenda`. Idempotent. An unknown or unpublished session, another
event's session and anyone else's RSVP are `NOT_FOUND`; an event that isn't
live, or has personal agendas turned off, is `CONFLICT`; too many changes are `RATE_LIMITED` (`agenda`, 120 a
minute per person).

#### `DELETE /me/registrations/:rsvpId/agenda/:sessionId` (auth)

Unstars the session (also on an event that is no longer live) and answers the
updated `Agenda`. Idempotent.

## Public (no auth required; a valid bearer, if sent, identifies the attendee; an invalid one is 401)

`EventSummary = { "id", "slug", "title", "coverImageUrl|null", "startDateTime", "endDateTime", "timezone", "location", "mapLinkUrl|null", "isOnline", "accentColor|null", "status", "registrationMode": "INDIVIDUAL|TEAM", "organisation": { "slug", "name", "logoUrl|null" } }`

In the public reads (`/public/discover`, `/public/search` and
`/public/events/...`), `location` is `""` for an online event (`isOnline:
true`): its stored location is the meeting link, which only confirmed guests
get, on their ticket page ([Features](FEATURES.md#joining-an-online-event)).
Show "Online event" there. `/me/registrations` gives the stored value only for
a `CONFIRMED` registration (`""` for an online event otherwise); organiser
answers keep the stored value.

On `TEAM` events capacity counts registration units (each team, and each solo
registrant, is one): word it as "teams & solo places" ([Team registration](TEAMS.md)).
Recurring-series occurrences are always `INDIVIDUAL`.

### `GET /public/discover?cursor=&limit=`

Published, publicly listed standalone events (`listedEventAudienceWhere`) with
a released page that have not ended, soonest first. `limit` 1–50 (default 20).
→ `{ "events": [EventSummary], "nextCursor": "…|null" }`.

### `GET /public/search?q=`

The same predicate and 48-result cap as `GET /api/search` →
`{ "events": [EventSummary], "nextCursor": null }`. Both routes use the search
rate limit.

### `GET /public/short/:code`

Resolves an event short link with the same rule and per-IP limit as
`/:shortCode` → `{ "orgSlug", "eventSlug" }`. Unknown, unreleased and
rate-limited codes are the same `NOT_FOUND`. Publishing an event releases its
page in the same transaction, so a Live event's code resolves at once; clients
should not cache a `NOT_FOUND` for long, because events published before that
fix return it until the `20261021010000_realign_event_publication` migration
runs.

### `GET /public/events/:orgSlug/:eventSlug`

Applies the public event access rule (`resolvePublicEventAccess`): draft,
hidden and unreleased events are `NOT_FOUND`; invite-only events need a
signed-in user invited with their verified email. Only published website
content is returned.

```json
{
  "event": EventSummary & { "description", "tags", "capacity|null", "showRegistrationCount", "confirmedCount|null", "privacyType", "registrationOpen", "registrationFull", "registrationClosedReason|null", "onlineUrl": null, "eventGroup?": EventGroupLink },
  "registration": { "requiresApproval": false, "fields": [RegistrationField], "myRsvp": { "rsvpId", "status", "ticketToken|null", "scanCode|null" } | null },
  "schedule": [{ "trackName|null", "sessions": [{ "id", "title", "startDateTime", "endDateTime", "delayMinutes", "room": null, "speakers": ["name"] }] }],
  "speakers": [{ "name", "title|null", "photoUrl|null" }],
  "feedbackOpen": false
}
```

`confirmedCount` is null when the organiser hides counts. Schedule times
already include live delays; `delayMinutes` says how late that session is
running. `onlineUrl` and `room` are always null (Yuyu stores neither).

#### Event-group link (contract 1.3.0)

An event in an event group ([Event groups](EVENT_GROUPS.md)) registers only
through the group. When the group's public page is published and the event is
published and has not ended, `event.eventGroup` says where to go:

`EventGroupLink = { "title", "url", "entry": "registration|walk_in|both" }`

`url` is the absolute address of the group page (`/:orgSlug/g/:groupSlug` on
`NEXT_PUBLIC_BASE_URL`); open it in a browser. `entry` follows the event's
entry mode: `registration` and `both` take online registration on the group
page (show "Register on the <title> page"); `walk_in` takes none (show "No
registration needed – show your pass at the door", still linking the group
page, which explains how to get a pass). The event still reports
`registrationOpen: false` with the grouped `registrationClosedReason`, so
1.2.0 apps keep showing it as closed. `eventGroup` is absent for ordinary
events and while the group is unpublished, so a hidden group is never
revealed. It carries no tokens or pass data.

`RegistrationField = { "id", "key", "label", "type": "TEXT|TEXTAREA|EMAIL|PHONE|SELECT|MULTI_SELECT|RADIO|CHECKBOX|NUMBER|DATE", "required", "helpText|null", "placeholder|null", "options": ["…"], "settings": { "minLength?", "maxLength?", "min?", "max?", "minDate?", "maxDate?", "maxSelections?", "allowOther?" }, "showIf": { "fieldKey", "values": ["…"] } | null }`

This mirrors the stored field settings exactly: show the field when the earlier
field `fieldKey` is answered with any of `values` (CHECKBOX answers count as
"Yes"/"No"). The server remains the authority and drops answers hidden by logic.

### `POST /rsvp`

The same body, service (`submitRsvpCore`) and IP/email limits as
`POST /api/rsvp`: `{ "orgSlug", "eventSlug" | "eventInstanceId", "name", "guestEmail", "answers": { "<field key>": value } }`.
With a valid bearer the signed-in flow applies (`guestEmail` is ignored and
`name` is needed only if the account has none); otherwise the guest flow
(`name` and `guestEmail` required; invite-only events refuse guests, with the
same `CONFLICT` "This event is not open for RSVP." as an unknown event, so the
answer does not confirm that the event exists).
Success: `{ "rsvpId", "status": "CONFIRMED|WAITLISTED|PENDING_APPROVAL", "ticketToken|null", "scanCode|null" }`,
with `ticketToken` and `scanCode` (contract 1.12.0, the value to draw as the
ticket's QR) only when `CONFIRMED`.

**Guests (no bearer), changed in the December 2026 security release:** the
answer is always `{ "rsvpId": "", "status", "ticketToken": null, "scanCode": null }`, whatever
the status. There is no registration id and no ticket in the response: the
ticket (or the waitlist or approval notice) goes only to the email address.
An address that is already registered for the event, or that belongs to an
account, gets exactly the same answer (`status` is what a new registration
would get), no second registration is made, and the address is emailed its
existing ticket or a "sign in to register" notice (at most once per address
and event every 15 minutes). A client must therefore not treat a guest's
`status: "CONFIRMED"` as "you have a ticket": show a neutral "Check your email:
we've sent the next step to <address>" and never store an empty `rsvpId`.
Signed-in callers are unchanged: their own `rsvpId` and, when `CONFIRMED`,
their ticket; one who is already registered (by account or by their
account's email) gets `CONFLICT`.

Team events ([Team registration](TEAMS.md)): the app cannot create or join a
team yet, so this endpoint always registers solo. That works when the event
allows solo registrants (the registration counts as one unit against
capacity); an event that registers teams only answers `TEAM_REQUIRED` (409).
Send people to the event website to create a team or open a team join link.
Any `team` field in the body is ignored.

Children (a parent registering their own children in the same form,
[Features](FEATURES.md), "Registering children") are **web only**: this
endpoint takes no `children` option, and any `children` or `guardianConsent`
field in the body is ignored, so it always registers one person. The
response and DTOs are unchanged. Send parents who want to register children
to the event website. Web-only refusal codes such as `HAS_CHILDREN` never
reach the app: they are classified from their message (`CONFLICT`), so the
error-code list does not grow.

Events in an event group ([Event groups](EVENT_GROUPS.md)) take
registrations only through the group, so this endpoint answers
`PASS_REQUIRED` (409) for them, and the event's public DTO already reports
`registrationOpen: false` with the reason "Registration for this event is
through its event group." Send people to the group page on the web: from
contract 1.3.0 its address is `event.eventGroup.url` on the public event
(present once the group is published). When the group is published the
`PASS_REQUIRED` message also ends with that address; the error envelope has no
separate field for it.

### `GET /public/events/:orgSlug/:eventSlug/feedback`

`{ "title", "intro": null, "thankYouMessage", "open": true, "certificatesEnabled", "fields": [RegistrationField] }`
or `NOT_FOUND` unless the event is published, its form is open and the caller
may see the event (the audience rule of `GET /public/events/:orgSlug/:eventSlug`:
send the bearer token for an invite-only event). Submit with the existing
`POST /api/feedback`, **with the bearer token**: it opens an invite-only
event's form, and on a certificate form the signed-in user's own confirmed
registration gets the certificate token in the response (or, when the form gives
certificates only to guests who checked in and this guest did not,
`"certificateNotice": "checked-in-only"` with a null token; the feedback is
still stored). Without the bearer
the answer for an invite-only event is the same 400 as for an event without
an open form, and a typed `email` never returns a token: every address gets
the same answer and a matching registration's own address is emailed a link
to claim the certificate. Older app builds that post without the bearer get
that e-mail behaviour.

### Existing web endpoints reused unchanged

These keep their own response formats (not the mobile envelope):

- `GET /api/ticket/:token/status` and `GET /api/ticket/:token/events` (SSE) for the live ticket.
- `POST /api/feedback`.
- `GET /api/feedback/certificate/:token` (certificate JPEG).
- `POST /api/check-in/station` (cookie-based station proof; keep a per-station cookie jar).

Send both POSTs with `Content-Type: application/json` and without an `Origin`
header (native HTTP clients send none): anything else is answered `415`, and a
foreign `Origin` `403`, both as `{ "ok": false, "error": string }`. Bodies over
128 KiB (feedback) or 16 KiB (station) are answered `413`.

## Organiser (auth)

All routes take `:orgSlug` and resolve the organisation server-side. An event
is visible when the caller is a member of the organisation or holds a
collaborator grant on that event (as on the event dashboard); anything else,
including an id from another organisation, is `NOT_FOUND`. A visible event
without the needed permission is `FORBIDDEN`.

`EventPermissions = { "checkIn", "manageRegistrations", "sendEmails", "schedule", "manageFeedback", "manageRegistrationWindow", "judge" }`,
derived exactly as the event dashboard does: `checkIn` = organisation
OWNER/ADMIN or the event `CHECK_IN` grant; `schedule` = OWNER/ADMIN or
`PUBLISH_AND_SCHEDULE`; `judge` = OWNER/ADMIN or the `JUDGE` grant, on an
event with submissions switched on (the judging routes below);
`manageRegistrations`, `sendEmails`, `manageFeedback`
and `manageRegistrationWindow` = organisation OWNER/ADMIN (the website's email,
feedback-settings and event-edit actions are admin-only). The shared RSVP cores
also accept the event's `MANAGE_REGISTRATIONS` grant, as the web guest list
does, but `manageRegistrations` stays admin-only in this contract version (see
[Permissions](PERMISSIONS.md#mobile-api)). The flags only hide controls; every
mutation is re-checked server-side.

`EventCounts = { "confirmed", "waitlisted", "pending", "checkedIn", "capacity|null", "capacityUsed" }`,
returned only when the caller has `manageRegistrations` or `checkIn`, else `null`.
`capacityUsed` is what `capacity` is compared with: it equals `confirmed`
minus crew tickets ([Event crew](CREW.md), which never take a place) on
individual events, and on team events counts confirmed teams plus confirmed
solo registrants (`confirmed` stays a count of people, crew included). Show
`capacityUsed / capacity` for fill, not `confirmed / capacity`.

### `GET /orgs/:orgSlug/events?filter=upcoming|past|all`

Members see the organisation's standalone events (any status); collaborators
only their granted events. Upcoming is soonest first, the others newest first,
up to 200.
→ `{ "events": [EventSummary & { "counts": EventCounts|null, "myPermissions": EventPermissions }] }`.

### `GET /orgs/:orgSlug/events/:eventId`

`{ "event": EventSummary & { "privacyType", "registrationOpen", "registrationClosesAt|null", "registrationClosedReason|null", "registrationManuallyClosed", "feedbackOpen", "eventUrl", "shortUrl|null" }, "counts": EventCounts|null, "myPermissions": EventPermissions }`
(`registrationManuallyClosed`: sign-ups were closed from an app and can be reopened there).

### Guests

`Guest = { "rsvpId", "displayName", "email|null", "status", "checkedInAt|null", "registeredAt", "isGuest", "teamName"? }`
(`isGuest`: the registration has no Yuyu account; `teamName`: on `TEAM` events,
the guest's team, absent for solo registrants). Guest rows never include
ticket tokens.

- `GET …/guests?status=ALL|CONFIRMED|WAITLISTED|PENDING_APPROVAL|REJECTED&checkedIn=any|yes|no&q=&cursor=&limit=`
  (limit 1–100, default 50, newest first) → `{ "guests": [Guest], "nextCursor" }`.
  Requires `manageRegistrations` or `checkIn`.
- `GET …/guests/:rsvpId` → `Guest & { "answers": [{ "label", "value" }] }` (same permission).
- `POST …/guests/:rsvpId/approve` · `…/reject` · `…/promote` → the updated
  `Guest`. Same rules, capacity transaction, emails and audit as `approveRsvp`
  / `rejectRsvp` / `promoteFromWaitlist` (organisation admins). A guest who
  belongs to a team is refused with `TEAM_MEMBER` (teams change status only
  as a whole, see Teams below). A guest in a family (a parent and the
  children registered with them on the web) moves with the whole family, as
  on the web: everyone in that status is approved, declined or promoted
  together, only when there are places for all of them (otherwise
  `CONFLICT` with a message), and the returned `Guest` is the one acted on.
  The app cannot act on one child alone; the web's "only this child" actions
  do. No DTO change.
- `POST …/guests/:rsvpId/reaccept` → the updated `Guest`. Reverses a decline
  (as `reacceptRsvp`; organisation admins): only a `REJECTED` guest, and only
  while the event is open. The guest becomes `CONFIRMED` when there is room
  and `WAITLISTED` otherwise (check the returned `status`), with the approval
  or waitlist email and a `RSVP_REACCEPTED` audit event. Any other status is
  `CONFLICT` ("Only declined registrations can be re-accepted."). Older apps
  that do not call it are unaffected; `approve` still accepts only pending
  requests. A member of a declined team is refused with `TEAM_MEMBER`.
- `POST …/guests` `{ "name", "email", "answers"? }` → `201` `Guest` (as `addManualRsvp`).
- `DELETE …/guests/:rsvpId` → `{ "undoId" }` (as `deleteRsvp`; the undo lasts five minutes).
- `POST …/guests/restore` `{ "undoId" }` → `null` (as `restoreRsvp`). `NOT_FOUND`
  unless the undo was created by the caller for this same event.

### Teams (`TEAM` events)

The web Guests → Teams view. Permission: `canManageRegistrationsFor`
(organisation OWNER/ADMIN or the event's `MANAGE_REGISTRATIONS` grant), the
same check as on the web; a visible event without it (for example a
`CHECK_IN`-only collaborator) is `FORBIDDEN`, and a `JUDGE`-only collaborator
gets `NOT_FOUND` like every organiser route.

`Team = { "id", "name", "status", "size", "minSize|null", "maxSize|null", "incomplete", "lookingForMembers", "leaderDisplayName|null", "members": [{ "rsvpId", "displayName", "isLeader", "checkedIn" }] }`
(`incomplete`: below `minSize`, cannot be approved). Organisers see full
names; no emails, answers, tokens or team links (use `GET …/guests/:rsvpId`
with a member's `rsvpId` for contact details).

- `GET …/teams?status=ALL|CONFIRMED|WAITLISTED|PENDING_APPROVAL|REJECTED|INCOMPLETE|LOOKING&q=&cursor=&limit=`
  (limit 1–100, default 50; oldest team first, opaque keyset cursor; `q` up to
  100 characters matches team names and members' names and emails, wildcards
  literal) → `{ "teams": [Team], "nextCursor", "counts": { "ALL", "CONFIRMED", "WAITLISTED", "PENDING_APPROVAL", "REJECTED", "INCOMPLETE", "LOOKING" } }`.
  The counts cover the whole event. The query is the dashboard's
  (`listEventTeamsForOrganiser`) on the `search` rate-limit bucket.
- `POST …/teams/:teamId/approve` · `…/reject` · `…/promote` → the updated
  `Team`. The whole team and every member RSVP change in one transaction under
  the event lock (`transitionTeamStatus`, shared with the dashboard through
  `lib/core/teamOrganiser.ts`), with one status email and webhook per member,
  a `TEAM_APPROVED` / `TEAM_REJECTED` / `TEAM_WAITLIST_PROMOTED` audit and the
  `rsvp` rate limit. Refusals: `TEAM_INCOMPLETE` (approve below the minimum
  size), `CAPACITY_FULL` (approve or promote with no free unit), `CONFLICT`
  (wrong status, event closed for approvals, or changed by another
  organiser), `NOT_FOUND` (a team of another event or organisation).

### Check-in (the event `CHECK_IN` permission, checked by the shared core)

`CheckInResult = { "rsvpId", "displayName", "email|null", "status", "alreadyCheckedIn", "checkedInAt|null", "checkInDetails": [{ "label", "value" }], "registrationDetails": [{ "label", "value" }], "teamName"? }`
`CheckInPreview = CheckInResult & { "gate": { "ok": true } | { "ok": false, "reason", "needsForce", "blocked"? } }`

- `POST …/check-in/preview` `{ "rawInput": "<QR payload, ticket URL or typed code>" }` or `{ "rsvpId" }` → `CheckInPreview`.
- `POST …/check-in` `{ "rawInput"?: "…", "rsvpId"?: "…", "force": false }`
  (exactly one of `rawInput`/`rsvpId`) → `CheckInResult`; `NEEDS_FORCE` when a
  waitlist override is possible (retry with `force: true`).
- `POST …/check-in/undo` `{ "rsvpId" }` → `null`.
- Contract 1.7.0, Add walk-in ([Features](FEATURES.md#on-the-spot-registration)):
  `GET …/check-in/walk-ins` → `{ "available", "questions": [RegistrationField], "placesTaken|null", "capacity|null", "full", "canOverride" }`.
  `available` is true only for an individual event outside a group whose
  entry takes walk-ins; `questions` are the ones marked Ask at the door;
  `canOverride` means this person manages registrations.
  `POST …/check-in/walk-ins` `{ "name", "email"?, "answers"?, "overrideCapacity": false, "day"? }`
  → `201` `{ "result": CheckInResult, "placesTaken", "capacity|null", "emailed" }`:
  the person is registered, confirmed and checked in in one transaction.
  `409 CAPACITY_FULL` when full (retry with `overrideCapacity: true` only when
  `canOverride`; overrides are audited), `409 CONFLICT` when walk-ins are off,
  the event isn't open or the email is already registered. The ticket token is
  never returned.
- `GET …/check-in/lookup?q=` (min 2 chars, max 12 rows) → `{ "rows": [Guest] }`.
  Matches guest names and emails and, on team events, team names (teams of the
  same event only, listing their members). Rows carry `teamName`.
- `GET …/check-in/stats` → `{ "confirmed", "checkedIn", "recent": [{ "rsvpId", "displayName", "checkedInAt" }] }` (ten latest).
- `GET …/check-in/roster` → `{ "generatedAt", "isGrouped"?, "rows": [Guest & { "ticketToken", "scanCodeHash", "ticketTokenHash", "passScanCode"?, "passScanCodeHash", "checkInDetails", "registrationDetails" }] }` (see "Roster hashes (contracts 1.4.0 and 1.12.0)" below) (rows carry `teamName` like `Guest`; `passScanCode` is present for event-group pass registrations. `isGrouped: true` appears only for events in an event group: a pass-shaped code that matches no row there should be checked online, and at events without `isGrouped` it is simply not found. Clients must ignore roster and row fields they don't know, such as `passScanCode` and `isGrouped` on older apps.)
  (as `downloadOfflineCheckInRoster`: confirmed, waitlisted and pending). Keep it
  in encrypted storage and delete it after the event.
- `POST …/check-in/sync` `{ "checkIns": [{ "rsvpId", "checkedInAt", "force", "clientMutationId"? }] }` (1–500)
  → `{ "syncedIds", "alreadyCheckedInIds", "failed": [{ "rsvpId", "error" }] }`
  (as `syncOfflineCheckIns`, same operating-window rule). Every item that
  needs a write counts against the caller's check-in rate limit (300 a
  minute, shared with scans); items beyond what is left come back in `failed`
  with "Too many check-ins to sync at once…" and nothing is written for them,
  so keep them queued and send them again a minute later. Items already
  checked in (for their day) are answered from one read, without a write and
  without counting. An item scanned before a later undo of the same person
  (and day) is not applied and comes back in `failed` with "This check-in was
  undone after it was scanned offline, so it wasn't applied…": show it like
  any other failed item. It is not in `completedMutationIds`. The comparison
  uses the item's `checkedInAt`, so it is only as accurate as the device's
  clock.

#### Roster hashes (contracts 1.4.0 and 1.12.0)

A registration can be scanned by three different codes, and a roster row
carries the SHA-256 of each exact raw value (UTF-8), as lowercase hex:

| Field | Hash of | Since |
| --- | --- | --- |
| `scanCodeHash` | The registration's check-in code (`yyp_t_` plus 27 characters): what its QR holds | 1.12.0 |
| `ticketTokenHash` | The ticket token, which QR codes issued before 1.12.0 hold. The token itself is never in a roster | 1.4.0 |
| `passScanCodeHash` | The event-group pass QR, for a pass registration. Since 1.12.0 it is always present: for an ordinary registration it repeats `scanCodeHash` | 1.4.0 |

Match a scan by parsing it exactly as for `rawInput`, hashing the result and
comparing it with all three hashes; store only the hashes.

The raw `ticketToken` and `passScanCode` fields of a roster row are
deprecated. Since 1.12.0 `ticketToken` holds the registration's **check-in
code**, never the ticket token: the ticket token opens and cancels a ticket,
which a check-in volunteer's device does not need, so it no longer leaves the
server in a roster. The field keeps its name and stays a required string, so
earlier apps decode it as before. The web offline desk receives only the
hashes.

**Earlier apps.** An app that matches by hash (contract 1.4.0 and later)
finds older QR codes through `ticketTokenHash`, and new ones because a
check-in code has the pass-code shape (`^yyp_[A-Za-z0-9_-]{26,40}$`) and its
hash is in `passScanCodeHash`. An app that matches the raw `ticketToken`
finds new QR codes offline; for an older QR it needs a connection, where
`rawInput` accepts both. At an event in an event group, such an app may
answer "check online" instead of "not found" for an unknown check-in code.

#### Per-day check-in (contract 1.1.0)

An event can turn on "Separate check-in for each day" (docs/DAILY_CHECK_IN.md):
each day of a multi-day event then has its own entry check-in. Everything
below is optional and appears only for those events, so 1.0.0 apps keep
working: they check people in for today and see `checkedIn` as today's count.

- `GET /orgs/:orgSlug/events/:eventId` adds `event.dailyCheckIn: true` and
  `event.checkInDays: [CheckInDay]`, where `CheckInDay = { "date": "YYYY-MM-DD", "number", "label" }`.
- `POST …/check-in/preview`, `POST …/check-in`, `POST …/check-in/undo` and
  `GET …/check-in/lookup` take an optional `day` (`YYYY-MM-DD`, one of the
  event's days; omitted means today). A day the event doesn't have is refused.
  `CheckInResult` adds `checkInDay` (the day it describes; `alreadyCheckedIn`
  and `checkedInAt` are for that day) and `firstCheckedInAt` (first entry on any day).
- `Guest` adds `dayCheckIns` (`{ "YYYY-MM-DD": "<time>" }` for each day
  checked in) on the guest list, guest detail and roster rows. What
  `checkedInAt` means differs by endpoint:
  - guest list and guest detail: the first entry on any day;
  - `GET …/check-in/lookup`: the check-in on the chosen day (`day`, or today);
  - roster rows: the check-in on `rosterDay`.

  Lookup and roster rows also add `firstCheckedInAt`, the first entry on any
  day. The guest list takes an optional `day` query, which makes
  `checkedIn=yes|no` refer to that day.
- `GET …/check-in/stats` keeps `checkedIn` and `recent` for today and adds
  `checkInDay`, `checkedInAnyDay` and `days: [CheckInDay & { "checkedIn" }]`.
- `GET …/check-in/roster` adds `dailyCheckIn`, `checkInDays`, `rosterDay`,
  `timezone` and `checkInDayStartMinute`, so the app can work out the day
  offline (local date in `timezone`, where a new day starts at
  `checkInDayStartMinute`, clamped to `checkInDays`). Row `checkedInAt` is the
  check-in on `rosterDay`; use `dayCheckIns` for other days.
- `POST …/check-in/sync` items take an optional `day` (the day chosen when
  scanning; omitted means the day `checkedInAt` falls on). One person may be
  queued once per day. The response adds `completedMutationIds`, and `failed`
  items carry `clientMutationId` and `day`, so the app clears its queue per item.

Per-day refusals are `CONFLICT` (409) with a message the app can show:
"You can't check in for a future day." (a check-in, or a synced item, for a
day after today's operating day) and "Check-in settings changed. Try again."
(the organiser changed the per-day setting or the event's dates while the
request was in flight; retry after refreshing the event). In a sync response
they appear as `failed` items; the item stays queued until it succeeds.

#### Main-entry note (contract 1.2.0)

At an activity of an event group (docs/EVENT_GROUPS.md, "Main-entry note"),
`CheckInResult` and `CheckInPreview` from `POST …/check-in/preview` and
`POST …/check-in` add `notAtMainEntryToday: true` when the group has a main
entry running today and the scanned pass has no check-in there today. Show it
as a small note; it never blocks the check-in. It is absent in every other
case (ordinary events, main-entry events, tickets without a pass, groups with
no main entry today), so earlier apps keep working. Offline rosters don't
carry it.

All check-in writes go through `commitCheckInProjection` /
`commitUndoCheckInProjection`, so the live ticket tears off exactly as for web
check-ins. History sources: `mobile-scan` (by `rawInput`), `mobile-manual` (by
`rsvpId`, and undo), `offline-sync`.

### Check-in lists and rooms (contract 1.9.0)

Custom check-in lists ("Swag", "Lunch – Day 1") and session lists
([Session check-in](SESSION_CHECK_IN.md#mobile-api)) at the signed-in desk.
Every route needs `checkIn` (`FORBIDDEN` without it) and goes through the
same core as the web list desk, which re-checks the event's `CHECK_IN`
access. A list, room or guest of another event, including another
organisation's, is `NOT_FOUND`. Lists are set up on the web; the app only
checks guests in and out. List check-ins never change entry check-in,
`checkedInAt` or the live ticket.

`CheckInList = { "id", "name", "requiresEntryCheckIn", "eventDay|null", "collected", "eligible", "session": null | { "id", "trackId", "trackName", "startDateTime", "endDateTime" } }`
(`eventDay`: per-day events, the day the list belongs to; `eligible`:
confirmed guests, or those already checked in at entry when the list needs
it; `session`: the programme session of a session list, at live times).
`RoomSession = { "listId", "sessionId", "title", "startDateTime", "endDateTime", "opensAt" }`.
`ListCheckInResult = { "listId", "listName", "rsvpId", "displayName", "email|null", "status", "alreadyCheckedIn", "checkedInAt", "entryCheckedInAt|null", "message", "session"? }`
(`checkedInAt`: when the guest was checked in to the list, the earlier time
when `alreadyCheckedIn`; `message`: "Checked in to Swag" or "Already checked
in to Swag at 10:42", show it as-is; `session` `{ "id", "title" }` only from
room mode).
`ListGuest = { "rsvpId", "displayName", "email|null", "status", "entryCheckedInAt|null", "listCheckedInAt|null" }`.

- `GET …/check-in/lists` → `{ "generatedAt", "lists": [CheckInList], "rooms": [{ "id", "name", "current": RoomSession|null, "next": RoomSession|null }] }`.
  The organiser's own open lists in their order, then open session lists of
  published sessions by live start; archived lists are left out. Rooms are
  the programme tracks with tracked sessions; `current` is the session a scan
  there goes to at `generatedAt`, `next` the next one to open. Refresh it
  about once a minute while a room screen is open (delays move the times).
  Uses the `search` rate limit.
- `POST …/check-in/lists/:listId` `{ "rawInput"?: "…", "rsvpId"?: "…", "force": false }`
  (exactly one of `rawInput`/`rsvpId`) → `ListCheckInResult`. Confirmed
  guests pass; the waitlist answers `NEEDS_FORCE` (retry with `force: true`);
  pending and declined guests, a guest not yet checked in at entry on a list
  that needs it ("Check this guest in at entry before marking them for
  Lunch.") and an archived list are `CONFLICT`; a valid pass not registered
  here is `NOT_REGISTERED`. A guest already in the list is answered with
  `alreadyCheckedIn: true` and nothing changes. Uses the check-in rate limit
  (shared with entry scans).
- `POST …/check-in/lists/:listId/undo` `{ "rsvpId" }` → `null`. `CONFLICT`
  when the guest is not in the list or the list is archived.
- `GET …/check-in/lists/:listId/lookup?q=` (2–200 characters, at most 12
  rows, wildcards literal) → `{ "rows": [ListGuest] }`.
- `GET …/check-in/lists/:listId/guests?filter=all|collected|notCollected&q=&cursor=`
  → `{ "guests": [ListGuest & { "eligible" }], "nextCursor", "counts": { "all", "collected", "notCollected" }|null }`.
  Confirmed guests plus anyone already in the list, in registration order,
  100 a page; `counts` (under the current `q`) comes with the first page
  only. A malformed cursor is `INVALID_REQUEST`.
- `POST …/check-in/rooms/:trackId` `{ "rawInput"?: "…", "rsvpId"?: "…", "force": false }`
  → `ListCheckInResult` with `session`. Room mode: the server picks the
  session open in the room now from its own clock and the live programme
  (from 15 minutes before a session's live start to its live end, delays
  included; where two overlap, the one that starts later), on every request.
  The app's clock and its idea of the running session are never used.
  Nothing open is `NO_SESSION` (409) with a message naming the next
  session; otherwise the same answers as a list. Undo with the result's
  `listId`.

History sources: `mobile-scan` (by `rawInput`) and `mobile-manual` (by
`rsvpId`, and undo), as for entry. Older apps never call these routes and
see `NO_SESSION` nowhere else. Offline list check-in is not available.

### Emails (organisation admins, as on the web)

- `GET …/broadcasts/meta` → `{ "templates": [{ "id", "group", "name", "description", "subject", "bodyHtml", "audience": { "statuses", "attendance" } }], "designs": [{ "id", "label", "description" }], "placeholders": ["{{name}}", …], "history": [{ "id", "subject", "design", "audience": { "statuses", "attendance" }, "recipientCount", "sentAt", "bodyHtml" }] }` (20 latest).
- `POST …/broadcasts/count` `{ "statuses": [...], "attendance": "ANY|CHECKED_IN|NOT_CHECKED_IN" }` → `{ "count" }`.
- `POST …/broadcasts/preview` `{ "subject", "body", "design" }` → `{ "subject", "html", "text" }`
  (server-rendered with example values and absolute image URLs; show it in a
  web view with JavaScript disabled).
- `POST …/broadcasts/test` `{ "subject", "body", "design" }` → `{ "to" }` (the caller's own verified inbox).
- `POST …/broadcasts` `{ "statuses", "attendance", "subject", "body", "design" }` → `201` `{ "broadcastId", "recipientCount" }`. Contract 1.5.0: send an `Idempotency-Key` header (8–100 of `A-Z a-z 0-9 - _`, a new one per message sent); a retry with the same key and message returns the broadcast already queued instead of emailing everyone twice, and the same key with a different message is `409 CONFLICT`. A malformed key is `400 INVALID_REQUEST`.

`design` is one of `classic`, `minimal`, `accent`, `photo`, `letter` (default
`classic`). Bodies are sanitised on the server with `sanitizeBroadcastHtml`;
editors should produce only the supported subset (p, strong, em, h2, h3, ul,
ol, li, blockquote, a, a.cta, br). Apps implement a short undo by delaying the
send call client-side.

### Day-of controls

- `GET …/schedule` (any organiser of the event, including a `CHECK_IN`-only
  collaborator) → `{ "generatedAt", "tracks": [{ "id|null", "name", "sessions": [ScheduleSession] }] }`.
  `ScheduleSession = { "id", "title", "type", "visibility": "DRAFT|PUBLISHED|HIDDEN", "startDateTime", "endDateTime", "delayMinutes", "effectiveStartDateTime", "effectiveEndDateTime", "speakers": [{ "id", "name", "headline|null", "organisation|null", "photoUrl|null" }] }`.
  Every session whatever its visibility, with planned times, its stored delay
  and the effective times after the delays of earlier sessions in the same
  track (`effectiveEventProgram`, as on the public page). Speakers are listed
  in session order whatever their visibility, without bios or links. The app
  keeps the last copy for offline use; `generatedAt` says how fresh it is.
  Before this change the route required `schedule` and returned only the
  planned fields; older apps ignore the new fields.
- `POST …/schedule/sessions/:sessionId/delay` `{ "delayMinutes": 0..1440 }` → `null`
  (as `setEventSessionDelay`; requires `PUBLISH_AND_SCHEDULE` or organisation admin).
- `POST …/feedback/state` `{ "open": bool }` → `{ "open" }`. Saves through the
  shared feedback-settings function with every other setting unchanged;
  organisation admins only. Opening needs at least one question (`CONFLICT` otherwise).
- `POST …/registration/state` `{ "open": bool }` → `{ "registrationOpen", "registrationClosesAt|null", "registrationClosedReason|null", "registrationManuallyClosed" }`.
  Closing stores the organiser's configured cutoff (fixed time or lead
  minutes) and sets `registrationClosesAt` to the earlier of now and the event
  start, so the event still satisfies the website's "close on or before the
  start" rule. Reopening is allowed only after such a close
  (`registrationManuallyClosed: true`, otherwise `CONFLICT`) and restores the
  stored cutoff exactly; if that cutoff has itself passed, the response says
  `registrationOpen: false` with the reason. Saving the event form on the
  website discards the stored cutoff (the form's value wins). Organisation
  admins only (the same permission as editing the event on the web), rate
  limited, revalidated and audited as `EVENT_REGISTRATION_CLOSED` /
  `EVENT_REGISTRATION_REOPENED`.

## Judging (judges)

The web judge workspace ([Hackathon judging](HACKATHON.md)). Who may judge is
`resolveJudgeContext`: organisation OWNER/ADMIN, or the event's `JUDGE`
grant (also a `JUDGE`-only collaborator, who has no other organiser route).
An event outside what the caller can see, including another organisation's,
is `NOT_FOUND`; an event the caller sees as an organiser without the right to
judge is `FORBIDDEN`; an event without submissions switched on is
`NOT_FOUND`. Every call re-resolves the judge, and the cores re-check
visibility, the judging status and the rubric inside their transactions.
Rate limits are the web judge actions' (`search` bucket for the list, `action`
for the rest).

Judges see project content and display names only: never entrant emails,
answers, ticket links, disqualification reasons or status, other judges'
scores or comments, results or ranks. A judge whose account owns a
registration of an entrant never sees or scores that project (conflict of
interest).

`JudgeSubmission = { "id", "title", "summary", "links": { "repo|null", "demo|null", "video|null" }, "entrantName", "teamName"?, "myReview": { "status": "NONE|DRAFT|SUBMITTED", "scoredCriteria" } }`
(`entrantName`: the team name, or a solo entrant's first name and last
initial; `teamName` only for teams; `DRAFT` once any score or comment is
saved). `Criterion = { "id", "name", "description", "weight", "maxScore" }`.
`JudgeSubmissionDetail = { "judgingStatus", "criteria": [Criterion], "submission": JudgeSubmission, "myScores": [{ "criterionId", "score" }], "myComment|null", "mySubmittedAt|null" }`.

- `GET …/judging/submissions?filter=all|todo|inProgress|reviewed&q=&cursor=`
  → `{ "judgingStatus", "submissions": [JudgeSubmission], "nextCursor", "counts": { "all", "todo", "inProgress", "reviewed" } }`.
  25 per page, oldest submission first (opaque keyset cursor). Only projects
  this judge may score: `SUBMITTED`, assigned unless the organisers let judges
  see all, no conflict of interest. `todo` includes `inProgress`. `q` (up to
  100 characters) matches the title, team name, or a solo entrant's first
  name. `counts` ignore the search.
- `GET …/judging/next` → `{ "next": JudgeSubmissionDetail|null, "remaining" }`:
  "Score next project" picked on the server (one the judge started, then the
  fewest submitted reviews, then the oldest). `next` is null when nothing is
  left or judging is not `OPEN`.
- `GET …/judging/criteria` → `{ "judgingStatus", "criteria": [Criterion] }`.
- `GET …/judging/submissions/:submissionId` → `JudgeSubmissionDetail`, with
  only the caller's own scores and private comment; `NOT_VISIBLE` for a
  project the caller may not score. Every judging route returns `NOT_FOUND`
  once the event no longer takes submissions.
- `PUT …/judging/submissions/:submissionId/scores` `{ "scores": [{ "criterionId", "score" }], "comment"?: "…" }`
  → `{ "scored", "total", "myReview": { "status", "scoredCriteria" } }`. Saves
  some or all scores (whole numbers, 0 to the criterion's `maxScore`, each
  criterion once) and, with `comment` (up to 2000 characters), the private
  comment as a draft; nothing is submitted. Refusals: `JUDGING_CLOSED`,
  `NOT_VISIBLE`, `INVALID_REQUEST` (unknown criterion or out of range).
- `POST …/judging/submissions/:submissionId/review` `{ "scores"?: […], "comment"?: "…" }`
  → `JudgeSubmissionDetail`. Saves `scores` first (as the web "Submit review"),
  then submits the review once every criterion is scored. Without `comment`
  the saved draft comment is kept. Refusals: `JUDGING_CLOSED`,
  `INCOMPLETE_SCORES` (scores already saved stay saved), `NOT_VISIBLE`.

Comments are private to organisers; judges cannot see each other's work.

## App links

Both association files are served without redirects and claim nothing until
configured:

- `GET /.well-known/assetlinks.json` — Android App Links for package
  `com.twilighty.yuyu`, from `ANDROID_APP_SHA256_CERT_FINGERPRINTS`
  (comma-separated `AA:BB:…` SHA-256 signing-certificate fingerprints); `[]`
  when unset. It only proves the domain; the app's manifest decides the paths.
- `GET /.well-known/apple-app-site-association` — iOS Universal Links for
  bundle `com.twilighty.yuyu`, served as `application/json` with no file
  extension, from `APPLE_APP_IDS` (comma-separated `TEAMID.com.twilighty.yuyu`);
  `{ "applinks": { "details": [] } }` when unset. It uses `components`, with the
  exclusions below listed before the claimed paths.

Both apps should open exactly these paths:

| Claimed | Meaning |
| --- | --- |
| `/ticket/*` | Attendee ticket |
| `/*/*/feedback` | Event feedback form |
| `/*/*` | Event page (`/:orgSlug/:eventSlug`) |

Never claimed (they stay in the browser), listed as exclusions before the
claims because Apple's `*` also matches `/`:

`/api/*`, `/_next/*`, `/.well-known/*`, `/dashboard` and `/dashboard/*`,
`/account` and `/account/*`, `/super-admin`, `/super-admin/*`,
`/super-admin-mfa`, `/login`, `/reset-password`, `/verify-email` (and their
sub-paths), `/join/*`, `/embed/*`, `/help`, `/help/*`, the bearer-link pages
`/team/*`, `/submit/*`, `/attend/*`, `/crew/*`, `/pass/*`, `/sponsor/*`,
`/speaker/*`, `/proposal/*`, `/my-data/*`, `/display/*`, `/follow/*`,
`/email/*`, `/cal/*` and `/oauth/*`, `/out/*`, the `public/` folders
`/brand/*` and `/landing/*`, `/*/calendar.ics`, `/*/g/*` (event groups) and
`/*/i/*` (series occurrences). After `/ticket/*`, every path of four or more
segments is excluded, then `/*/*/feedback` is claimed, then every path of
three or more segments (programme, sessions, check-in, door, results and
the rest) is excluded, and only then `/*/*` is claimed, so the association is
in effect an allow-list. `tests/unit/mobile-app-links.test.ts` walks `app/`
and fails when any route is claimed other than these three.

Event short links (`/:shortCode`, seven characters with at least one uppercase
letter) are **not** claimed: Apple's patterns cannot require the uppercase
letter, so a `/???????` pattern would also capture seven-character
organisation pages. A short link opens the website, which redirects to the
event page; apps that receive a short code another way can resolve it with
`GET /public/short/:code`.

For the Android manifest, declare the three claimed shapes (for example
`android:pathPrefix="/ticket/"` and `android:pathAdvancedPattern` entries for
`/[^/]+/[^/]+` and `/[^/]+/[^/]+/feedback`), and in the activity reject the
excluded first segments above (`api`, `_next`, `.well-known`, `dashboard`,
`account`, `super-admin`, `super-admin-mfa`, `login`, `reset-password`,
`verify-email`, `join`, `embed`, `help`, `team`, `submit`, `attend`, `crew`,
`pass`, `sponsor`, `speaker`, `proposal`, `my-data`, `display`, `follow`,
`email`, `cal`, `oauth`, `out`, `brand`, `landing`) and the second segments
`g`, `i` and `calendar.ics` by handing the URL back to the browser, since
manifest filters cannot express exclusions.
