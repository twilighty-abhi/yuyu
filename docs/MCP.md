# MCP server for organisations

[Documentation index](README.md) · [Machine API](API.md) · [Security](SECURITY.md)

Organisations can connect AI assistants (Claude, ChatGPT, IDE agents and other
MCP hosts) to Yuyu through the [Model Context Protocol](https://modelcontextprotocol.io).
The server is scoped to one organisation and to explicit capabilities, and it
reads through the same `lib/api/v1` functions as the machine API, so the API's
tenancy, scope and field rules hold for every tool. This page is the design
contract for roadmap item 8.2: part A (`feat/mcp-server`, the endpoint, the
settings and the read tools), part B (`feat/mcp-write-tools`, tools that
change data, run through the same `lib/api/v1` writes and `lib/core`
mutations as the machine API, and the email template tools) and part C
(`feat/mcp-oauth`, [OAuth for hosted assistants](#oauth-for-hosted-assistants-part-c)).

People-facing instructions are in the help centre at `/help/developers/ai-assistants`.

## Endpoint

```http
POST /api/mcp
Authorization: Bearer <machine API credential or OAuth access token>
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
2. **Credential.** A machine API credential ([API](API.md#authentication))
   or an OAuth access token ([part C](#oauth-for-hosted-assistants-part-c)):
   invalid, expired, revoked and disabled credentials and tokens, and tokens
   of people no longer in the organisation, all get the same
   `401 INVALID_CREDENTIAL`. Its `WWW-Authenticate` challenge names the
   [protected resource metadata](#discovery) (RFC 9728 section 5.1), so an
   OAuth client knows where to sign in:
   `Bearer realm="Yuyu MCP", resource_metadata="<origin>/.well-known/oauth-protected-resource/api/mcp"`,
   with `error="invalid_token"` when a value was sent. The organisation comes
   from the credential or the grant only; no tool takes an organisation
   argument.
3. **`mcp:use`.** Without it: `403 INSUFFICIENT_SCOPE`, with
   `WWW-Authenticate: Bearer … error="insufficient_scope", scope="mcp:use"`.
4. **Rate limit.** The request counts once against the machine API read
   bucket (`apiRead`, 600 a minute): per API client, shared with `/api/v1`, so
   MCP never adds to a client's budget; for OAuth, per member across all their
   grants. Production fails closed when Redis is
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

Tools that change data are offered only to an API client credential, never
to a member's OAuth grant (part C), whose scopes never include a write scope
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

## OAuth for hosted assistants (part C)

Hosted assistants (Claude and ChatGPT connectors, Claude Desktop, editors that
sign in by themselves) cannot be given a pasted credential. They connect with
OAuth 2.1 as the [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)
describes: Yuyu is both the protected resource (`/api/mcp`) and its
authorization server, at the instance origin. A member signs in, picks
**one** organisation where MCP is on and chooses what the assistant may read;
the assistant then acts as that member. Mutations are in
`lib/core/mcpOAuth.ts` (registration, consent, tokens, revocation) and
`lib/core/mcpConnections.ts` (lists and disconnecting); the routes, the
consent page and `app/actions/mcp-oauth.ts` are thin.

| Endpoint | What |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/api/mcp` (and `/.well-known/oauth-protected-resource`) | RFC 9728 protected resource metadata: `resource` = `<origin>/api/mcp`, `authorization_servers` = [`<origin>`], `scopes_supported`, `bearer_methods_supported` = `header` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata: issuer `<origin>`, `response_types_supported` = `code`, `grant_types_supported` = `authorization_code`, `refresh_token`, `code_challenge_methods_supported` = `S256`, the three client authentication methods, `authorization_response_iss_parameter_supported` |
| `POST /api/mcp/oauth/register` | RFC 7591 dynamic client registration |
| `GET /oauth/authorize` | The consent page (signed in) |
| `POST /api/mcp/oauth/token` | `authorization_code` with PKCE, `refresh_token` with rotation |
| `POST /api/mcp/oauth/revoke` | RFC 7009 revocation of the client's own grant |

### Discovery

`<origin>` is the configured `NEXT_PUBLIC_BASE_URL`, never a request header.
Outside production a missing setting falls back to the request's own origin;
production refuses to guess and the discovery and token routes answer `503`
(`temporarily_unavailable`). The documents are public and cacheable for five
minutes. The `resource` parameter (RFC 8707), when sent, must name
`<origin>/api/mcp` (a trailing slash is tolerated) at both the authorization
and the token endpoint; anything else is `invalid_target`. Tokens are only
ever accepted at `/api/mcp`.

### Registration

Anyone may register, as the specification expects: a registration grants
nothing until a member consents. `POST /api/mcp/oauth/register` takes JSON of
at most 32 KiB and is limited to 20 registrations an hour per client address
(`mcpOAuthRegister`). While 2,000 registrations across the instance have
never been used (`MCP_OAUTH_UNUSED_CLIENT_CEILING`, counted after the
metadata is checked), registration answers `503 temporarily_unavailable`
with `Retry-After: 3600` until the clean-up removes stale ones, and the
operators get one warning alert a day (`mcpOAuthRegisterCeilingAlert`).
Assistants that are already registered keep working.

- `redirect_uris`: 1 to 10 different URIs (duplicates count once; VS Code
  1.101 to 1.104 sent six), each at most 512 characters and at most 1,024
  together, each checked by `lib/mcp/oauth/redirectUris.ts` (below); one bad
  URI refuses the registration with `invalid_redirect_uri`.
- `token_endpoint_auth_method`: `none` (public client), `client_secret_post`
  or `client_secret_basic`; without one the RFC default
  (`client_secret_basic`) applies. A secret (`ymcs_…`, 256 bits) is returned
  once and stored only as a SHA-256 digest.
- `grant_types` may only list `authorization_code` (required) and
  `refresh_token`; `response_types` only `code`. Anything else is
  `invalid_client_metadata`. The answer always lists both grant types.
- `client_name` is cleaned (control, formatting and bidirectional characters
  removed, at most 80 characters) and shown as the assistant's own claim;
  `client_uri` is kept only when it is a plain https URL. `logo_uri`,
  `contacts`, policy links, `software_statement` and other metadata are
  ignored and never stored, so the consent page never loads another site's
  image.
- The `client_id` is public: `ymcc_` and 32 random bytes.

#### Redirect URIs

At registration each URI must be https (with a host, no user name or password
and no fragment), http on a loopback address only (`127.0.0.1`, `[::1]` or
`localhost`, RFC 8252 section 7.3), or a private-use scheme for a native app
in the reverse-domain form RFC 8252 section 7.1 asks for
(`com.example.app:/callback`: two or more dot-separated labels). A
single-word scheme is accepted only for the exact callback of a named MCP
client (`KNOWN_APP_REDIRECTS`): Cursor's
`cursor://anysphere.cursor-mcp/oauth/callback` (that authority, at that
path or below it). A scheme alone would reach every URI handler of the same
application, which the consent page cannot tell apart. VS Code registers
its `vscode.dev` https callbacks and a loopback port, never a `vscode:` URI.
Every other scheme is refused, so a script, document or OS handler scheme nobody listed
(`javascript:`, `data:`, `file:`, `ms-settings:`, `intent:`, browser
extensions) never passes. Reverse-domain schemes that belong to the
operating system or a browser (`x-apple.`, `com.apple.`, `android.`,
`ms-`, `chrome.` and the others in `OS_HANDLER_SCHEME_PREFIXES`) are refused
too, as are spaces, control characters and backslashes. Hosted assistants
(Claude, ChatGPT) use https callbacks and desktop tools a loopback port, so
they are not affected. At authorization and token time the presented URI
must equal a registered one character for character, except the port of a
loopback http URI (native apps pick a free port each time). The scheme rule
is applied again at authorization: a client registered before it with a
URI it now refuses gets Yuyu's error page ("no longer accepted by Yuyu")
and is never redirected, and a grant of a client none of whose URIs the
rule allows is no longer refreshed (`invalid_grant`; its access token ends
within the hour). [Production release](PRODUCTION_RELEASE.md) has a query
that lists such registrations.

### Consent

`GET /oauth/authorize` (`app/oauth/authorize/page.tsx`) checks the request in
this order (`checkAuthorizationRequest`):

1. An unknown `client_id`, or a `redirect_uri` the client did not register,
   is shown on Yuyu's page and never sent anywhere (RFC 6749 section
   4.1.2.1). A parameter sent twice makes the request invalid.
2. Signed-out people sign in and come back to the same request, before
   anything is sent to the client's address. Dynamic registration is open,
   so the page is never an open redirector for strangers (RFC 9700 section
   4.11.2).
3. Every other problem belongs back at the redirect URI with `error`,
   `state` and `iss`: `response_type` other than `code`
   (`unsupported_response_type`); a missing `code_challenge`, any
   `code_challenge_method` other than `S256` or a malformed challenge
   (`invalid_request`); a foreign `resource` (`invalid_target`); a malformed
   `scope` (`invalid_scope`). Unknown scopes are dropped; no `scope` asks for
   every scope. The signed-in member is redirected there only when they
   themselves have a working grant for that client (connected it, not
   revoked, still refreshable, current `sessionVersion`:
   `memberHasLiveMcpGrant`); that another account once consented counts
   for nothing, because anyone can register a client and consent with their
   own account. Otherwise the error is shown on Yuyu's page with a
   **Return to** link the member may follow
   (`authorizationErrorDisposition`). **Cancel** on a request with such an
   error follows the same rule.

The page shows the assistant's name (marked as its own claim, with its
declared home page), where the browser will go afterwards (the host, or the
app scheme, never the full URI), the member's organisations where MCP is on
(`loadConnectableOrganisations`), with the tool groups each owner allows, and
the requested scopes. The member picks exactly one organisation and may
untick any scope but `mcp:use`; scopes their role there does not allow are
shown, marked, and cannot be ticked. With no eligible organisation the page
says so and offers only **Cancel**.

**Allow** calls `approveMcpAuthorizationAction` (`action` rate limit), which
runs `approveMcpAuthorization`: it re-checks the whole request, the
membership and the organisation's switch, keeps only scopes the client asked
for and the role allows, then asks for:

- a fresh second factor when the account has two-step verification: an
  authenticator or recovery code, counted with the account's other attempts
  (`attemptSecondFactor`, surface `connect_assistant`, `lib/mfaLockout.ts`);
- otherwise a sign-in within the last 10 minutes (`lib/reauth.ts`), with a
  **Sign in again** link back to the same request.

It then stores a single-use authorization code (`ymco_…`, a SHA-256 digest
only, five minutes, bound to the client, the member, the organisation, the
scopes, the exact redirect URI, the PKCE challenge, the resource and the
account's `sessionVersion`), audits `MCP_CONNECTOR_AUTHORIZED` (scope names
only) and answers with the redirect URL (`code`, `state`, `iss`). The browser
goes there with `window.location`: a form redirect would be blocked by the
page CSP's `form-action 'self'`, and a native app's custom scheme is not a page.
**Cancel** sends `error=access_denied` and stores nothing.

### Tokens

`POST /api/mcp/oauth/token` takes `application/x-www-form-urlencoded` (at most
16 KiB, each parameter once), limited per client address (`mcpOAuthToken`,
60 a minute). Answers carry `Cache-Control: no-store`; errors are RFC 6749
error bodies with fixed descriptions, never a token or an exception's text.

- **Client authentication** must match the registration: a public client
  sends only `client_id`; a confidential one its secret by the registered
  method. Anything else is `401 invalid_client` (with a `Basic` challenge when
  Basic was tried).
- **`authorization_code`**: `code`, `redirect_uri` (exactly as in the
  authorization request) and `code_verifier` are required. The code is
  claimed before the verifier is checked, so exactly one request can use it
  and a wrong verifier burns it. A code presented again revokes the grant it
  produced (RFC 6749 section 4.1.2, audited `MCP_CONNECTOR_TOKEN_REUSED`).
  The account's `sessionVersion` and the membership are re-checked; a new
  grant replaces the same assistant's earlier grant for the same member and
  organisation.
- **`refresh_token`**: rotates the refresh token; the predicate on the
  presented digest makes concurrent refreshes single-winner. Presenting any
  refresh token the grant rotated away revokes the grant (audited
  `MCP_CONNECTOR_TOKEN_REUSED`), except the one the latest rotation replaced
  within 30 seconds (a lost response, or two processes of one assistant
  refreshing together), which is refused without revoking. A narrower
  `scope` may be asked for and stays narrower; a wider one is
  `invalid_scope`.
- **Lifetimes**: access tokens (`ymca_…`) one hour; refresh tokens
  (`ymcr_…`) 30 days from their last use; a grant ends 180 days after consent
  however often it is refreshed, and the member connects again. All values
  are 32 random bytes; only SHA-256 digests are stored. A grant is bound to
  the account's `sessionVersion`, so sign out everywhere, a password change
  or reset, turning two-step verification on or off and an email change end
  it.

`POST /api/mcp/oauth/revoke` revokes the grant behind an access or refresh
token of the authenticated client (audited `MCP_CONNECTOR_REVOKED`). Unknown
tokens and other clients' tokens get the same empty `200`.

### Scopes and permissions

An OAuth assistant acts as the member who connected it. Every request looks
the access token up with its grant, the account and the membership
(`lib/mcp/oauth/authenticate.ts`); the scopes it may use are the grant's
scopes intersected with what the member's **current** organisation
permissions allow (`effectiveMcpScopes`, `lib/mcp/oauth/scopes.ts`), and the
organisation's switch and tool groups apply as for API clients. Removing the
member, a role change, editing or archiving their custom role, or the owner
switching MCP off applies to the very next request.

| Scope | Counts while the member holds |
| --- | --- |
| `mcp:use` | `org.view` (any member) |
| `events:read` | `org.view` |
| `series:read` | `org.view` |
| `programme:read` | `org.view` |
| `feedback:read` | `events.manage` |
| `registrations:read` | `events.manage` or `guests.manage` (what stands in for the MANAGE_REGISTRATIONS grant on every event) |
| `participants:attendance:read` | `events.manage` or `guests.manage` |
| `participants:contact:read` | `events.manage` or `guests.manage` |
| `participants:answers:read` | `events.manage` or `guests.manage` |
| `teams:read` | `events.manage` or `guests.manage` |
| `checkins:read` | `events.manage` or `guests.manage` (what stands in for CHECK_IN) |

The scopes mirror what the member sees in the dashboard
([Permissions](PERMISSIONS.md)). Per-event co-organiser grants do not count:
the tools read the whole organisation, never one event. Write scopes,
`email_templates:read`, `participants:read` and any scope added later are
never granted through OAuth until this table lists them, so the part B tools
(changes and email templates) are for API client credentials only.

### Connected apps

- **Account → Connected apps** (`/account/connected-apps`) lists the
  member's working grants (assistant name, organisation, scopes, connected
  and last used) and disconnects them (`revokeOwnMcpConnection`, audited
  `MCP_CONNECTOR_REVOKED`, shown in Recent security activity).
