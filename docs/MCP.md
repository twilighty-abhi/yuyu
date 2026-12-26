# MCP server for organisations

[Documentation index](README.md) · [Machine API](API.md) · [Security](SECURITY.md)

Organisations can connect AI assistants (Claude, ChatGPT, IDE agents and other
MCP hosts) to Yuyu through the [Model Context Protocol](https://modelcontextprotocol.io).
The server is scoped to one organisation and to explicit capabilities, and it
reads through the same `lib/api/v1` functions as the machine API, so the API's
tenancy, scope and field rules hold for every tool. This page is the design
contract for roadmap item 8.2, part A (`feat/mcp-server`). Write tools (part B)
and OAuth for hosted connectors (part C) are planned in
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
  Bodies over 1 MiB are refused with `413` before parsing.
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

A stored group name this release does not know allows nothing
(`allowedMcpToolGroups` in `lib/mcp/tools.ts`).

## Authentication, part A

A machine API credential whose client has `mcp:use` plus the scope of each tool
it calls. A tool is listed only when the organisation allows its group **and**
the credential holds its scope (`visibleMcpTools`), so an assistant never sees
a tool it cannot call; calling an unlisted tool returns the SDK's "tool not
found" tool error. `mcp:use` grants nothing on `/api/v1`, and no other scope
grants MCP access.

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

### Errors

Tool errors are results with `isError: true` and the API's error body as text:

```json
{ "error": { "code": "RESOURCE_NOT_FOUND", "message": "The requested resource was not found." } }
```

Codes: `INVALID_REQUEST` (a cursor that does not decode or belongs to another
collection, `cursor` with `since`, an inverted date range),
`INSUFFICIENT_SCOPE`, `RESOURCE_NOT_FOUND` (missing and other organisations'
ids answer identically) and `INTERNAL_ERROR`. A failure inside a tool is never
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
  API); settings changes are.

## Personal data

`OrganisationMcpSettings` and `McpUsageDay` are registered as not personal
(`lib/personalData/registry.ts`): a switch with group names, and daily counts.
Who changed the settings is in the audit log. What an assistant reads is
disclosed through the same machine API scopes and is listed there.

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
