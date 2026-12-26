# Machine API v1

[Documentation index](README.md)

Yuyu exposes a tenant-bound, machine-to-machine REST API under `/api/v1`. It is an application contract, not a generic Prisma API. The machine-readable contract is [`api-v1.openapi.yaml`](api-v1.openapi.yaml), with example responses in [`api-v1-fixtures/`](api-v1-fixtures/); `tests/unit/api-v1-contract.test.ts` checks the fixtures against the spec and the routes' Zod schemas, and that the spec lists exactly the implemented routes.

## Authentication

Organisation owners manage API clients at `/dashboard/:orgSlug/settings/api`. Each client belongs to one organisation and has explicit scopes. Credentials are returned once and only their SHA-256 digest is stored.

Send the credential in the standard bearer header:

```http
Authorization: Bearer <credential-shown-at-creation>
```

Store credentials in the consuming service's secret manager. Never put them in URLs, source control, analytics, monitoring tags, or logs. Rotation is zero-downtime: create a replacement credential, deploy it to the consumer, verify it, then revoke the old credential. Credentials can optionally expire, and disabling a client immediately rejects all of its credentials.

Invalid, expired, revoked, and disabled credentials all receive the same generic `401` response.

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

`participants:attendance:read` does not grant roster access by itself; it adds attendance to `participants:read` or `registrations:read`. Participant access does not include email, user IDs, registration answers, invitation data, feedback linkage, or ticket/check-in/certificate tokens.

The last four scopes return personal data about the people who registered, so grant them only to a service that needs them. Only the organisation owner can grant scopes, and each disclosure is recorded in the [personal data registry](PERSONAL_DATA.md#disclosures). Reads are not audited per request; granting and changing scopes is.

`series:read`, `programme:read`, `teams:read` and `feedback:read` hold no personal data about registrants ([Decisions](DECISIONS.md), 2026-12-25). Speakers appear only once the organiser sets them to **Published**, with the fields their public speaker page already shows. No scope returns ticket, check-in, certificate or other link tokens, and none will (owner decision, 2026-12-25).

## Endpoints

### List events

```http
GET /api/v1/events?limit=50&cursor=<cursor>
```

Requires `events:read`. The response contains explicit event fields and includes one-off events in every status (draft, published, hidden, and cancelled) owned by the authenticated organisation. Recurring series are read with `series:read` below.

Each event carries `registrationMode` (`INDIVIDUAL` or `TEAM`, see [Teams](TEAMS.md)) and `eventGroup`: `null`, or `{ "id", "role" }` with role `MAIN_ENTRY` or `ACTIVITY` when the event belongs to an [event group](EVENT_GROUPS.md). A grouped event takes registrations only through its group's pass, so clients should not offer registration for it; registration writes, when they are added, refuse grouped events with `PASS_REQUIRED`.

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

- `CHECKED_IN` and `CHECK_IN_UNDONE`, from any desk, the door station, the apps or an offline device, with `day` for an event with separate check-in for each day (else null) and `source` (`online`, `offline-sync`, `venue-station`, `mobile-scan`, `mobile-manual`; more may be added);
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

Defined codes are `INVALID_REQUEST`, `INVALID_CREDENTIAL`, `INSUFFICIENT_SCOPE`, `RESOURCE_NOT_FOUND`, `RATE_LIMITED`, and `INTERNAL_ERROR`. Rate-limited responses include `Retry-After`. API responses use `Cache-Control: no-store`.

## Tenant and security rules

- The organisation always comes from the authenticated API client. Caller-supplied organisation identifiers are not accepted.
- Resource queries include the authenticated organisation in the database predicate.
- API routes use explicit selects and validated DTOs; Prisma records are never serialized directly.
- The existing proxy/IP ceiling and a per-client distributed API limit both apply. Each route names its bucket: reads count against `apiRead` (600 a minute per client) and any method other than `GET`/`HEAD` always counts against `apiWrite` (60 a minute), whatever the route asks for (`lib/api/v1/limiter.ts`). Production remains fail-closed when Redis is unavailable.
- Normal reads update a throttled last-used timestamp but do not create an audit event per request.
- Client creation, scope changes, credential creation/revocation, and client status changes are audited without secrets or PII.
- Operational health and outbox endpoints retain their separate bearer-secret mechanisms.

Written feedback and machine writes are not part of v1's current contract yet ([Roadmap 2027](ROADMAP_2027.md) 7.1).

## Writes: the core actor (no routes yet)

The write routes are not built. What is built is the layer they will call: the core mutations in `lib/core/*` accept an **actor** (`lib/core/actor.ts`), either a signed-in user (every existing caller, unchanged) or an API client bound to one organisation ([Decisions](DECISIONS.md), 2026-12-25). For an API-client actor:

| Core mutation | Write scope it needs |
| --- | --- |
| Organiser-side registration through `reserveRsvp` (`addManualRsvpForActor`) | `registrations:write` |
| Cancel on the guest's behalf (`cancelRegistrationForActor`), approve, reject, promote from the waitlist | `registrations:manage` |
| Check in by registration id, undo a check-in | `checkins:write` |
| Create and edit a draft event | `events:write` |
| Publish an event | `events:publish` |

- These scopes are listed in `API_WRITE_SCOPES` and **cannot be granted yet**: they are not in `API_SCOPES`, so the settings page does not offer them and a stored client cannot hold one until its route ships.
- The organisation comes only from the credential. Another organisation's slug answers like an unknown one, and every event and registration is looked up inside the client's organisation.
- Every change is audited with `actorApiClientId` (never a user), counted against the client's `apiMutation` limit (60 a minute) and fires the usual webhooks. API check-ins and undos go into the door log with source `api` and the client's id, and into the audit log as `CHECK_IN_RECORDED` and `CHECK_IN_UNDONE`.
- A registration, approval, decline or promotion emails the guest only with `notify` (off by default), at most 200 such emails a day per client (`apiConfirmationEmail`, reserved before the change and given back when nothing was sent); over the cap the change is refused with `CONFIRMATION_EMAIL_LIMIT`. Capacity, waitlist, approval, duplicate and event-group (`PASS_REQUIRED`) rules all hold.
- Events are created and edited as drafts only (`DRAFT_ONLY` otherwise, re-checked under the event row lock); publishing is its own call.
- A check-in result never carries the ticket or pass code, whatever the route does with it.

## AI assistants (MCP)

A credential whose client has `mcp:use` can connect AI assistants to the organisation's MCP server at `POST /api/mcp`. The MCP tools are thin wrappers over the reads on this page, with the same scopes, DTOs, cursors and tenant rules, and share the client's per-minute read limit. The organisation's owner turns MCP on and chooses the allowed tool groups under **Settings → AI assistants (MCP)**. `get_registration_counts` (counts by status, `registrations:read`) has no REST route yet. See [MCP](MCP.md).

Hosted assistants can also connect without an API client: a member signs in through OAuth and the assistant acts as them, with the same scope names counting only while the member's role allows the same data ([MCP](MCP.md#oauth-for-hosted-assistants-part-c)). Those access tokens work only at `/api/mcp`, never on `/api/v1`.
