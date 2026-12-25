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

`participants:attendance:read` does not grant roster access by itself. Participant access does not include email, user IDs, registration answers, invitation data, feedback linkage, or ticket/check-in/certificate tokens.

The last four scopes hold no personal data about registrants ([Decisions](DECISIONS.md), 2026-12-25). Speakers appear only once the organiser sets them to **Published**, with the fields their public speaker page already shows. No scope returns ticket, check-in, certificate or other link tokens, and none will (owner decision, 2026-12-25).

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

Requires `teams:read`. Teams of a team-registration event, newest first: id, name, status (`CONFIRMED`, `WAITLISTED`, `PENDING_APPROVAL` or `REJECTED`; `status` filters), `memberCount`, `lookingForMembers` and creation time. An individual-registration event answers an empty list. Member names, emails, the leader, join and management links, answers and submissions are not returned; a member list will need the registration scopes planned in [Roadmap 2027](ROADMAP_2027.md) 7.1.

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

## Pagination

Collections use opaque keyset cursors. `limit` defaults to 50 and cannot exceed 100. Send the returned `nextCursor` unchanged to the same collection to fetch the next page; a cursor from another collection may be refused with `INVALID_REQUEST`. A null cursor means the collection is complete.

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

RSVP workflow data in other statuses, participant contact information, registration answers, written feedback, check-in changes since a cursor, and machine writes are not part of v1's current contract yet ([Roadmap 2027](ROADMAP_2027.md) 7.1).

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
