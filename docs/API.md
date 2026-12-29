# Machine API v1

[Documentation index](README.md)

Yuyu exposes a tenant-bound, machine-to-machine REST API under `/api/v1`: reads, and since roadmap item 7.1 a small set of [writes](#writes) through the same core as the dashboard. It is an application contract, not a generic Prisma API. The machine-readable contract is [`api-v1.openapi.yaml`](api-v1.openapi.yaml), with example responses in [`api-v1-fixtures/`](api-v1-fixtures/); `tests/unit/api-v1-contract.test.ts` checks the fixtures against the spec and the routes' Zod schemas, and that the spec lists exactly the implemented routes.

## Authentication

Organisation owners manage API clients at `/dashboard/:orgSlug/settings/api`. Each client belongs to one organisation and has explicit scopes. Credentials are returned once and only their SHA-256 digest is stored.

Send the credential in the standard bearer header:

```http
Authorization: Bearer <credential-shown-at-creation>
```

Store credentials in the consuming service's secret manager. Never put them in URLs, source control, analytics, monitoring tags, or logs. Rotation is zero-downtime: create a replacement credential, deploy it to the consumer, verify it, then revoke the old credential. Credentials can optionally expire, and disabling a client immediately rejects all of its credentials.

Invalid, expired, revoked, and disabled credentials all receive the same generic `401` response.

A well-formed credential whose id exists but whose secret is wrong (a mistyped, truncated or leaked value) also gets that `401`. Each one counts against the credential's `apiCredentialFailure` bucket (`lib/api/v1/credentials.ts`), and the first in each hour is audited as `API_CREDENTIAL_AUTH_FAILED` with the organisation, the credential and its client id only (never the presented value or the caller's address); it is listed on the super-admin Security page. The right secret is never refused because of earlier failures: the id travels inside the token, so a lockout would let anyone holding an old or partial token shut a working client out. Malformed values and unknown ids are refused before any lookup and are not counted. The same applies to credentials presented to `POST /api/mcp`.

## Scopes

