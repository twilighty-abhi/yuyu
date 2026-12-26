# Organisation email templates

Owners and admins can redesign the emails Yuyu sends for their organisation:
one **layout** (the frame around every email) and the content and subject of
each organisation email. Anything an organisation does not design keeps
Yuyu's built-in email. The user guide is the help article
`organisations/email-templates`. AI agents drafting templates should use the
[agent reference](agents/email-templates.md), whose kind and value tables are
generated from the catalogue and whose examples are checked by a unit test.

## What can be designed

`lib/emailTemplates/catalog.ts` lists the kinds, their values (with samples
for the preview) and the value each one cannot work without:

| Kind | Sent by | Required value |
| --- | --- | --- |
| `registration-confirmed` | `rsvp-confirmation` / approved `rsvp-status` (CONFIRMED) | `ticketUrl` |
| `registration-waitlisted` | `rsvp-confirmation` (WAITLISTED) | — |
| `registration-pending` | `rsvp-confirmation` (PENDING_APPROVAL) | — |
| `registration-declined` | declined `rsvp-status` | — |
| `crew-ticket` | `rsvp-confirmation` for a crew ticket | `ticketUrl` |
| `registration-sign-in` | `registration-sign-in` | `eventUrl` |
| `event-invite` | `event-invite` | `eventUrl` |
| `attendance-check` | `attendance-check` | `yesUrl`, `noUrl` |
| `team-created` | `team-created` | `manageUrl` |
| `team-member-added` | `team-member-added` | `ticketUrl` |
| `group-booking` | `group-booking` | `manageUrl` |
| `submission-received` | `submission-received` | — |
| `submission-link` | `submission-link` | `submitUrl` |
| `results-published` | `results-published` | `resultsUrl` |
| `feedback-certificate` | `feedback-certificate` | `certificateUrl` |
| `follower-confirm` | `follower-confirm` ([Followers](FOLLOWERS.md)) | `confirmUrl` |
| `follower-new-event` | `follower-new-event` ([Followers](FOLLOWERS.md)) | `eventUrl` |
| `proposal-received` | `proposal-received` ([Call for speakers](SPEAKER_CALL.md#the-receipt)) | `manageUrl` (the private link, or the call page for a signed-in speaker; `privateLink` says which) |
| `proposal-accepted` | `proposal-accepted` ([Decisions](SPEAKER_CALL.md#the-emails)) | `respondUrl` (the private confirm link, or the call page for a signed-in speaker; `privateLink` says which) |
| `proposal-waitlisted` | `proposal-waitlisted` | none (`eventUrl` offered) |
| `proposal-rejected` | `proposal-rejected` | none (`eventUrl` offered) |
| `sponsor-portal-invite` | `sponsor-portal-invite` ([Sponsor portal](SPONSOR_PORTAL.md)) | `portalUrl` |
| `sponsor-share-kit` | `sponsor-share-kit` | `kitLink` |
| `sponsor-staff-pass` | `rsvp-confirmation` for a sponsor staff pass ([Sponsor portal](SPONSOR_PORTAL.md#staff-passes)) | `ticketUrl` |
| `speaker-portal-invite` | `speaker-portal-invite` ([Speaker portal](SPEAKER_PORTAL.md)) | `portalUrl` |
| `speaker-share-kit` | `speaker-share-kit` ([Speaker portal](SPEAKER_PORTAL.md#email)) | `kitLink` |
| `speaker-ticket` | `rsvp-confirmation` for a speaker ticket ([Speaker portal](SPEAKER_PORTAL.md#speaker-tickets)) | `ticketUrl` |
| `crew-shift-schedule` | `crew-shift-schedule` ([Volunteer shifts](VOLUNTEER_SHIFTS.md), **Send shift schedule**) | `shifts` (the shift list block) |
| `crew-shift-change` | `crew-shift-change` (a shift saved with **Email the crew on this shift**) | `shift` (the shift details block) |

Not designable: account mail (password reset, email verification, two-step
lockout notices) and co-organiser invitations, which belong to the instance
and carry no organisation; and organiser broadcasts, which already have their
own per-send designs (`lib/email/broadcastDesigns.ts`). Team declines are
queued without an organisation (`lib/teamUnits.ts`), so they always use the
built-in email.

## Storage

`OrganisationEmailTemplate` holds one row per organisation and kind
(`@@unique([organisationId, kind])`, cascade on organisation delete). `kind` is
a string checked against the catalogue, so a release can add kinds without an
enum value the previous release cannot read. `html` is stored sanitised;
`subject` is null for the layout; `accentColor` (`#rrggbb`) is used only on the
layout row. CHECK constraints bound the kind shape, HTML length (100,000
characters, under Gmail's ~102 KB clipping) and colour. No row means Yuyu's
email.

## Template language

`lib/emailTemplates/engine.ts`, pure and shared by the editor and delivery:

- `{{name}}` inserts a value. Three braces are accepted and behave the same:
  the value's **type** decides how it is written, never the braces.
- `{{#if name}}…{{else}}…{{/if}}` and `{{#unless name}}…{{/unless}}` test a
  yes/no switch or whether a value is non-empty.
- Unknown tags, unclosed or mismatched conditions are errors with line
  numbers.

Value types: `text` (HTML-escaped), `url` and `secretUrl` (absolute http(s)
only, otherwise empty), `imageUrl`, `html` (blocks built by Yuyu in
`lib/emailTemplates/blocks.ts`, every value inside escaped), `flag` (only for
conditions, never printed) and `color` (a valid hex or the default ink).
Subjects render as plain text: `html` and `secretUrl` values are refused there
and control characters and line breaks are removed.

## Sanitising and checking

`lib/emailTemplates/sanitize.ts` runs on every save, preview and test, and
again before every send:

1. Template tags are swapped for inert tokens so the sanitiser keeps them.
2. CSS is cleaned by linear scanners, comments and backslash escapes first so
   neither can spell a forbidden word: declarations with `expression()`,
   `javascript:`/`vbscript:`, `behavior`, `-moz-binding`, `image-set()` or a
   `url()` that is not absolute http(s) are dropped. In `<style>` blocks only
   plain rules and `@media`/`@supports` are kept; `@import`, `@font-face`
   (whose `unicode-range` can reveal text) and other at-rules are dropped, and
   so are rules that select on `href` or `src` (attribute selectors with
   background images could reveal a private link character by character).
3. `sanitize-html` keeps an email-safe allowlist (`lib/emailTemplates/allowlist.ts`;
   document, table, text and
   list tags, `img`, `a`, legacy `font`/`center`) with presentational
   attributes. Scripts, forms, frames, embeds, SVG, event handlers, external
   stylesheets, comments (including Outlook conditional comments), `<meta>`
   other than charset/viewport-like names, relative or protocol-relative links
   and images, and `data:` images are removed. Each kind of removal is listed
   for the editor as "Cleaned up when saved".
4. The cleaned source is parsed and every value's placement is checked with
   both branches of every condition expanded: links (`url`, `secretUrl`) only
   as a **whole** `href` or as visible text, images only as a whole `src`,
   blocks only between tags, colours only in `style`/`bgcolor`/`color` or a
   `<style>` block, plain text never in a URL, style, class or id attribute,
   and no value in a tag or attribute name. Condition tags (`{{#if}}`,
   `{{else}}`, `{{/if}}`) must sit between tags in plain text, never inside a
   tag, an attribute, a `<style>` block or the `<title>`: otherwise leaving one
   branch out at send time would produce different markup from the one
   checked. Conditions nest at most 20 deep, and at most 25 errors are
   reported. So an organisation can never append a recipient's private link to
   another address.
5. Required values must be **shown**, not only tested, and the layout must
   show `{{content}}`. A required value counts only where it is inserted as
   visible text or a link destination (`href`; not the `<title>`, a `<style>`
   block or another attribute), on a path that renders whenever the value is
   set: outside any condition, inside conditions on that same value
   (`{{#if ticketUrl}}`, or the `{{else}}` of `{{#unless ticketUrl}}`), or in
   both branches of a condition on another value (`shownWheneverSet` in
   `engine.ts`). Only testing it (`{{#if ticketUrl}}Ready.{{/if}}`), inserting
   it only in the `{{else}}` of its own `{{#if}}`, or only under a condition on
   another value is an error that names the value and says it must be shown.

Errors stop a save. Warnings (missing alt text; a full document that skips the
layout; a layout, or a complete email of an opt-out-able kind, without
`{{unsubscribeUrl}}`) and cleaned notes do not.

### The unsubscribe link

`event-invite`, `attendance-check`, `results-published` and
`follower-new-event` are emails people can unsubscribe from ([Email preferences](EMAIL_PREFERENCES.md)); their kinds
carry `optOut: true`. They and the layout offer `{{unsubscribeUrl}}`, a
`secretUrl` (whole `href` or visible text only) holding the recipient's
preferences page. The renderer passes it to the layout only for those kinds,
so in every other email it is empty and `{{#if unsubscribeUrl}}` hides the
link. All six layout presets include it. When a design leaves it out, the
check warns, and the sender (`withUnsubscribeFooter` in
`lib/email/unsubscribeLinks.ts`) adds Yuyu's footer line before `</body>`, so
an opt-out-able email always links to the preferences page; the
`List-Unsubscribe` headers are added by the sender whatever the design.

## Rendering and delivery

`lib/emailTemplates/render.ts` composes the email: the content (the
organisation's or the kind's **Standard** preset, which keeps Yuyu's built-in
wording) is rendered with the recipient's values, then placed in the layout
(the organisation's or the **Standard** layout, which reproduces Yuyu's frame
with the instance header and footer). Content that is a whole document
(`<html>` or `<body>`) is sent as it is. The plain-text part is generated from
the content. Each required value, exactly as rendered, must appear in the
rendered content (a link that is not a valid `http(s)` address renders as
nothing), and the content in the rendered layout. As a last layer the
finished HTML is sanitised again and every private link must appear only as
a whole `href` or visible text; otherwise the built-in email is sent. Checked templates are cached per process by a digest
of their source, so a large send checks each template once. Organisation values (`organisation`, `organisationUrl`,
`platformName`, `accentColor`, `accentTextColor`) always win over a kind's
values.

At delivery the outbox passes `OutboxMessage.organisationId` to each sender
(`lib/outbox.ts`), which calls `organisationEmail()` in
`lib/emailTemplates/store.ts`. That reads only the layout and the kind's row
for that organisation (one indexed query; nothing without an organisation) and
returns null, so the sender keeps its built-in HTML, when the organisation has
neither, when a template no longer passes its checks (for example one saved
before the required-value rule above, 2026-12-26, that only tested its link),
when a required value is empty or missing from the rendered email, or on any
error. Settings → Email templates marks a saved template that no longer
passes **Needs attention** (`needsAttention` from
`listOrganisationEmailTemplates`, the same `prepareTemplate` decision
delivery makes). It never throws and never logs template content or
values. Attachments such as the `.ics` invite are unchanged.

## Drafts from AI assistants

An AI assistant connected through MCP ([MCP](MCP.md#email-templates), roadmap
8.2 part B) can read the catalogue and the organisation's templates
(`list_email_template_kinds`, `get_email_template`), check a template
(`validate_email_template`, which runs `checkEmailTemplate` and saves
nothing) and save a **draft** (`save_email_template_draft`). It never saves
the template in use.

- **Storage.** `OrganisationEmailTemplateDraft`: one row per organisation and
  kind (`@@unique([organisationId, kind])`, a newer draft replaces the older),
  sanitised and checked on save exactly like a saved template, with the same
  CHECK constraints, and `savedByApiClientId` (set null when the client is
  deleted). Cascade on organisation delete. Delivery (`organisationEmail`)
  never reads it, so a draft changes no email.
- **Who.** An API client with `email_templates:write` in its own organisation
  (`saveEmailTemplateDraftForActor` in `lib/core/emailTemplateDrafts.ts`); a
  person saving through the same core needs `emailTemplates.manage`. A draft
  with errors is refused.
- **Review.** The list page marks the kind **Draft to review**. The editor
  shows **Draft from an AI assistant** with the API client's name and when it
  was saved. **Review draft** loads it into the editor (nothing is saved), so
  the live preview, checks and **Send test to me** work as for any change.
  Saving then puts it in use through the normal save, which removes the draft
  in the same transaction only if it is still the version reviewed (an
  assistant's newer draft stays for review). **Discard draft** deletes it.
  Both need `emailTemplates.manage`, like every editor action.
- **Audit.** `EMAIL_TEMPLATE_DRAFT_SAVED` (the API client as actor) and
  `EMAIL_TEMPLATE_DRAFT_DISCARDED` with the kind and size only; a save from a
  draft is `EMAIL_TEMPLATE_CREATED`/`UPDATED` with `fromAssistantDraft: true`.

## Editor

`/dashboard/:orgSlug/settings/email-templates` lists the layout and every kind;
`…/email-templates/:kind` is the editor (`components/email-templates/EmailTemplateEditor.tsx`):
presets (six layouts; Standard, Friendly and Short for each kind), `.html`
upload (300 KB read limit) and download, a value inserter, a brand colour for
the layout, a live preview rendered by the server (debounced, sandboxed
`srcdoc` iframe at desktop and phone widths, and the plain-text part), errors
with line links, **Send test to me** and reset.

## Security

- Owners and admins only (`canManageEmailTemplates`), resolved from the
  organisation slug on the server for every action; members, co-organisers and
  other organisations' admins are refused. AI assistants save drafts only,
  which a member holding the same permission reviews and saves (above).
- Rate limits: `emailTemplateManage` (30/min, saves and resets),
  `emailTemplatePreview` (120/min), `emailTemplateTest` (10/hour).
- Audited as `EMAIL_TEMPLATE_CREATED`, `EMAIL_TEMPLATE_UPDATED`,
  `EMAIL_TEMPLATE_RESET`, `EMAIL_TEMPLATE_TEST_SENT`,
  `EMAIL_TEMPLATE_DRAFT_SAVED` and `EMAIL_TEMPLATE_DRAFT_DISCARDED` with the
  kind and size only, never template text.
- Tests render sample values (no real links) and go only to the member's own
  verified address through the outbox kind `email-template-test` (listed in
  `OUTBOX_KINDS_ADDED_AFTER_1_0`).
- The preview runs in a `sandbox=""` iframe under the dashboard CSP, so no
  script in a draft can run.
