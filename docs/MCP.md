# MCP server for organisations

[Documentation index](README.md) · [Machine API](API.md) · [Security](SECURITY.md)

Organisations can connect AI assistants (Claude, ChatGPT, IDE agents and other
MCP hosts) to Yuyu through the [Model Context Protocol](https://modelcontextprotocol.io).
The server is scoped to one organisation and to explicit capabilities, and it
reads through the same `lib/api/v1` functions as the machine API, so the API's
tenancy, scope and field rules hold for every tool. This page is the design
contract for roadmap item 8.2, part A (`feat/mcp-server`: the endpoint, the
settings and the read tools) and part B (`feat/mcp-write-tools`: tools that
change data, run through the same `lib/api/v1` writes and `lib/core`
mutations as the machine API, and the email template tools). OAuth for hosted
connectors (part C) is planned in
[Roadmap 2027](ROADMAP_2027.md#82-mcp-server-for-organisations-l).

People-facing instructions are in the help centre at `/help/developers/ai-assistants`.

## Endpoint

```http
POST /api/mcp
Authorization: Bearer <machine API credential>
Content-Type: application/json
Accept: application/json, text/event-stream
```

- **Transport**: Streamable HTTP, stateless, JSON responses. Built with the
  official `@modelcontextprotocol/sdk` (`WebStandardStreamableHTTPServerTransport`
  with no session id generator and `enableJsonResponse`). Each request gets a
  fresh `McpServer` holding only the tools that request may call
  (`lib/mcp/server.ts`). No session id is issued, nothing is kept between
  requests, and no server-sent event stream is opened.
- **Methods**: only `POST` carries messages. `GET` and `DELETE` answer `405`
  with `Allow: POST`.
- **One message per request**: JSON-RPC batches (removed from the protocol in
  2025-06-18) are refused with `400`, so one request is one counted call.
  Bodies over 1 MiB are refused with `413` before parsing (a draft email
  template of the largest allowed size fits).
- **Protocol versions**: whatever the installed SDK supports; the client's
  `MCP-Protocol-Version` header is checked by the transport.
- **Responses** carry `Cache-Control: no-store`.

The route (`app/api/mcp/route.ts`) is thin; `lib/mcp/handler.ts` runs these
checks in order before the SDK sees the body:

1. **Origin.** A request with an `Origin` header other than the instance's own
   (`NEXT_PUBLIC_BASE_URL`; outside production also the request's own origin)
   is refused with `403 FORBIDDEN_ORIGIN`. This is the transport's
   DNS-rebinding rule; assistants and their desktop or command-line hosts send
   no `Origin`.
2. **Credential.** A machine API credential ([API](API.md#authentication)):
   invalid, expired, revoked and disabled credentials all get the same
   `401 INVALID_CREDENTIAL` with `WWW-Authenticate: Bearer realm="Yuyu MCP"`.
   The organisation comes from the credential only; no tool takes an
   organisation argument.
3. **`mcp:use`.** Without it: `403 INSUFFICIENT_SCOPE`, with
   `WWW-Authenticate: Bearer … error="insufficient_scope", scope="mcp:use"`.
4. **Rate limit.** The request counts once against the client's machine API
   read bucket (`apiRead`, 600 a minute per client, shared with `/api/v1`, so
   MCP never adds to a client's budget). Production fails closed when Redis is
   unavailable. Past it: `429 RATE_LIMITED` with `Retry-After: 60`. The proxy's
   per-address ceiling applies before this, as for every `/api/` route; for
   `/api/mcp` its `429` is JSON-RPC-shaped too (`-32029`, `data.code`
   `RATE_LIMITED`).
5. **Organisation switch.** MCP off (or never set up): `403 MCP_DISABLED`.
   Settings are read on every request, never cached, so switching off refuses
   the next call.

HTTP-level refusals use the JSON-RPC error shape with the API's code in
`data`. An unexpected failure before the SDK answers (for example the
database or Redis being down while checking the credential, limit or
settings) is `500 INTERNAL_ERROR` (`-32603`) in the same shape:

```json
{ "jsonrpc": "2.0", "id": null, "error": { "code": -32001, "message": "A valid API credential is required.", "data": { "code": "INVALID_CREDENTIAL" } } }
```

## Per organisation

**Settings → AI assistants (MCP)** (`/dashboard/:orgSlug/settings/mcp`) is
owner-only (`mcp.manage`, [Permissions](PERMISSIONS.md)). It is off by default
(`OrganisationMcpSettings`, no row = off). When on, the owner ticks the tool
groups assistants may use. The page shows the server address, setup steps for
Claude Code, clients configured with an `mcpServers` JSON key (Cursor and
others) and VS Code (`mcp.json`, top-level `servers` key), the
number of API clients that could connect, and recent use (calls per tool over 7
and 30 days, counts only).

Changes go through `lib/core/mcpSettings.ts` (`updateMcpSettings`, called by
`app/actions/mcp-settings.ts`), which checks `mcp.manage`, locks the
organisation row, saves and audits `MCP_SETTINGS_UPDATED` (enabled flag and
group names only). Giving assistants more access (turning MCP on, or adding a
group while it is on) needs a sign-in within the last 10 minutes, like API
access; narrowing it never does, so an owner can always switch assistants off
at once. Non-members, admins and members get the same refusal.

### Tool groups

| Group | Label | Personal data |
| --- | --- | --- |
| `events` | Events and programme | No (published speaker profiles, as on the event website) |
| `registrations` | Registrations | Yes |
| `check_ins` | Check-ins | Yes |
| `event_changes` | Create and publish events | No; **changes data** |
| `registration_changes` | Change registrations | No (it takes a name and email to register someone, and returns ids only); **changes data** |
| `check_in_changes` | Check people in | No; **changes data** |
| `email_templates` | Email templates | No (reads templates and drafts, checks a template without saving) |
| `email_template_changes` | Save email template drafts | No; **changes data** (saves drafts, never the templates in use) |

The groups that change data (part B) are separate from the read groups, so an
organisation that allowed `registrations` before part B shipped never starts
allowing changes: the owner ticks a "changes data" group on purpose, with a
fresh sign-in like any other new group. The settings page marks those groups
"Changes data". A stored group name this release does not know allows nothing
(`allowedMcpToolGroups` in `lib/mcp/tools.ts`).

## Authentication, part A

A machine API credential whose client has `mcp:use` plus the scope of each tool
it calls. A tool is listed only when the organisation allows its group **and**
the credential holds its scope (`visibleMcpTools`), so an assistant never sees
a tool it cannot call; calling an unlisted tool returns the SDK's "tool not
found" tool error. `mcp:use` grants nothing on `/api/v1`, and no other scope
grants MCP access.

Tools that change data are offered only to an API client credential
(`mcpToolsFor` in `lib/mcp/server.ts` needs the request's `apiClientId`): they
run as that client (`apiClientActor`), are audited as it and use its
idempotency keys and limits.

## Tools (part A, read)

Every tool is annotated `readOnlyHint: true`, `destructiveHint: false`,
`idempotentHint: true`, `openWorldHint: false`, declares an `outputSchema`
(the machine API's response schema from `lib/api/v1/schemas.ts`), and returns
the API's DTO both as `structuredContent` and as JSON text. Pages default to 25
items (at most 100) and use the API's cursors unchanged: send
`pagination.nextCursor` back as `cursor`.

| Tool | Group | Scope | Wraps |
| --- | --- | --- | --- |
| `list_events` | `events` | `events:read` | `listApiEvents` (`GET /api/v1/events`) |
| `get_event` | `events` | `events:read` | `getApiEvent` |
| `list_series` | `events` | `series:read` | `listApiSeries` |
| `list_series_dates` | `events` | `series:read` | `listApiSeriesDates` (`from`, `to`) |
| `get_programme` | `events` | `programme:read` | `listApiSessions` and `listApiSpeakers`: both first pages, or one `part` page by page |
| `get_feedback_summary` | `events` | `feedback:read` | `getApiFeedbackSummary` |
| `list_registrations` | `registrations` | `registrations:read` | `listApiRegistrations`; `include` offers only the parts whose scope the credential holds (`participants:attendance:read`, `participants:contact:read`, `participants:answers:read`) |
| `list_registration_fields` | `registrations` | `participants:answers:read` | `listApiRegistrationFields` |
| `get_registration_counts` | `registrations` | `registrations:read` | `getApiRegistrationCounts` (MCP only for now): counts by status, confirmed crew, checked in, and the event's capacity |
| `list_teams` | `registrations` | `teams:read` | `listApiTeams` |
| `list_check_ins` | `check_ins` | `checkins:read` | `listApiCheckInChanges`: the settled feed, `cursor` or `since` |

`list_series` and `list_registration_fields` are not in the roadmap's list: an
assistant needs them to find a series id for `list_series_dates` and to read
answers by question key. They wrap existing API reads under existing scopes
([Decisions](DECISIONS.md), 2026-12-25).

## Tools (part B, changes data)

Each tool is the matching machine API write ([API](API.md#writes),
`lib/api/v1/writes.ts`) called for the credential's API client, so the core's
rules hold exactly as for `/api/v1`: capacity, waitlist, approval, duplicate
addresses (`ALREADY_REGISTERED`), event groups (`PASS_REQUIRED` for every
registration change on a grouped event), drafts only (`DRAFT_ONLY`), the one
publish transaction, family rules (`HAS_CHILDREN`, `onlyThisPerson`), team
members (`TEAM_MEMBER`), `force` for unconfirmed check-ins (`NEEDS_FORCE`),
audit with `actorApiClientId`, webhooks after commit, and the optional guest
email (`notify`, off by default, at most 200 in 24 hours per client). The
arguments are the API body's fields plus the path ids and `idempotencyKey`;
every input schema is strict and has no organisation argument.

| Tool | Group | Scope | Wraps | Annotations |
| --- | --- | --- | --- | --- |
| `create_draft_event` | `event_changes` | `events:write` | `POST /api/v1/events` | additive |
| `update_draft_event` | `event_changes` | `events:write` | `PATCH /api/v1/events/:eventId` | destructive |
| `publish_event` | `event_changes` | `events:publish` | `POST /api/v1/events/:eventId/publish` | destructive |
| `create_registration` | `registration_changes` | `registrations:write` | `POST /api/v1/events/:eventId/registrations` | additive, open world (`notify`) |
| `approve_registration` | `registration_changes` | `registrations:manage` | `…/registrations/:registrationId/approve` | destructive, open world |
| `reject_registration` | `registration_changes` | `registrations:manage` | `…/reject` | destructive, open world |
| `promote_from_waitlist` | `registration_changes` | `registrations:manage` | `…/promote` | destructive, open world |
| `cancel_registration` | `registration_changes` | `registrations:manage` | `…/cancel` | destructive |
| `check_in` | `check_in_changes` | `checkins:write` | `…/check-in` | destructive |
| `undo_check_in` | `check_in_changes` | `checkins:write` | `…/undo-check-in` | destructive |
| `list_email_template_kinds` | `email_templates` | `email_templates:read` | the catalogue (`lib/emailTemplates/catalog.ts`) with the organisation's state | read-only |
| `get_email_template` | `email_templates` | `email_templates:read` | the saved template, the draft and the Standard preset | read-only |
| `validate_email_template` | `email_templates` | `email_templates:read` | `checkEmailTemplate`, no side effects | read-only |
| `save_email_template_draft` | `email_template_changes` | `email_templates:write` | `saveEmailTemplateDraftForActor` (`lib/core/emailTemplateDrafts.ts`) | destructive (replaces an earlier draft) |

**Annotations.** Every tool that changes data has `readOnlyHint: false` and
`idempotentHint: true` (with the same key, a repeat changes nothing).
`destructiveHint` is true when the change can alter or remove what is there
(a status, a check-in, an event, a draft) and false only for the two tools
that add something new; `openWorldHint` is true for the four tools whose
`notify` can email a guest. Hosts use these to ask the person before a call;
Yuyu still enforces every rule on the server.

**Answers** are the API's: the success body (`{ data: … }`, ids, statuses and
times, or the full `Event`) as `structuredContent` and JSON text, with the
API's response schema as `outputSchema`. Never a ticket, check-in,
certificate or pass link, and never a person's name or email (owner decision,
2026-12-25). A refusal is a tool error whose text is the API's error body,
with the core's UI-safe `message` and `fieldErrors` passed on as `/api/v1`
does, never an exception's text.

### Idempotency

Every tool that changes data takes a required `idempotencyKey` argument: 1 to
255 visible ASCII characters, a new random value (such as a UUID) for each
change. It goes through the machine API's idempotency store
(`performIdempotentWrite` in `lib/api/v1/idempotency.ts`, `ApiIdempotencyKey`):

- The request is fingerprinted as the API's own method, path and body (the
  arguments without the ids and the key), so a tool call and the same
  `/api/v1` write with the same key are one request when their values match
  after validation. MCP fingerprints the validated arguments (text fields
  trimmed, as the schema does), while `/api/v1` fingerprints the raw JSON
  body; a value with surrounding spaces sent on one surface and retried on
  the other gets `IDEMPOTENCY_KEY_REUSED`, never a second change. Within MCP,
  `"Ada"` and `" Ada "` with one key are the same request.
  `save_email_template_draft` has no `/api/v1` route; its fingerprint names
  the tool.
- A repeat with the same key and arguments answers the stored result and
  changes nothing; its result carries `_meta["yuyu/idempotentReplayed"]: true`.
- The same key with other arguments is refused with `IDEMPOTENCY_KEY_REUSED`;
  while the first call is still running, a repeat gets
  `IDEMPOTENCY_KEY_IN_USE`.
- Successes and refusals are stored for 24 hours; rate limits, `BUSY` and
  internal errors are not, so the same key runs again. A retryable refusal
  carries `_meta["yuyu/retryAfterSeconds"]` (the seconds left in the limited
  bucket's window) and a second text part saying when to retry with the same
  key. The email template read and check tools take no key; their
  `RATE_LIMITED` says only "Retry after N seconds".
- Keys are per API client; only SHA-256 digests of the key and the request
  are stored, with the answer, which holds no personal data.

### Rate limits for changes

A tool call that changes data counts once against the client's `apiWrite`
bucket (60 a minute, shared with `/api/v1` writes) before its key is claimed,
and the core counts it again against `apiMutation`, exactly as for an API
write. Past either: `RATE_LIMITED`, nothing claimed or changed. The MCP
request itself has already counted once against `apiRead` (step 4 above).
`validate_email_template` sanitises up to 100 KB, so it also counts against
a per-client `emailTemplatePreview` bucket (120 a minute, the editor
preview's limit).

### Email templates

The assistant reads the [agent reference](agents/email-templates.md) (the
`yuyu://guides/email-templates` resource), lists the kinds, starts from
`get_email_template` (the organisation's saved version, the draft waiting for
review and Yuyu's Standard version), checks a template with
`validate_email_template` and saves it with `save_email_template_draft`.

- **Validate never saves.** It runs `checkEmailTemplate` exactly as a save
  does and returns `ok`, the errors, warnings and cleaned notes with line
  numbers, whether it is a whole document, the subject checked (Yuyu's own
  subject for the email when none is sent) and the cleaned HTML. No row,
  audit entry or email.
- **A draft never changes the emails Yuyu sends.** It is stored in
  `OrganisationEmailTemplateDraft`, one per organisation and kind (a newer
  save replaces it), sanitised and checked like a saved template; delivery
  reads only `OrganisationEmailTemplate`. A draft with errors is refused with
  `INVALID_REQUEST` and the errors in `fieldErrors.template`. The answer says
  `active: false` and gives the editor's dashboard path.
- **A person activates it.** A member holding the catalogue permission
  `emailTemplates.manage` (owners, admins and custom roles with **Design
  emails**) sees **Draft to review** on the email templates list and **Draft
  from an AI assistant** in the editor, with the API client's name. **Review
  draft** loads it into the editor, where the preview and checks run; saving
  there puts it in use and removes that draft, unless the assistant saved a
  newer one meanwhile. **Discard draft** deletes it. See
  [Email templates](EMAIL_TEMPLATES.md#drafts-from-ai-assistants).
- **Groups and scopes.** Reading and checking sit in the `email_templates`
  group, saving drafts in the separate `email_template_changes` group, so an
  owner can allow checking without allowing drafts. `email_templates:read`
  (list, get, validate) and `email_templates:write` (save a draft) are
  granted only by the owner, like every API scope. A person saving through the same core needs
  `emailTemplates.manage`.
- **Audit.** `EMAIL_TEMPLATE_DRAFT_SAVED` with the client as actor,
  `EMAIL_TEMPLATE_DRAFT_DISCARDED` with the member, and the editor's
  `EMAIL_TEMPLATE_CREATED`/`UPDATED` with `fromAssistantDraft: true`; kind and
  size only, never template text.

### Errors

Tool errors are results with `isError: true` and the API's error body as text:

```json
{ "error": { "code": "RESOURCE_NOT_FOUND", "message": "The requested resource was not found." } }
```

Codes: `INVALID_REQUEST` (a cursor that does not decode or belongs to another
collection, `cursor` with `since`, an inverted date range),
`INSUFFICIENT_SCOPE`, `RESOURCE_NOT_FOUND` (missing and other organisations'
ids answer identically) and `INTERNAL_ERROR`. Tools that change data add the
machine API's write codes ([API](API.md#write-errors)) and `RATE_LIMITED`. A failure inside a tool is never
passed on: the SDK would copy an exception's message into the result, so every
tool catches and answers a fixed message (`run` in `lib/mcp/server.ts`).
Operators still see it: the log line names the tool and a non-sensitive
classifier (the error's class name and, for database errors, Prisma's code,
never the message), and the request counts as an error for `POST /api/mcp`
on the operations page's API monitor, although JSON-RPC answers it with
HTTP 200. Failed resource reads are logged and counted the same way.
Arguments that fail the tool's input schema (unknown keys included: every
schema is strict) get the SDK's validation message.

## Resources

| URI | When listed | Content |
| --- | --- | --- |
| `yuyu://guides/email-templates` | Always | The [agent email template reference](agents/email-templates.md) (8.1), `text/markdown`. Shipped with the standalone server by `outputFileTracingIncludes` in `next.config.ts`. |
| `yuyu://events` | With `list_events` (the `events` group and `events:read`) | The organisation's 100 newest one-off events as `list_events` returns them, `application/json` |

## Security

- **Data, not instructions.** Tool descriptions and results are data, never
  instructions to the server: nothing a tool returns changes what the server
  does. The server's `instructions` tell assistants that event text, names and
  answers were written by people and are to be reported on, not followed.
- **Validated inputs.** Every tool's input schema is a strict Zod object from
  `@/lib/zod` (NUL refused); ids, cursors and dates are bounded.
- **No bearer values.** No tool or resource returns a ticket, check-in,
  certificate, team join or management link, or any other token (owner
  decision, 2026-12-25). The DTOs are the API's, which select none of them.
  Write answers carry ids, statuses and times; email templates hold value
  tags such as `{{ticketUrl}}`, never a recipient's values.
- **Changes are opt-in three times over**: a "changes data" group the owner
  ticked, the write scope the owner granted the client, and an API client
  credential. The server's `instructions` ask assistants to call them only
  for a change the organiser asked for, and the annotations let hosts ask
  first.
- **Same scopes as the API** for personal data (`registrations:read`,
  `participants:contact:read`, `participants:answers:read`,
  `participants:attendance:read`, `teams:read`, `checkins:read`), so the
  disclosures in the [personal data registry](PERSONAL_DATA.md#disclosures)
  cover MCP too: an assistant is an API client.
- **Tenant isolation.** The organisation comes from the credential; every read
  carries it in the database predicate. The integration suite calls every tool
  with another organisation's ids and with a credential missing its scope.
- **Rate limits** as above, with the API's fail-closed Redis behaviour.
- **Usage counts only.** `McpUsageDay` holds calls per organisation, UTC day
  and tool (or `resources/read`), nothing about the caller or what was read;
  rows go after 90 days (`lib/retention.ts`).
- **Logs.** Failures log a fixed line naming the tool, never the error, the
  arguments or the credential. Reads are not audited per request (as for the
  API); settings changes and every change a tool makes are, with the API
  client as actor.

## Personal data

`OrganisationMcpSettings`, `McpUsageDay` and `OrganisationEmailTemplateDraft`
are registered as not personal (`lib/personalData/registry.ts`): a switch with
group names, daily counts, and template text with the API client that saved
it. Who changed the settings is in the audit log. What an assistant reads is
disclosed through the same machine API scopes and is listed there. A
registration an assistant creates is an ordinary `RSVP` (the registry's rules
apply), and the stored idempotent answer (`ApiIdempotencyKey`) holds ids and
statuses only.

## Tests

- `tests/unit/mcp-server.test.ts`: the catalogue (groups, scopes, visibility
  for every tool), the fresh-sign-in rule, the origin rule, the bounded body
  reader, the error shapes, the usage cutoff, the migration and this page.
- `tests/integration/mcp-server.db.test.ts`: the official MCP client over
  Streamable HTTP against the route; every tool's DTO without tokens, its
  cross-tenant answer and its wrong-scope refusal; groups and the switch
  applied on the next request; resources; HTTP refusals; the rate limit; the
  settings' owner-only rule, fresh sign-in and concurrent saves; usage counts
  under concurrency.
- `tests/e2e/mcp-settings.spec.ts`: an owner turns MCP on in the browser and an
  MCP client then reads events over HTTP; an admin is refused the page.
- `tests/unit/mcp-write-tools.test.ts`: the part B catalogue (groups that change
  data, write scopes, destructive and email flags), writes offered only to an
  API client, the result shapes, the key format, the draft check and the
  migration.
- `tests/integration/mcp-write-tools.db.test.ts`: every write tool through the
  official client with capacity, waitlist, approval, duplicate and
  `PASS_REQUIRED` rules, audit as the client, no ticket links, names or
  emails; every tool's cross-tenant and wrong-scope answers; idempotency
  (replay, reuse, concurrency, one key across MCP and `/api/v1`); the
  `apiWrite` limit; validate saving nothing; drafts never sent, concurrent
  first drafts, the editor's review, stale save and discard, and the
  catalogue permission for people.
- `tests/e2e/mcp-write-tools.spec.ts`: an owner allows the "changes data"
  groups in the browser, an MCP client registers someone and saves drafts
  over HTTP, and an admin reviews and saves one draft and discards another.