| Scope | Capability |
| --- | --- |
| `events:read` | Read standalone event metadata belonging to the client's organisation |
| `participants:read` | Read the minimal confirmed-participant roster for an event belonging to the client's organisation |
| `participants:attendance:read` | With `participants:read`, filter the roster by attendance (`attendance=checked_in` or `not_checked_in`) and opt in to the `checkedInAt` timestamp with `include=attendance` |
| `series:read` | Read recurring series and their dates |
| `programme:read` | Read an event's published sessions and speakers, public fields only |
| `teams:read` | Read the teams of a team-registration event: name, status, size, looking-for-members flag |
| `feedback:read` | Read feedback totals per question: counts and numbers, never written answers |
| `registrations:read` | Read an event's registrations in every status: id, status, display name, registration time, team id, crew, walk-in and child flags |
| `participants:contact:read` | With `registrations:read`, add contact details with `include=contact`: the registration's email, and a child's parent |
| `participants:answers:read` | Read an event's registration questions, and with `registrations:read` add answers by question key with `include=answers` |
| `checkins:read` | Read an event's check-in changes since a cursor |
| `mcp:use` | Connect an AI assistant to `POST /api/mcp` ([MCP](MCP.md)). Grants no `/api/v1` route and no data by itself: each MCP tool also needs its own scope above, and the organisation's owner must turn MCP on and allow the tool's group |
| `registrations:write` | Register people for an event ([writes](#writes)) |
| `registrations:manage` | Approve, decline, promote from the waitlist and cancel registrations |
| `checkins:write` | Check registrations in and undo check-ins |
| `events:write` | Create draft events and edit drafts |
| `events:publish` | Publish an event |
| `email_templates:read` | MCP only: read the organisation's email templates and drafts and check a template (`list_email_template_kinds`, `get_email_template`, `validate_email_template`). No `/api/v1` route yet |
| `email_templates:write` | MCP only: save an email template draft for review (`save_email_template_draft`); never changes the emails Yuyu sends. No `/api/v1` route yet |

`participants:attendance:read` does not grant roster access by itself; it adds attendance to `participants:read` or `registrations:read`. Participant access does not include email, user IDs, registration answers, invitation data, feedback linkage, or ticket/check-in/certificate tokens.

The last four scopes return personal data about the people who registered, so grant them only to a service that needs them. Only the organisation owner can grant scopes, and each disclosure is recorded in the [personal data registry](PERSONAL_DATA.md#disclosures). Reads are not audited per request; granting and changing scopes is.

The five write scopes change data; their responses carry ids, statuses and times only, so none of them discloses personal data. `registrations:write` does reveal whether an address is already registered for an event (`ALREADY_REGISTERED`), as an organiser's own add does.

`series:read`, `programme:read`, `teams:read` and `feedback:read` hold no personal data about registrants ([Decisions](DECISIONS.md), 2026-12-25). Speakers appear only once the organiser sets them to **Published**, with the fields their public speaker page already shows. No scope returns ticket, check-in, certificate or other link tokens, and none will (owner decision, 2026-12-25).

## Endpoints

### List events

```http
GET /api/v1/events?limit=50&cursor=<cursor>
```

Requires `events:read`. The response contains explicit event fields and includes one-off events in every status (draft, published, hidden, and cancelled) owned by the authenticated organisation. Recurring series are read with `series:read` below.

Each event carries `registrationMode` (`INDIVIDUAL` or `TEAM`, see [Teams](TEAMS.md)) and `eventGroup`: `null`, or `{ "id", "role" }` with role `MAIN_ENTRY` or `ACTIVITY` when the event belongs to an [event group](EVENT_GROUPS.md). A grouped event takes registrations only through its group's pass, so clients should not offer registration for it; registration writes refuse grouped events with `PASS_REQUIRED`.

### Read an event

```http
GET /api/v1/events/:eventId
```

Requires `events:read`. Missing and cross-organisation IDs both return the same generic `404` response.

### List confirmed participants

```http
GET /api/v1/events/:eventId/participants?limit=50&cursor=<cursor>&attendance=checked_in&include=attendance
```

Requires `participants:read`. Only confirmed standalone-event RSVPs are returned, including event crew tickets ([Event crew](CREW.md)), which are confirmed registrations; team membership is not exposed. `attendance` accepts `all` (the default), `checked_in`, or `not_checked_in`. Filtering by attendance reveals who has checked in, so `checked_in` and `not_checked_in` also require `participants:attendance:read`; without it the request is refused with `403 INSUFFICIENT_SCOPE`. `include=attendance` returns the nullable `checkedInAt` timestamp and requires the same scope. For an event with separate check-in for each day ([Daily check-in](DAILY_CHECK_IN.md)), `checkedInAt` is the earliest check-in on any day and each participant also gets `dayCheckIns: [{ date, checkedInAt }]`, one entry per day they were checked in; other events never carry the field.

```json
{
  "data": [
    {
      "id": "example-rsvp-id",
      "displayName": "Participant name",
      "registeredAt": "2030-01-01T10:00:00.000Z",
      "checkedInAt": "2030-01-01T10:15:00.000Z"
    }
  ],
  "pagination": {
    "nextCursor": null
  }
}
```

### Series and dates

```http
GET /api/v1/series?limit=50&cursor=<cursor>
GET /api/v1/series/:seriesId
GET /api/v1/series/:seriesId/dates?limit=50&cursor=<cursor>&from=<iso>&to=<iso>
```

Requires `series:read`. Series are listed newest first in every status, with title, slug, description, the RRULE line they were made from (`recurrenceRule`, for display; the dates are authoritative), `durationMinutes`, time zone, capacity, status and privacy. Dates are listed earliest first with their id, start and end; `from` (inclusive) and `to` (exclusive) filter on the start time. Series invitations, schedule items and registrations are not returned.

### Programme

```http
GET /api/v1/events/:eventId/sessions?limit=50&cursor=<cursor>
GET /api/v1/events/:eventId/speakers?limit=50&cursor=<cursor>
```

Requires `programme:read`. Only sessions and speakers set to **Published** are returned, whatever the event's own status, with the fields the event website shows:

- A session has its title, slug, `descriptionHtml`, type, track (`id`, `name`), planned start and end, its own `delayMinutes`, the effective start and end the public programme shows (lateness carried from earlier sessions in the track, computed over the published sessions only), and the ids of its published speakers in their listed order. Sessions are ordered by start time, then id.
- A speaker has their name, slug, headline, organisation, `photoUrl` (as stored; a path starting with `/` is on the Yuyu instance), `bioHtml`, website, LinkedIn and X links, and the ids of their published sessions. Speakers are in the organiser's order.

`descriptionHtml` and `bioHtml` are the stored, sanitised HTML; sanitise them again before rendering. Drafts, hidden entries and sort internals are never returned.

### Teams

```http
GET /api/v1/events/:eventId/teams?limit=50&cursor=<cursor>&status=CONFIRMED
```

Requires `teams:read`. Teams of a team-registration event, newest first: id, name, status (`CONFIRMED`, `WAITLISTED`, `PENDING_APPROVAL` or `REJECTED`; `status` filters), `memberCount`, `lookingForMembers` and creation time. An individual-registration event answers an empty list. Member names, emails, the leader, join and management links, answers and submissions are not returned; read who is in a team with `registrations:read` (`teamId`).

### Feedback totals

```http
GET /api/v1/events/:eventId/feedback
```

Requires `feedback:read`. Totals for the event's feedback form ([Features](FEATURES.md), feedback):

```json
{
  "data": {
    "hasForm": true,
    "isOpen": false,
    "responseCount": 12,
    "lastResponseAt": "2030-03-02T08:00:00.000Z",
    "questions": [
      { "key": "overall", "label": "How was it?", "type": "RADIO", "answered": 12,
        "choices": [{ "label": "5", "count": 7 }, { "label": "4", "count": 5 }],
        "numeric": { "average": 4.58, "min": 4, "max": 5 } },
      { "key": "comments", "label": "Anything else?", "type": "TEXTAREA", "answered": 5, "choices": null, "numeric": null }
    ]
  }
}
```

Every current question is listed in form order. `answered` counts the responses that answered it. Choice questions (`SELECT`, `RADIO`, `MULTI_SELECT`, `CHECKBOX`) get a count per option (`Yes`/`No` for a checkbox); an answer that matches no option, for example after an option was renamed, is counted as `Other`, never copied. `NUMBER` questions, and single choices on a numeric scale such as `1` to `5`, get `numeric` (average, lowest, highest). Text, email, phone and date questions report `answered` only. Who responded, written answers and certificates are never returned. An event without a feedback form answers `hasForm: false` with empty totals.

### Registrations

```http
GET /api/v1/events/:eventId/registrations?limit=50&cursor=<cursor>&status=WAITLISTED&include=contact,answers
GET /api/v1/events/:eventId/registrations/:registrationId?include=attendance
```

Requires `registrations:read`. Registrations of a one-off event in every status (`CONFIRMED`, `WAITLISTED`, `PENDING_APPROVAL`, `REJECTED`; `status` filters), newest first. A cancelled or removed registration no longer exists, so it is not listed (the check-in feed below reports removals). Each registration has:

- `id`, `status`, `displayName` (the account's name, else the name given at registration), `registeredAt`;
- `teamId` (see `teams:read`) or null, `isCrew` ([Event crew](CREW.md)), `isWalkIn` (added at the door of an [event group](EVENT_GROUPS.md) event);
- `isChild` for a child a parent registered in the same form, and `guardianRegistrationId`, the parent's registration (null once that is removed).

`include` adds optional parts, comma-separated, each needing its own scope; asking without it is refused with `403 INSUFFICIENT_SCOPE`:

| `include` | Scope | Adds |
| --- | --- | --- |
| `attendance` | `participants:attendance:read` | `checkedInAt`, and `dayCheckIns` for events with [separate check-in for each day](DAILY_CHECK_IN.md) |
| `contact` | `participants:contact:read` | `contact: { email, guardianName, guardianEmail }`: the address the registration was made with (the account's, else the one typed in), and for a child the parent as they registered. The address of a [deleted person](PERSONAL_DATA.md#anonymised-values) is null |
| `answers` | `participants:answers:read` | `answers`: every answer by question key. Text, email, phone, single choices and dates (`YYYY-MM-DD`) are strings, several choices a list of strings in the question's option order (a typed-in "Other" last), numbers numbers and checkboxes booleans. Unanswered questions are left out |

```json
{
  "data": [
    {
      "id": "example-registration-id",
      "status": "CONFIRMED",
      "displayName": "Alex Example",
      "registeredAt": "2030-02-02T12:00:00.000Z",
      "teamId": null,
      "isCrew": false,
      "isWalkIn": false,
      "isChild": false,
      "guardianRegistrationId": null,
      "contact": { "email": "alex@example.test", "guardianName": null, "guardianEmail": null },
      "answers": { "tshirt_size": "L", "dietary_needs": ["Vegetarian", "No nuts"], "first_time": true }
    }
  ],
  "pagination": { "nextCursor": null }
}
```

Never returned: the ticket, check-in or certificate link, the user id, the registration's internal dedupe key, guardian consent, and the pass and booking behind an event-group registration (answers to an event group's questions belong to the booking and are not included).

### Registration questions

```http
GET /api/v1/events/:eventId/registration-fields
```

Requires `participants:answers:read`. The event's registration questions in form order: `key` (what `answers` are keyed by; it stays fixed once answers exist), `label`, `type`, `required`, `options` (choice questions, in order; null otherwise), `allowOther` (a choice question that accepts a typed-in answer) and `helpText`. An event without a form answers an empty list.

### Check-in changes

```http
GET /api/v1/events/:eventId/check-ins?limit=50&cursor=<cursor>
GET /api/v1/events/:eventId/check-ins?since=2030-03-01T00:00:00.000Z
```

Requires `checkins:read`. Every change to who is checked in, oldest first, in the order Yuyu recorded it:

- `CHECKED_IN` and `CHECK_IN_UNDONE`, from any desk, the door station, the apps or an offline device, with `day` for an event with separate check-in for each day (else null) and `source` (`online`, `offline-sync`, `venue-station`, `mobile-scan`, `mobile-manual`, `api` for a machine API write; more may be added);
- `REGISTRATION_REMOVED` when a registration is cancelled or removed: drop any check-in you hold for it (`source` and `day` are null).

Each change has its `id`, `registrationId`, `occurredAt` (when it happened: the scan time for a check-in, which an offline device can sync much later) and `recordedAt` (when Yuyu recorded it, the feed's order).

Changes are handed out about a minute after they are recorded. A check-in is recorded at the start of the transaction that writes it, and a transaction can finish a little later than one that started after it; waiting means a client that follows the cursor never misses a change. Unlike the collections, `pagination.nextCursor` is always set: store it and send it back as `cursor` on the next call, even when the page was empty, and keep going while `hasMore` is true. Without a cursor the feed starts at the beginning, or at `since` (changes recorded at or after that instant). Check-ins recorded before this feed existed are positioned by their scan time. Who scanned, names and tokens are never returned; read names with `registrations:read`.

## Pagination

Collections use opaque keyset cursors (the check-in feed's cursor works differently, see above). `limit` defaults to 50 and cannot exceed 100. Send the returned `nextCursor` unchanged to the same collection to fetch the next page; a cursor from another collection may be refused with `INVALID_REQUEST`. A null cursor means the collection is complete.

## Errors

Errors have one shape:

```json
{
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "The requested resource was not found."
  }
}
```

Defined codes are `INVALID_REQUEST`, `INVALID_CREDENTIAL`, `INSUFFICIENT_SCOPE`, `RESOURCE_NOT_FOUND`, `RATE_LIMITED`, and `INTERNAL_ERROR`, and for writes those under [Write errors](#write-errors). Rate-limited responses include `Retry-After`, as do `503 BUSY` write responses. API responses use `Cache-Control: no-store`.

## Tenant and security rules

- The organisation always comes from the authenticated API client. Caller-supplied organisation identifiers are not accepted.
- Resource queries include the authenticated organisation in the database predicate.
- API routes use explicit selects and validated DTOs; Prisma records are never serialized directly.
- The existing proxy/IP ceiling and a per-client distributed API limit both apply. Each route names its bucket: reads count against `apiRead` (600 a minute per client) and any method other than `GET`/`HEAD` always counts against `apiWrite` (60 a minute), whatever the route asks for (`lib/api/v1/limiter.ts`). Production remains fail-closed when Redis is unavailable. The API access page shows these limits and the email cap below.
- Normal reads update a throttled last-used timestamp but do not create an audit event per request. Every write is audited (see below).
- Client creation, scope changes, credential creation/revocation, and client status changes are audited without secrets or PII.
- Operational health and outbox endpoints retain their separate bearer-secret mechanisms.

Written feedback is not part of v1's contract.

## Writes

Roadmap item 7.1 ([Decisions](DECISIONS.md), 2026-12-25). Each write is a thin route over a shared core mutation in `lib/core/*`, called with an **API-client actor** (`lib/core/actor.ts`): the same function the dashboard and the mobile API call for a person, so capacity, waitlist, approval, duplicate, event-group, draft and status rules are identical.

| Write | Scope | Body |
| --- | --- | --- |
| `POST /api/v1/events/:eventId/registrations` | `registrations:write` | `email`, `name`, optional `answers` (by question key, typed as the registrations read returns them) and `notify` |
| `POST /api/v1/events/:eventId/registrations/:registrationId/approve` | `registrations:manage` | optional `notify`, `onlyThisPerson` |
| `POST /api/v1/events/:eventId/registrations/:registrationId/reject` | `registrations:manage` | optional `notify`, `onlyThisPerson` |
| `POST /api/v1/events/:eventId/registrations/:registrationId/promote` | `registrations:manage` | optional `notify`, `onlyThisPerson` |
| `POST /api/v1/events/:eventId/registrations/:registrationId/cancel` | `registrations:manage` | optional `withChildren` |
| `POST /api/v1/events/:eventId/registrations/:registrationId/check-in` | `checkins:write` | optional `day` (`YYYY-MM-DD`, per-day events; default today) and `force` |
| `POST /api/v1/events/:eventId/registrations/:registrationId/undo-check-in` | `checkins:write` | optional `day` |
| `POST /api/v1/events` | `events:write` | `title`, `description` (plain text), `startDateTime`, `endDateTime`, `timezone`, optional `location`, `isOnline`, `mapLinkUrl`, `capacity`, `privacyType`, `tags`, `registrationClosesAt` |
| `PATCH /api/v1/events/:eventId` | `events:write` | any of the create fields, at least one |
| `POST /api/v1/events/:eventId/publish` | `events:publish` | empty or `{}` |

Bodies are strict JSON objects (unknown fields are refused, at most 64 KB); writes take no query parameters. Times are ISO instants with `Z` or an offset, or wall-clock `YYYY-MM-DDTHH:mm` read in the event's `timezone`.

- **Registering** goes through `reserveRsvp` as an organiser's own add from Guests (`addManualRsvpForActor`): it may add someone to a draft or closed event, a full event waitlists them, an approval event leaves them pending, the same address twice is refused with `ALREADY_REGISTERED`, and answers are checked against the event's questions. The answer is `201` with `{ id, status, notified }`.
- **Approve, decline, promote and cancel** act on the person's whole family (a parent and the children registered with them) unless `onlyThisPerson`; a parent's cancellation needs `withChildren` (`HAS_CHILDREN`). Cancelling is the guest's own cancellation on their behalf: the place goes to the waitlist, declined and checked-in registrations stay, crew tickets and sponsor staff passes are refused. Team members are refused with `TEAM_MEMBER` (manage the team in Yuyu). The answer is the registration's `{ id, status, notified }` after the change, or `{ id, cancelled, childrenCancelled }`.
- **Event groups:** an event in an [event group](EVENT_GROUPS.md) refuses every registration write with `PASS_REQUIRED`; its registrations are passes, booked and managed through the group. Check-in works as for any event.
- **Check-in** records source `api` and the client in the door log (`CheckInEvent.actorApiClientId`), and the audit log (`CHECK_IN_RECORDED`, `CHECK_IN_UNDONE`). A registration that is not confirmed needs `force` (`NEEDS_FORCE`), which is recorded. The answer is `{ registrationId, alreadyCheckedIn, checkedInAt, day }` or `{ registrationId, undone, walkInRemoved, day }`. The event's door-operations card counts API check-ins as **Machine API**.
- **Events** are created and edited as drafts only: an event that is no longer a draft is refused with `DRAFT_ONLY` (checked again under the event row lock). The API edits only the fields above; cover images, venue coordinates, team and children settings, the page logo and tagline are left as they are. Publishing sets `Event.status` and releases the event website in one transaction, and never emails followers (an organiser announces from the dashboard). The answer is the full `Event`.
- **Audit and webhooks:** every change is audited with the client as actor (`actorApiClientId`, never a user) and fires the same webhooks as the dashboard, after commit.
- **No bearer links.** No write returns a ticket, check-in, certificate or pass code, or a person's name or email (owner decision, open question 8).

### Emails a write may send

A registration, approval, decline or promotion emails the guest only with `notify: true` (off by default): the email the organiser's own change sends, with the ticket link where it has one, goes to the guest and never to the client. Each client may ask for at most **200 such emails in 24 hours** (counted from the first; `apiConfirmationEmail` in `lib/rateLimit.ts`). One email is reserved before the change and given back when nothing was sent; past the cap the change is refused with `429 CONFIRMATION_EMAIL_LIMIT` and nothing changes, so the client can retry without `notify` or later. The API access page shows the cap.

### Idempotency

Every write needs an `Idempotency-Key` header: 1 to 255 visible ASCII characters, a new random value (such as a UUID) for each change. The first request with a key claims it and runs; its response is stored (`ApiIdempotencyKey`) for 24 hours.

- The same key with the same method, path and body (key order and spacing do not matter) answers with the stored status and body, with `Idempotent-Replayed: true`, and changes nothing. The route's scope and rate limit are still checked first.
- The same key with a different request is refused with `422 IDEMPOTENCY_KEY_REUSED`.
- While the first request is still running, a retry gets `409 IDEMPOTENCY_KEY_IN_USE` with `Retry-After: 1`. A first request that has not finished after five minutes is treated as abandoned and a retry runs.
- Successes and refusals (`2xx` to `4xx`) are stored; `429`, `503 BUSY` and server errors are not, so a retry with the same key runs again once allowed. A missing or malformed key, an unreadable body and a query string are refused before a key is claimed.
- Keys are per client: two clients may use the same value. Only a SHA-256 digest of the key and of the request is stored, with the response, which holds ids and statuses only. Expired keys are removed by the hourly retention pass (`lib/retention.ts`).

### Write errors

Writes use the same error envelope, with an optional `fieldErrors` object (field name → messages) for an invalid body, and these codes besides the ones above. A core refusal's UI-safe message is passed on in `message`, except for missing resources, which always answer the generic `404 RESOURCE_NOT_FOUND`, so another organisation's id looks exactly like a missing one.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Invalid body or field (see `fieldErrors`), missing `Idempotency-Key`, a query string; 413 for a body over 64 KB |
| 409 | `CONFLICT` | The change is not possible in the current state, for example approving a registration that is not pending; the reason is in `message` |
| 409 | `ALREADY_REGISTERED` | The address is already registered for the event |
| 409 | `PASS_REQUIRED` | The event is in an event group |
| 409 | `NEEDS_FORCE` | The registration is not confirmed; send `force` to check it in anyway |
| 409 | `HAS_CHILDREN` | A parent's registration with children; send `withChildren` |
| 409 | `TEAM_MEMBER` | The registration belongs to a team |
| 409 | `DRAFT_ONLY` | The event is not a draft |
| 409 | `IDEMPOTENCY_KEY_IN_USE` | A request with this key is still running |
| 422 | `IDEMPOTENCY_KEY_REUSED` | The key was used for a different request |
| 429 | `CONFIRMATION_EMAIL_LIMIT` | The client's email cap is reached; nothing changed. `Retry-After` gives the seconds until the cap's window ends |
| 503 | `BUSY` | The change raced another one (the event's places were busy, its check-in settings changed, or someone else changed the registration first). Nothing was saved and the key is not used up: retry the same request with the same key after `Retry-After` (1 second) |

## AI assistants (MCP)

A credential whose client has `mcp:use` can connect AI assistants to the organisation's MCP server at `POST /api/mcp`. The MCP read tools are thin wrappers over the reads on this page, with the same scopes, DTOs, cursors and tenant rules, and share the client's per-minute read limit. The tools that change data run the [writes](#writes) on this page for the client, with the same scopes, rules, audit and answers; they take an `idempotencyKey` argument that shares this page's idempotency store (an MCP call and the same API write with one key are one request when their values match after validation; MCP trims text arguments before fingerprinting, this API fingerprints the raw body) and count against the client's write limit. The organisation's owner turns MCP on and chooses the allowed tool groups under **Settings → AI assistants (MCP)**. `get_registration_counts` (counts by status, `registrations:read`) has no REST route yet. See [MCP](MCP.md).

Hosted assistants can also connect without an API client: a member signs in through OAuth and the assistant acts as them, with the same scope names counting only while the member's role allows the same data ([MCP](MCP.md#oauth-for-hosted-assistants-part-c)). Those access tokens work only at `/api/mcp`, never on `/api/v1`.