- **Settings → AI assistants (MCP) → Connected members** lists the
  organisation's working grants with the member's name and email, and lets
  the owner (`mcp.manage`) disconnect any of them
  (`revokeOrganisationMcpConnection`, audited
  `MCP_CONNECTOR_REVOKED_BY_OWNER`). A grant of another organisation is
  answered as not found.
- Removing a member, or a member leaving, revokes their grants in that
  organisation in the same transaction, so rejoining does not restore them
  (`assistantConnectionsRevoked` in the audit metadata). Sign out
  everywhere, a password change or reset, turning two-step verification on
  or off, an email change and account deletion revoke all of a person's
  grants and unexchanged codes (`revokeMcpGrantsForUser`, directly or from
  `revokeUserBoundCredentials`). The lists also skip a grant whose
  `sessionVersion` is no longer the account's.

### Clean-up

The hourly retention pass runs `purgeMcpOAuthData` (`lib/mcp/oauth/cleanup.ts`):
authorization codes a day after they expire; grants once they can no longer
be refreshed, and revoked grants after 30 days (their refresh-token history
goes with them); registrations never used within three hours of
registering, or unused for 90 days, that hold no grant and no code.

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
- **OAuth.** Authorization code with PKCE S256 only; no implicit, password
  or client-credentials grant. Codes, access tokens, refresh tokens and
  client secrets are random 256-bit values stored as SHA-256 digests, never
  logged, audited or put in an error. Redirect URIs are matched exactly, and
  an unverified one is never redirected to. Consent needs a fresh second
  factor or sign-in, and is limited to one organisation where the member is
  a member and MCP is on.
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

For OAuth: `McpOAuthClient` is not personal (the assistant's own declared
name, home page and redirect URIs; no contact or logo is stored).
`McpOAuthGrant` is personal: it is in the personal export as
`connectedApps` (assistant name, organisation, scopes and dates, never a
digest), deleted with the account, and purged as above.
`McpOAuthAuthorizationCode` and `McpOAuthRefreshTokenHistory` hold digests
only, are excluded from the export and go with the account or the grant.

## Tests

OAuth (part C):

- `tests/unit/mcp-oauth.test.ts`: bearer value shapes, prefixes and digests,
  PKCE (S256 only, verifier rules), grant state, redirect URI rules and
  matching, scopes against built-in and custom roles, the discovery
  documents parsed with the MCP SDK's schemas, the origin rule, form and
  client authentication parsing, the migration and this page.
- `tests/integration/mcp-oauth.db.test.ts`: the MCP SDK's OAuth client
  functions against the routes: discovery, registration rules, the full
  flow to tool calls as the member, refresh rotation, PKCE failures, redirect
  mismatch and unknown clients, code reuse, concurrent exchanges and
  refreshes, refresh-token reuse (latest and older), confidential clients,
  permissions intersected with scopes (member, custom role, demotion,
  archived role, tool groups, MCP off), cross-tenant consent and reads, MFA
  and fresh sign-in, a removed member, revocation by the member, the owner
  and the client, sign out everywhere, the personal export and clean-up.
- `tests/e2e/mcp-oauth.spec.ts`: a member allows an assistant on the consent
  page in the browser, the code is exchanged and the assistant lists tools;
  the member then disconnects it in Account → Connected apps.

Part A:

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
