# Email templates: reference for AI agents

[Agent references](README.md) · [Documentation index](../README.md) · [Email templates (for people)](../EMAIL_TEMPLATES.md)

This page is for AI agents that draft Yuyu organisation email templates:
coding agents working on Yuyu and assistants helping an organisation. It is
self-contained: if you follow it, your draft passes `checkEmailTemplate` and
renders well in mail apps. Every rule here was checked against the code in
`lib/emailTemplates/` (`engine.ts`, `blocks.ts`, `catalog.ts`, `sanitize.ts`,
`render.ts`, `management.ts`) and `lib/email/unsubscribeLinks.ts`, and every
worked example below is run through `checkEmailTemplate` by
`tests/unit/agent-email-template-guide.test.ts`.

The tables between `<!-- BEGIN:generated:… -->` and `<!-- END:generated:… -->`
markers are generated from the code by `npm run docs:agents`. Do not edit them
by hand; the unit test fails when they disagree with the code.

## 1. What you are making

An organisation has at most one **layout** and one **content template** per
kind. Anything it never designs uses Yuyu's built-in email.

| Part | What it is | Has a subject | Required value |
| --- | --- | --- | --- |
| Layout (kind `layout`) | The frame around every email: `<html>`, header, footer, brand colour. | No | `{{content}}` |
| Content template (one per kind, such as `registration-confirmed`) | The words and buttons of one email, placed where the layout has `{{content}}`. | Yes | The link the kind exists to deliver, if it has one; see [the kinds](#7-the-kinds) |
| Complete content email | A content template that contains `<html>` or `<body>`. It is sent as it is, without the layout. | Yes | As above |

- Only an organisation's owners and admins can save templates, in the app at
  Settings → **Email templates**. Your output is an HTML draft (and a subject
  for content kinds) that a person pastes or uploads there. You cannot make a
  template live yourself.
- A layout on its own changes only the look: kinds without their own content
  template use the kind's **Standard** content, which keeps Yuyu's wording.
- Write content templates as a **fragment** (no `<html>`, `<head>` or
  `<body>`) unless the organisation asks for a complete email that skips the
  layout. A complete email gets a warning, never an error.

## 2. The template language

`lib/emailTemplates/engine.ts`. It is small on purpose: values and
conditions only.

| Syntax | Meaning |
| --- | --- |
| `{{name}}` | Insert a value. Spaces inside the braces are allowed: `{{ event }}`. |
| `{{{name}}}` | The same as `{{name}}`. Three braces do **not** turn off escaping: the value's type decides how it is written. |
| `{{#if name}}…{{/if}}` | Keep the inside when the value is on (a `flag` that is `true`, or a value that is not empty or only spaces). |
| `{{#if name}}…{{else}}…{{/if}}` | One `{{else}}` per condition. |
| `{{#unless name}}…{{/unless}}` | The opposite of `#if`; may also have one `{{else}}`. |

- Names start with a letter and contain only letters and digits
  (`ticketUrl`, not `ticket_url` or `ticket.url`).
- Anything else that starts with `{{` is an error, including comments
  (`{{! … }}`), partials (`{{> … }}`), helpers (`{{#each}}`, `{{#with}}`) and
  a literal `{{` in your text. There is no escape for a literal `{{`.
- Every `{{#if}}` needs its `{{/if}}` and every `{{#unless}}` its
  `{{/unless}}`; mismatches are errors with a line number.
- A name the kind does not offer is an error. Use only the values listed for
  that kind (its own and the common values) or, in a layout, the layout values.
- Lists (children's tickets, event-group passes) are not loops: they arrive as
  ready-made `html` blocks (`{{childTickets}}`, `{{passes}}`).

## 3. Value types and where each may go

Every value has a type (shown in the tables in [section 7](#7-the-kinds)).
After sanitising, the check finds where each value lands, with **both**
branches of every condition expanded, and refuses a value in the wrong place.

| Type | Rendered as | Allowed | Refused |
| --- | --- | --- | --- |
| `text` | HTML-escaped text | Between tags; readable attributes such as `alt`, `title`, `aria-label`; the `<title>`; the subject | `href`, `src`, `style`, `bgcolor`, `color`, `background`, `class`, `id`, `width`, `height`; a `<style>` block |
| `url` | An absolute http(s) address, otherwise nothing | The **whole** `href` (`href="{{eventUrl}}"`); visible text; the `<title>`; the subject | Any other attribute; part of an `href`; a `<style>` block |
| `secretUrl` | An absolute http(s) address, otherwise nothing | The **whole** `href`; visible text | The subject; the `<title>`; any other attribute; part of an `href`; a `<style>` block |
| `imageUrl` | An absolute http(s) address, otherwise nothing | The **whole** `src` (or `href`); visible text | Part of a `src`; any other attribute; a `<style>` block |
| `html` | Markup built by Yuyu (or the email's content, for `{{content}}`) | Between tags only | Any attribute; the subject; the `<title>`; a `<style>` block |
| `flag` | Never printed | Only as a condition: `{{#if isReminder}}` | Anywhere as a value |
| `color` | A `#rgb`/`#rrggbb` colour, otherwise `#18181B` | `style`, `bgcolor` and `color` attributes; a `<style>` block; text | Any other attribute |

More placement rules:

- **Condition tags sit between tags.** `{{#if}}`, `{{else}}` and `{{/if}}`
  may not appear inside a tag, an attribute value, a `<style>` block or the
  `<title>`. Wrap the whole element instead:
  `{{#if location}}<p>{{location}}</p>{{/if}}`.
- **No value in a tag or attribute name** (`<h{{level}}>`, `<td {{attr}}>`).
- **Blocks go on their own line**, between block elements, not inside a
  `<p>`: `{{eventDetails}}`, `{{walletButtons}}`, `{{childTickets}}` and
  `{{passes}}` are `<div>` boxes, and a `<div>` inside a `<p>` breaks the
  paragraph in mail apps.
- **A link value that is not a whole `href` is removed or refused.** The
  sanitiser keeps an `href` only when it is exactly one value or an absolute
  `http(s):`, `mailto:` or `tel:` address (or starts with `#`). So
  `href="{{eventUrl}}?utm_source=email"` loses its `href` (and, for a required
  value, the email then fails its check), and
  `href="https://example.org/?next={{eventUrl}}"` is refused with "must be the
  whole link destination". Do not add tracking parameters or redirects.
- **Empty values.** A `url`, `secretUrl` or `imageUrl` that is empty or not an
  absolute http(s) address renders as nothing. Wrap optional links and images
  in `{{#if}}` so no empty `href` or `src` is left behind.

## 4. Private links (`secretUrl`)

A `secretUrl` value opens one person's ticket, registration, team page,
booking, answer page, submission page, certificate, sponsor or speaker portal, follow
confirmation or email preferences.
Anyone holding it can act as that person. That is why:

- It may only be a **whole link destination** or **visible text**. It can
  never be joined to another address, put in an image `src`, a `title` or
  `alt`, a `style`, a `<style>` block, the `<title>` or the subject, where it
  could leak to a third party (a redirect service, an image host) or into
  places mail apps show or log.
- After rendering, `verifyRenderedEmail` sanitises the finished email again
  and looks for each private link (also lower-cased, percent-decoded and by
  its last path segment) anywhere except a whole `href` or visible text. If it
  finds one, the organisation's design is not used for that email and Yuyu
  sends its built-in email instead.
- Yuyu's own blocks carry private links too (`{{childTickets}}`, `{{passes}}`,
  `{{walletButtons}}`); they are checked the same way.
- Show the link as text as well as a button when the email exists to deliver
  it (for example "Or copy this link: …"): some mail apps break buttons, and
  the plain-text part then still reads well.

## 5. The unsubscribe link and the footer fallback

<!-- BEGIN:generated:opt-out-kinds -->

Recipients can unsubscribe from 6 kinds: `event-invite`, `attendance-check`, `results-published`, `follower-new-event`, `crew-shift-schedule` and `crew-shift-change` (`optOut: true` in the catalogue, "Opt-out" in the [kinds table](#7-the-kinds)).

<!-- END:generated:opt-out-kinds -->

Those kinds and the layout offer `{{unsubscribeUrl}}`: a `secretUrl` holding
the recipient's email preferences page
([Email preferences](../EMAIL_PREFERENCES.md)).

- **Put it in the layout's footer, inside a condition:**
  `{{#if unsubscribeUrl}}<a href="{{unsubscribeUrl}}">Unsubscribe or change your email preferences</a>{{/if}}`.
  The renderer passes it to the layout only for the opt-out kinds; in
  every other email (tickets, team links, certificates) it is empty and the
  condition hides the link. Without the condition the link text would still
  show, without a link.
- **Complete content emails** of an opt-out kind skip the layout, so they need
  the link themselves. A content fragment of an opt-out kind may use it too,
  but its layout normally shows it already, so it would appear twice.
- **If a design leaves it out, it still works.** `checkEmailTemplate` warns
  (never refuses) when a layout, or a complete email of an opt-out kind, has
  no `{{unsubscribeUrl}}`. At send time `withUnsubscribeFooter`
  (`lib/email/unsubscribeLinks.ts`) looks for this email's unsubscribe token in
  the HTML; when it is missing it adds Yuyu's footer line ("Don't want these
  emails? Unsubscribe or change your email preferences.") before `</body>`,
  and adds the same line to the plain-text part when that lacks the address.
  A content fragment of an opt-out kind gets no warning: its layout carries
  the link.
- The `List-Unsubscribe` and `List-Unsubscribe-Post` (RFC 8058 one-click)
  headers are added by the sender whatever the design. You cannot change them.
- When the instance has no absolute `NEXT_PUBLIC_BASE_URL` (or no
  `MFA_ENCRYPTION_KEY`), emails go out without unsubscribe links rather than
  with `localhost` ones, so `{{unsubscribeUrl}}` is empty there too.

## 6. Layout and content

How `composeTemplatedEmail` (`lib/emailTemplates/render.ts`) builds an email:

1. The kind's **required** values must be non-empty, otherwise Yuyu's built-in
   email is sent.
2. The content (the organisation's template, or the kind's Standard preset) is
   sanitised, checked and rendered with the recipient's values. The common
   values `organisation`, `organisationUrl`, `platformName`, `accentColor` and
   `accentTextColor` always come from the organisation, never from the kind.
3. The subject is rendered as plain text (see [section 10](#10-the-subject)).
4. A fragment is placed where the layout (the organisation's, or the Standard
   layout) has `{{content}}`. A complete document is used as it is.
5. Each required value must really be in the rendered content (a link that
   is not a valid `http(s)` address renders as nothing), and the content must
   really be in the rendered layout. The finished HTML is then sanitised again
   and checked for private links ([section 4](#4-private-links-secreturl)).
   Any failure on the way means the built-in email, never a broken one.
6. The plain-text part is made from the **content** (not the layout), then
   "—" and the organisation's name are added. For a complete document it is
   made from the whole document.

Layout rules:

- `{{content}}` is required, between tags, normally inside a `<td>` or `<div>`.
- The layout cannot use the content values (`{{event}}`, `{{greeting}}`,
  `{{ticketUrl}}` …). It has its own list: `{{subject}}`, `{{organisation}}`,
  `{{organisationUrl}}`, `{{organisationLogoUrl}}`, `{{accentColor}}`,
  `{{accentTextColor}}`, `{{platformName}}`, `{{platformHeader}}`,
  `{{platformFooter}}` and `{{unsubscribeUrl}}`.
- A layout without `<html>` or `<body>` gets a warning and Yuyu wraps it in a
  plain page. Write a complete document.
- `{{organisationLogoUrl}}` is empty when the organisation has no logo (or the
  instance has no public address): `{{#if organisationLogoUrl}}<img …>{{else}}{{organisation}}{{/if}}`.
- Use `{{accentColor}}` for buttons and bands and `{{accentTextColor}}` (black
  or white, whichever contrasts better) for text on it. The owner picks the
  colour in the editor; you cannot set it in the HTML.

## 7. The kinds

A kind's **required** value is the reason the email is sent. Insert it as a
whole link destination (`href="{{ticketUrl}}"`) or visible text, and for a
block such as `{{shifts}}` or `{{passes}}`, on its own line. The check counts
a required value only where it is **inserted** and a reader sees it (visible
text, or an `href`; not the `<title>` or a `<style>` block), on a path that
renders whenever the value is set:

- outside any condition, or
- inside conditions on that same value: `{{#if ticketUrl}}…{{/if}}`, or the
  `{{else}}` of `{{#unless ticketUrl}}`, or
- in **both** branches of a condition on another value.

These do **not** count, and the check reports an error naming the value:
only testing it (`{{#if ticketUrl}}Your ticket is ready.{{/if}}`), only
inserting it in the `{{else}}` of its own `{{#if}}`, and only inserting it
under a condition on another value (`{{#if teamName}}…{{/if}}` without an
`{{else}}` that inserts it too). See
[the mistakes](#mistakes-the-check-catches). A template saved before this rule
existed is checked again before each send: if it fails, Yuyu's built-in
email is sent instead, and Settings → **Email templates** marks it
**Needs attention**.

<!-- BEGIN:generated:kinds -->

29 content kinds and the layout (`layout`). "Opt-out" kinds can be unsubscribed from and offer `{{unsubscribeUrl}}`.

| Kind | Label | Group | Required value | Opt-out | Default subject |
| --- | --- | --- | --- | --- | --- |
| `registration-confirmed` | Registration confirmed | Registration | `{{ticketUrl}}` | no | `RSVP Confirmed: {{event}}` |
| `registration-waitlisted` | Added to the waitlist | Registration | none | no | `RSVP Waitlisted: {{event}}` |
| `registration-pending` | Waiting for approval | Registration | none | no | `RSVP Pending Approval: {{event}}` |
| `registration-declined` | Registration declined | Registration | none | no | `RSVP Update: Declined - {{event}}` |
| `crew-ticket` | Crew ticket | Registration | `{{ticketUrl}}` | no | `You're on the crew for {{event}}` |
| `registration-sign-in` | Sign in to register | Registration | `{{eventUrl}}` | no | `Sign in to register · {{event}}` |
| `event-invite` | Event invitation | Invitations and attendance | `{{eventUrl}}` | yes | `You’re invited: {{event}}` |
| `attendance-check` | Are you still coming? | Invitations and attendance | `{{yesUrl}}`, `{{noUrl}}` | yes | `{{#if isReminder}}Reminder: are{{else}}Are{{/if}} you still coming to {{event}}?` |
| `team-created` | Team page link | Teams | `{{manageUrl}}` | no | `{{#if isNewLeader}}You now lead {{teamName}} · {{event}}{{/if}}{{#if isLinkReset}}New team page link for {{teamName}} · {{event}}{{/if}}{{#if isNewTeam}}Your team {{teamName}} · {{event}}{{/if}}` |
| `team-member-added` | Added to a team | Teams | `{{ticketUrl}}` | no | `You're on team {{teamName}} · {{event}}` |
| `group-booking` | Event group passes | Event groups | `{{manageUrl}}` | no | `{{#if isNewBooking}}You're registered: {{group}}{{/if}}{{#if isRepeatBooking}}Your registration for {{group}}{{/if}}{{#if isLostPasses}}Your passes for {{group}}{{/if}}` |
| `submission-received` | Project submitted | Hackathons and certificates | none | no | `Submission received · {{event}}` |
| `proposal-received` | Proposal received | Call for speakers | `{{manageUrl}}` | no | `Proposal received · {{event}}` |
| `proposal-accepted` | Proposal accepted | Call for speakers | `{{respondUrl}}` | no | `Your proposal was accepted · {{event}}` |
| `proposal-waitlisted` | Proposal waitlisted | Call for speakers | none | no | `Your proposal is on the waiting list · {{event}}` |
| `proposal-rejected` | Proposal not selected | Call for speakers | none | no | `About your proposal · {{event}}` |
| `submission-link` | Submission link | Hackathons and certificates | `{{submitUrl}}` | no | `Your submission link · {{event}}` |
| `results-published` | Results published | Hackathons and certificates | `{{resultsUrl}}` | yes | `Results are out · {{event}}` |
| `feedback-certificate` | Certificate link | Hackathons and certificates | `{{certificateUrl}}` | no | `Your certificate · {{event}}` |
| `sponsor-portal-invite` | Sponsor portal link | Sponsors | `{{portalUrl}}` | no | `Your sponsor portal for {{event}}` |
| `sponsor-share-kit` | Sponsor share kit | Sponsors | `{{kitLink}}` | no | `Your share kit for {{event}}` |
| `sponsor-staff-pass` | Sponsor staff pass | Sponsors | `{{ticketUrl}}` | no | `Your staff pass for {{event}}` |
| `speaker-portal-invite` | Speaker portal link | Speakers | `{{portalUrl}}` | no | `Your speaker portal for {{event}}` |
| `speaker-share-kit` | Speaker share kit | Speakers | `{{kitLink}}` | no | `Your speaker share kit for {{event}}` |
| `speaker-ticket` | Speaker ticket | Speakers | `{{ticketUrl}}` | no | `Your speaker ticket for {{event}}` |
| `follower-confirm` | Confirm following | Followers | `{{confirmUrl}}` | no | `Confirm you want news from {{organisation}}` |
| `follower-new-event` | New event for followers | Followers | `{{eventUrl}}` | yes | `New event from {{organisation}}: {{event}}` |
| `crew-shift-schedule` | Shift schedule | Crew | `{{shifts}}` | yes | `Your shifts for {{event}}` |
| `crew-shift-change` | Shift changed | Crew | `{{shift}}` | yes | `Shift changed: {{shiftTitle}} · {{event}}` |

<!-- END:generated:kinds -->

### Common values (every content kind)

<!-- BEGIN:generated:common-values -->

Every content kind can use these values; the layout has its own list, below.

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{greeting}}` | text | “Hello Priya,” or “Hello,” when no usable name was given | `Hello Priya,` |
| `{{name}}` | text | The recipient's name; empty when none was given (use it inside {{#if name}}) | `Priya` |
| `{{organisation}}` | text | Your organisation's name | `Riverside Makers` |
| `{{organisationUrl}}` | url | Your organisation's public page | `https://events.example.org/riverside-makers` |
| `{{platformName}}` | text | The name of this Yuyu site | `Yuyu Events` |
| `{{accentColor}}` | color | The brand colour chosen for your layout (for style attributes) | `#18181B` |
| `{{accentTextColor}}` | color | Black or white, whichever reads better on the brand colour (for button text) | `#ffffff` |

<!-- END:generated:common-values -->

### Layout values

<!-- BEGIN:generated:layout-values -->

Required: `{{content}}`. The frame around every email: header, colours and footer. Each email's content is placed where {{content}} appears.

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{content}}` | html (block) | Where each email's content goes (required) | (filled at send time) |
| `{{subject}}` | text | The email's subject line | `RSVP Confirmed: Community Tech Meetup` |
| `{{organisation}}` | text | Your organisation's name | `Riverside Makers` |
| `{{organisationUrl}}` | url | Your organisation's public page | `https://events.example.org/riverside-makers` |
| `{{organisationLogoUrl}}` | imageUrl | Your organisation's logo image; empty when none is uploaded (use {{#if organisationLogoUrl}}) | (empty) |
| `{{accentColor}}` | color | The brand colour chosen below (for style attributes) | `#18181B` |
| `{{accentTextColor}}` | color | Black or white, whichever reads better on the brand colour | `#ffffff` |
| `{{platformName}}` | text | The name of this Yuyu site | `Yuyu Events` |
| `{{platformHeader}}` | html (block) | This site's logo header, exactly as Yuyu's own emails show it | (filled at send time) |
| `{{platformFooter}}` | html (block) | This site's standard footer lines | a block built by Yuyu |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

<!-- END:generated:layout-values -->

### Values of each kind

<!-- BEGIN:generated:kind-values -->

### Registration

#### `registration-confirmed`: Registration confirmed

Sent to an attendee whose place is confirmed: on registering, on approval, and when promoted from the waitlist. Carries the ticket.

- Required: `{{ticketUrl}}`
- Default subject: `RSVP Confirmed: {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{teamName}}` | text | The team the registration belongs to; empty for individual registrations | `Night Owls` |
| `{{startsAt}}` | text | Start date and time in the event's time zone | `Sat, Mar 14, 2026, 10:00 AM GMT` |
| `{{endsAt}}` | text | End date and time in the event's time zone | `Sat, Mar 14, 2026, 4:00 PM GMT` |
| `{{location}}` | text | The venue, or “Online”; empty when not set | `Riverside Library, Hall B` |
| `{{eventDetails}}` | html (block) | A ready-made box with start, end and location | a block built by Yuyu |
| `{{calendarUrl}}` | url | Adds the event to Google Calendar (an .ics invite is attached as well) | `https://calendar.google.com/calendar/render?action=TEMPLATE&text=Community+Tech+Meetup` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private ticket and QR code. Only for a link (href) or shown as text | `https://events.example.org/ticket/sample-ticket` |
| `{{walletButtons}}` | html (block) | Add to Apple Wallet and Save to Google Wallet buttons for the ticket; empty when this site hasn't set up wallet passes | a block built by Yuyu |
| `{{childTickets}}` | html (block) | A box listing each child registered in the same form with their own ticket link; empty when there are none | a block built by Yuyu |
| `{{childrenNotAdded}}` | text | Explains why children in a repeated request were not added; usually empty | (empty) |

#### `registration-waitlisted`: Added to the waitlist

Sent when someone registers after the event is full and joins the waitlist.

- Required: none
- Default subject: `RSVP Waitlisted: {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{teamName}}` | text | The team the registration belongs to; empty for individual registrations | `Night Owls` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private registration page (shows their waitlist place and lets them cancel) | `https://events.example.org/ticket/sample-ticket` |
| `{{childTickets}}` | html (block) | A box listing each child registered in the same form with their own ticket link; empty when there are none | a block built by Yuyu |
| `{{childrenNotAdded}}` | text | Explains why children in a repeated request were not added; usually empty | (empty) |

#### `registration-pending`: Waiting for approval

Sent when a registration needs an organiser's approval before it is confirmed.

- Required: none
- Default subject: `RSVP Pending Approval: {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{teamName}}` | text | The team the registration belongs to; empty for individual registrations | `Night Owls` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private registration page | `https://events.example.org/ticket/sample-ticket` |
| `{{childTickets}}` | html (block) | A box listing each child registered in the same form with their own ticket link; empty when there are none | a block built by Yuyu |
| `{{childrenNotAdded}}` | text | Explains why children in a repeated request were not added; usually empty | (empty) |

#### `registration-declined`: Registration declined

Sent when an organiser declines a registration that was waiting for approval.

- Required: none
- Default subject: `RSVP Update: Declined - {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{teamName}}` | text | The team the registration belongs to; empty for individual registrations | `Night Owls` |
| `{{alsoFor}}` | text | Other family members the decision applies to, e.g. “Asha and Ravi”; usually empty | (empty) |

#### `crew-ticket`: Crew ticket

Sent to a crew member added to the event's organising crew. Carries their crew ticket.

- Required: `{{ticketUrl}}`
- Default subject: `You're on the crew for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{startsAt}}` | text | Start date and time in the event's time zone | `Sat, Mar 14, 2026, 10:00 AM GMT` |
| `{{endsAt}}` | text | End date and time in the event's time zone | `Sat, Mar 14, 2026, 4:00 PM GMT` |
| `{{location}}` | text | The venue, or “Online”; empty when not set | `Riverside Library, Hall B` |
| `{{eventDetails}}` | html (block) | A ready-made box with start, end and location | a block built by Yuyu |
| `{{calendarUrl}}` | url | Adds the event to Google Calendar (an .ics invite is attached as well) | `https://calendar.google.com/calendar/render?action=TEMPLATE&text=Community+Tech+Meetup` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private ticket and QR code. Only for a link (href) or shown as text | `https://events.example.org/ticket/sample-ticket` |
| `{{walletButtons}}` | html (block) | Add to Apple Wallet and Save to Google Wallet buttons for the ticket; empty when this site hasn't set up wallet passes | a block built by Yuyu |

#### `registration-sign-in`: Sign in to register

Sent when someone registers without signing in using an address that already has an account. No registration is made.

- Required: `{{eventUrl}}`
- Default subject: `Sign in to register · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |

### Invitations and attendance

#### `event-invite`: Event invitation

Sent when an organiser invites an email address to a private event.

- Required: `{{eventUrl}}`
- Default subject: `You’re invited: {{event}}`
- Opt-out: yes, offers `{{unsubscribeUrl}}`
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

#### `attendance-check`: Are you still coming?

Sent to confirmed attendees when an organiser asks them to confirm they are still coming, and as a reminder to those who have not answered.

- Required: `{{yesUrl}}`, `{{noUrl}}`
- Default subject: `{{#if isReminder}}Reminder: are{{else}}Are{{/if}} you still coming to {{event}}?`
- Opt-out: yes, offers `{{unsubscribeUrl}}`
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{eventDate}}` | text | Start date and time in the event's time zone | `Sat, Mar 14, 2026, 10:00 AM GMT` |
| `{{location}}` | text | The venue, or “Online”; empty when not set | `Riverside Library, Hall B` |
| `{{yesUrl}}` | secretUrl (private) | Answers Yes (opens a short confirmation page). Private | `https://events.example.org/attend/sample?answer=yes` |
| `{{noUrl}}` | secretUrl (private) | Answers No (opens a short confirmation page). Private | `https://events.example.org/attend/sample?answer=no` |
| `{{attendUrl}}` | secretUrl (private) | The page where the recipient answers or changes their answer. Private | `https://events.example.org/attend/sample` |
| `{{isReminder}}` | flag | On when this is a reminder to someone who has not answered | `false` |
| `{{releaseOnDecline}}` | flag | On when answering No gives the place to someone else | `true` |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

### Teams

#### `team-created`: Team page link

Sent to a team leader when the team is registered, when they become leader, and when the team page link is reset.

- Required: `{{manageUrl}}`
- Default subject: `{{#if isNewLeader}}You now lead {{teamName}} · {{event}}{{/if}}{{#if isLinkReset}}New team page link for {{teamName}} · {{event}}{{/if}}{{#if isNewTeam}}Your team {{teamName}} · {{event}}{{/if}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{teamName}}` | text | The team's name | `Night Owls` |
| `{{manageUrl}}` | secretUrl (private) | The leader's private team page. Anyone with it can manage the team | `https://events.example.org/team/manage/sample` |
| `{{joinUrl}}` | secretUrl (private) | The link teammates use to register into the team | `https://events.example.org/riverside-makers/community-tech-meetup/join/sample` |
| `{{isNewTeam}}` | flag | On when the team was just registered | `true` |
| `{{isNewLeader}}` | flag | On when the recipient just became the team's leader | `false` |
| `{{isLinkReset}}` | flag | On when the team page link was reset | `false` |

#### `team-member-added`: Added to a team

Sent to a person a team leader adds to their team, with their own registration link.

- Required: `{{ticketUrl}}`
- Default subject: `You're on team {{teamName}} · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{teamName}}` | text | The team's name | `Night Owls` |
| `{{addedBy}}` | text | The team leader's name; empty when it does not read like a name | `Sam` |
| `{{statusLine}}` | text | One sentence about the team's place (confirmed, waitlisted or waiting for approval) | `Your place is confirmed.` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private registration page with their ticket | `https://events.example.org/ticket/sample-ticket` |

### Event groups

#### `group-booking`: Event group passes

Sent to the person who booked passes for an event group, when they book, book again with the same address, or ask for their passes again.

- Required: `{{manageUrl}}`
- Default subject: `{{#if isNewBooking}}You're registered: {{group}}{{/if}}{{#if isRepeatBooking}}Your registration for {{group}}{{/if}}{{#if isLostPasses}}Your passes for {{group}}{{/if}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{group}}` | text | The event group's title | `Spring Science Weekend` |
| `{{passes}}` | html (block) | Each person's pass with their events and own pass link | a block built by Yuyu |
| `{{printUrl}}` | secretUrl (private) | Prints every pass, one per page; empty for a single pass. Private | `https://events.example.org/pass/print/sample` |
| `{{manageUrl}}` | secretUrl (private) | The private link to add or cancel events in the booking | `https://events.example.org/pass/manage/sample` |
| `{{isNewBooking}}` | flag | On when the passes were just booked | `true` |
| `{{isRepeatBooking}}` | flag | On when someone tried to book again with an address that already has passes | `false` |
| `{{isLostPasses}}` | flag | On when the booker asked for their passes again | `false` |

### Hackathons and certificates

#### `submission-received`: Project submitted

Sent when a hackathon project is submitted, if the event sends submission receipts.

- Required: none
- Default subject: `Submission received · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{projectTitle}}` | text | The submitted project's title | `Bin Buddy` |
| `{{teamName}}` | text | The team the registration belongs to; empty for individual registrations | `Night Owls` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |

#### `submission-link`: Submission link

Sent to a solo entrant who asks for their private link to submit a project.

- Required: `{{submitUrl}}`
- Default subject: `Your submission link · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{submitUrl}}` | secretUrl (private) | The private link to draft, submit, edit or withdraw the project | `https://events.example.org/submit/sample` |

#### `results-published`: Results published

Sent to entrants when hackathon results are published, if the event emails results.

- Required: `{{resultsUrl}}`
- Default subject: `Results are out · {{event}}`
- Opt-out: yes, offers `{{unsubscribeUrl}}`
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{resultsUrl}}` | url | The public results page | `https://events.example.org/riverside-makers/community-tech-meetup/results` |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

#### `feedback-certificate`: Certificate link

Sent after feedback given with only an email address, with the link to claim a certificate.

- Required: `{{certificateUrl}}`
- Default subject: `Your certificate · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{certificateUrl}}` | secretUrl (private) | The private link to get the certificate | `https://events.example.org/certificates/claim/sample` |

### Sponsors

#### `sponsor-portal-invite`: Sponsor portal link

Sent to a sponsor contact when an organiser invites them to the sponsor portal or sends them a new link.

- Required: `{{portalUrl}}`
- Default subject: `Your sponsor portal for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{sponsor}}` | text | The sponsor's name as the event page shows it | `Acme Robotics` |
| `{{portalUrl}}` | secretUrl (private) | The contact's private sponsor portal. Anyone with it can make changes for the sponsor | `https://events.example.org/sponsor/sample` |
| `{{portalClosesOn}}` | text | The last day the link works (some time after the event ends) | `12 June 2026` |

#### `sponsor-share-kit`: Sponsor share kit

Sent to a sponsor's contacts when an organiser emails them the sponsor's share kit: images, a suggested post and a tracked link.

- Required: `{{kitLink}}`
- Default subject: `Your share kit for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{sponsor}}` | text | The sponsor's name as the event page shows it | `Acme Robotics` |
| `{{kitLink}}` | url | The public event page with the sponsor's tracking values, so sign-ups they bring are counted | `https://events.example.org/riverside-makers/community-tech-meetup?utm_source=sponsor&utm_medium=social&utm_campaign=sn-sample` |
| `{{postText}}` | text | Ready-to-copy post text with the tracked link | `We’re proud to partner with Community Tech Meetup on Saturday, 14 March 2026. Join us, it’s free to register: https://events.example.org/riverside-makers/community-tech-meetup` |
| `{{squareImageUrl}}` | url | Downloads the 1080 × 1080 image | `https://events.example.org/api/share-kit/sponsor/sample?format=square&download=1` |
| `{{storyImageUrl}}` | url | Downloads the 1080 × 1920 image | `https://events.example.org/api/share-kit/sponsor/sample?format=story&download=1` |
| `{{landscapeImageUrl}}` | url | Downloads the 1200 × 627 image | `https://events.example.org/api/share-kit/sponsor/sample?format=landscape&download=1` |

#### `sponsor-staff-pass`: Sponsor staff pass

Sent to a person a sponsor named as their staff in the sponsor portal. Carries their staff pass, a ticket that does not take a guest place.

- Required: `{{ticketUrl}}`
- Default subject: `Your staff pass for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{sponsor}}` | text | The sponsor's name as the event page shows it | `Acme Robotics` |
| `{{startsAt}}` | text | Start date and time in the event's time zone | `Sat, Mar 14, 2026, 10:00 AM GMT` |
| `{{endsAt}}` | text | End date and time in the event's time zone | `Sat, Mar 14, 2026, 4:00 PM GMT` |
| `{{location}}` | text | The venue, or “Online”; empty when not set | `Riverside Library, Hall B` |
| `{{eventDetails}}` | html (block) | A ready-made box with start, end and location | a block built by Yuyu |
| `{{calendarUrl}}` | url | Adds the event to Google Calendar (an .ics invite is attached as well) | `https://calendar.google.com/calendar/render?action=TEMPLATE&text=Community+Tech+Meetup` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private ticket and QR code. Only for a link (href) or shown as text | `https://events.example.org/ticket/sample-ticket` |
| `{{walletButtons}}` | html (block) | Add to Apple Wallet and Save to Google Wallet buttons for the ticket; empty when this site hasn't set up wallet passes | a block built by Yuyu |

### Speakers

#### `speaker-portal-invite`: Speaker portal link

Sent to a speaker when an organiser invites them to the speaker portal or sends them a new link.

- Required: `{{portalUrl}}`
- Default subject: `Your speaker portal for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{portalUrl}}` | secretUrl (private) | The speaker's private portal. Anyone with it can change the speaker's profile | `https://events.example.org/speaker/sample` |
| `{{portalClosesOn}}` | text | The last day the link works (some time after the event ends) | `13 April 2026` |

#### `speaker-share-kit`: Speaker share kit

Sent to a speaker when an organiser emails them their share kit: images, a suggested post and a tracked link.

- Required: `{{kitLink}}`
- Default subject: `Your speaker share kit for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{kitLink}}` | url | The public event page with the speaker's tracking values, so sign-ups they bring are counted | `https://events.example.org/riverside-makers/community-tech-meetup?utm_source=speaker&utm_medium=social&utm_campaign=sp-sample` |
| `{{postText}}` | text | Ready-to-copy post text with the tracked link | `I’m speaking at Community Tech Meetup about “Building with open data” on Saturday, 14 March 2026. Come along, it’s free to register: https://events.example.org/riverside-makers/community-tech-meetup` |
| `{{squareImageUrl}}` | url | Downloads the 1080 × 1080 image | `https://events.example.org/api/share-kit/speaker/sample?format=square&download=1` |
| `{{storyImageUrl}}` | url | Downloads the 1080 × 1920 image | `https://events.example.org/api/share-kit/speaker/sample?format=story&download=1` |
| `{{landscapeImageUrl}}` | url | Downloads the 1200 × 627 image | `https://events.example.org/api/share-kit/speaker/sample?format=landscape&download=1` |

#### `speaker-ticket`: Speaker ticket

Sent to a speaker when they confirm a session in the speaker portal, or when an organiser sends them a ticket. A ticket that does not take a guest place.

- Required: `{{ticketUrl}}`
- Default subject: `Your speaker ticket for {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{startsAt}}` | text | Start date and time in the event's time zone | `Sat, Mar 14, 2026, 10:00 AM GMT` |
| `{{endsAt}}` | text | End date and time in the event's time zone | `Sat, Mar 14, 2026, 4:00 PM GMT` |
| `{{location}}` | text | The venue, or “Online”; empty when not set | `Riverside Library, Hall B` |
| `{{eventDetails}}` | html (block) | A ready-made box with start, end and location | a block built by Yuyu |
| `{{calendarUrl}}` | url | Adds the event to Google Calendar (an .ics invite is attached as well) | `https://calendar.google.com/calendar/render?action=TEMPLATE&text=Community+Tech+Meetup` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private ticket and QR code. Only for a link (href) or shown as text | `https://events.example.org/ticket/sample-ticket` |
| `{{walletButtons}}` | html (block) | Add to Apple Wallet and Save to Google Wallet buttons for the ticket; empty when this site hasn't set up wallet passes | a block built by Yuyu |

### Crew

#### `crew-shift-schedule`: Shift schedule

Sent to each crew member with shifts when an organiser presses Send shift schedule (docs/VOLUNTEER_SHIFTS.md).

- Required: `{{shifts}}`
- Default subject: `Your shifts for {{event}}`
- Opt-out: yes, offers `{{unsubscribeUrl}}`
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{shifts}}` | html (block) | A box listing each of the recipient's shifts with its time, role and place | a block built by Yuyu |
| `{{shiftCount}}` | text | How many shifts the recipient has, as a number | `2` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private crew ticket, with My shifts. Only for a link (href) or shown as text | `https://events.example.org/ticket/sample-ticket` |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

#### `crew-shift-change`: Shift changed

Sent to the crew on a shift when an organiser changes it and ticks Email the crew on this shift.

- Required: `{{shift}}`
- Default subject: `Shift changed: {{shiftTitle}} · {{event}}`
- Opt-out: yes, offers `{{unsubscribeUrl}}`
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{shiftTitle}}` | text | The shift's title as it is now | `Registration desk` |
| `{{shift}}` | html (block) | A ready-made box with the shift's time, role and place as they are now | a block built by Yuyu |
| `{{changes}}` | text | The parts that changed, e.g. “time and place” | `time and place` |
| `{{ticketUrl}}` | secretUrl (private) | The recipient's private crew ticket, with My shifts. Only for a link (href) or shown as text | `https://events.example.org/ticket/sample-ticket` |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

### Call for speakers

#### `proposal-received`: Proposal received

Sent to the speaker when they send a proposal to the event's call for speakers.

- Required: `{{manageUrl}}`
- Default subject: `Proposal received · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{proposalTitle}}` | text | The title of the proposal | `Repairing everyday electronics` |
| `{{formatName}}` | text | The format the speaker chose (for example Talk); empty when the call has none | `Talk` |
| `{{manageUrl}}` | secretUrl (private) | Where the speaker edits or withdraws the proposal while the call is open: their private link, or the call page when they sent it signed in | `https://events.example.org/proposal/sample` |
| `{{privateLink}}` | flag | On when the proposal link is private (the speaker sent it without signing in) | `true` |

#### `proposal-accepted`: Proposal accepted

Sent to the speaker when an organiser sends the decisions and their proposal was accepted. The speaker confirms or declines from it.

- Required: `{{respondUrl}}`
- Default subject: `Your proposal was accepted · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{proposalTitle}}` | text | The title of the proposal | `Repairing everyday electronics` |
| `{{formatName}}` | text | The format the speaker chose (for example Talk); empty when the call has none | `Talk` |
| `{{respondUrl}}` | secretUrl (private) | Where the speaker confirms or declines: their private link, or the call page when they sent the proposal signed in | `https://events.example.org/proposal/sample` |
| `{{privateLink}}` | flag | On when the confirm link is private (the speaker sent the proposal without signing in) | `true` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |

#### `proposal-waitlisted`: Proposal waitlisted

Sent to the speaker when an organiser sends the decisions and their proposal is on the waiting list.

- Required: none
- Default subject: `Your proposal is on the waiting list · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{proposalTitle}}` | text | The title of the proposal | `Repairing everyday electronics` |
| `{{formatName}}` | text | The format the speaker chose (for example Talk); empty when the call has none | `Talk` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |

#### `proposal-rejected`: Proposal not selected

Sent to the speaker when an organiser sends the decisions and their proposal was not selected.

- Required: none
- Default subject: `About your proposal · {{event}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{proposalTitle}}` | text | The title of the proposal | `Repairing everyday electronics` |
| `{{formatName}}` | text | The format the speaker chose (for example Talk); empty when the call has none | `Talk` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |

### Followers

#### `follower-confirm`: Confirm following

Sent when someone who isn't signed in (or hasn't verified their address) asks to follow your organisation, with the link that confirms it.

- Required: `{{confirmUrl}}`
- Default subject: `Confirm you want news from {{organisation}}`
- Opt-out: no, `{{unsubscribeUrl}}` is not available
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{confirmUrl}}` | secretUrl (private) | The private link that confirms the follow; it works for 7 days | `https://events.example.org/follow/confirm/sample` |

#### `follower-new-event`: New event for followers

Sent to your followers when you choose to tell them about a new live event that is listed publicly.

- Required: `{{eventUrl}}`
- Default subject: `New event from {{organisation}}: {{event}}`
- Opt-out: yes, offers `{{unsubscribeUrl}}`
- Also available: the common values

| Value | Type | What it holds | Sample |
| --- | --- | --- | --- |
| `{{event}}` | text | The event's title | `Community Tech Meetup` |
| `{{eventUrl}}` | url | The public event page | `https://events.example.org/riverside-makers/community-tech-meetup` |
| `{{startsAt}}` | text | Start date and time in the event's time zone | `Sat, Mar 14, 2026, 10:00 AM GMT` |
| `{{endsAt}}` | text | End date and time in the event's time zone | `Sat, Mar 14, 2026, 4:00 PM GMT` |
| `{{location}}` | text | The venue, or “Online”; empty when not set | `Riverside Library, Hall B` |
| `{{eventDetails}}` | html (block) | A ready-made box with start, end and location | a block built by Yuyu |
| `{{unsubscribeUrl}}` | secretUrl (private) | Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line | `https://events.example.org/email/preferences/sample-unsubscribe-link` |

<!-- END:generated:kind-values -->

## 8. What the sanitiser keeps and removes

`sanitizeEmailTemplateHtml` (`lib/emailTemplates/sanitize.ts`) runs when a
template is saved, previewed or test-sent, and again before every send.
Removing something is never an error: the editor lists it under "Cleaned up
when saved" and the check reports it with severity `cleaned`. Template tags
are kept untouched while it runs.

<!-- BEGIN:generated:allowlist -->

**Tags kept** (62); every other tag is removed: `<html>` `<head>` `<body>` `<title>` `<meta>` `<style>` `<table>` `<thead>` `<tbody>` `<tfoot>` `<tr>` `<td>` `<th>` `<caption>` `<colgroup>` `<col>` `<div>` `<span>` `<p>` `<br>` `<hr>` `<h1>` `<h2>` `<h3>` `<h4>` `<h5>` `<h6>` `<strong>` `<b>` `<em>` `<i>` `<u>` `<s>` `<strike>` `<small>` `<big>` `<sub>` `<sup>` `<mark>` `<a>` `<img>` `<ul>` `<ol>` `<li>` `<dl>` `<dt>` `<dd>` `<blockquote>` `<pre>` `<code>` `<center>` `<font>` `<section>` `<header>` `<footer>` `<article>` `<main>` `<aside>` `<nav>` `<figure>` `<figcaption>` `<address>`

**Attributes every kept tag may carry:** `style`, `class`, `id`, `align`, `valign`, `width`, `height`, `bgcolor`, `dir`, `lang`, `title`, `role`, `aria-label`, `aria-hidden`

**Extra attributes by tag:**

| Tag | Extra attributes |
| --- | --- |
| `<a>` | `href`, `target`, `rel`, `name` |
| `<img>` | `src`, `alt`, `border` |
| `<table>` | `border`, `cellpadding`, `cellspacing`, `summary` |
| `<td>` | `colspan`, `rowspan`, `nowrap` |
| `<th>` | `colspan`, `rowspan`, `nowrap`, `scope` |
| `<col>` | `span` |
| `<colgroup>` | `span` |
| `<font>` | `color`, `face`, `size` |
| `<ol>` | `start`, `type` |
| `<li>` | `value` |
| `<meta>` | `charset`, `name`, `content` |

**`<meta name>` values kept** (plus `<meta charset>`): `viewport`, `color-scheme`, `supported-color-schemes`, `x-apple-disable-message-reformatting`, `format-detection`

<!-- END:generated:allowlist -->

What else happens:

- **Removed tags keep their text**: `<button>Go</button>` becomes `Go`, so
  use an `<a>` styled as a button instead. The content of `<script>` and
  `<textarea>` goes too. `<form>`, `<input>`, `<iframe>`, `<object>`,
  `<embed>`, `<svg>`, `<video>`, `<picture>`, `<link>` and `<base>` are
  all removed.
- **Attributes not listed are removed**, including every `on…` event handler,
  `background` (use `bgcolor` or a CSS `background-color`), `srcset` and
  `data-…`.
- **Links** (`href`) must be absolute `http(s):`, `mailto:` or `tel:`, a whole
  template value, or start with `#`; otherwise the `href` is removed (the
  `<a>` and its text stay). `target="_blank"` gets `rel="noopener noreferrer"`.
- **Images** (`src`) must be absolute `http(s)` or a whole template value.
  Relative, protocol-relative (`//…`) and `data:` images are removed.
- **Comments are removed**, including Outlook conditional comments
  (`<!--[if mso]>…<![endif]-->`), so "ghost table" tricks do not survive. Use
  plain tables that work everywhere.
- **`<!DOCTYPE html>` is dropped** when cleaning and added back when the email
  is sent, so leaving it in is harmless.
- **`<meta>`** keeps only `charset` and the names listed above;
  `http-equiv` (refresh, CSP) is removed.
- **Inline `style`**: comments and backslashes are removed first; then any
  declaration with `expression(`, `javascript:`, `vbscript:`,
  `-moz-binding`, `behavior`, `@import`, `image(`/`image-set(`, a `url()`
  that is not absolute `http(s)`, or a `{`, `}`, `<` or `>` is dropped whole.
  An empty `style` is removed.
- **`<style>` blocks** keep plain rules and `@media`/`@supports` blocks (two
  levels deep) with their declarations cleaned as above. `@import`,
  `@font-face`, `@charset`, every other at-rule, and any rule whose selector
  tests `href` or `src` (`a[href^="…"]`) are dropped. So web fonts cannot be
  loaded: use system font stacks.

## 9. Mail-client rules

Mail apps render HTML far less consistently than browsers. These rules make a
draft look right in Gmail, Apple Mail, Outlook and phone apps:

- **Tables for structure.** Use `<table role="presentation" cellpadding="0"
  cellspacing="0" border="0">` for columns, cards and buttons. Avoid
  flexbox, grid, `position` and floats.
- **Inline styles.** Put every style on the element in `style="…"`. Use
  `<style>` only in the layout's `<head>`, for `@media` queries (phone widths,
  dark mode), and make sure the email still reads well without it: some mail
  apps drop `<style>` blocks or the classes they target.
- **600 px wide at most.** Wrap the layout's body in one centred table or
  `<div>` with `width="600"` and `style="width: 100%; max-width: 600px;"`, so
  it shrinks on phones. Content fragments then need no width of their own; use
  `width="100%"` on inner tables.
- **Images**: absolute `https://` addresses only (template HTML cannot embed
  or upload images), always with `alt` text (a missing `alt` is a warning,
  because many apps block images until the reader allows them), with `width`
  and `height` attributes, and `style="display: block; border: 0;"`. Never put
  essential words only in an image: the plain-text part drops images.
- **Buttons** are links: a `<td bgcolor="{{accentColor}}">` holding
  `<a href="…" style="display: inline-block; padding: …; color: {{accentTextColor}}; text-decoration: none;">`.
  Give every link a meaningful label ("Open my ticket", not "Click here").
- **Dark mode.** Add `<meta name="color-scheme" content="light dark">` and
  `<meta name="supported-color-schemes" content="light dark">`, and an
  `@media (prefers-color-scheme: dark)` block in the layout's `<style>` that
  overrides background and text colours by class with `!important`. Some
  apps invert colours themselves, so set both a background and a text colour
  on each coloured area and prefer logos that read on dark and light.
- **Fonts**: a system stack such as
  `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`.
- **Plain-text part.** Yuyu makes it with `emailHtmlToText`: visible text,
  links as `label (url)` (only the address when the label is the address),
  list items as bullets, one blank line between paragraphs and headings, and
  no images. Keep reading order sensible without the HTML.
- **Size.** Templates are limited to 100,000 characters because Gmail cuts
  off messages over about 102 KB. Keep it far smaller.
- **Accessibility.** Set `lang` on `<html>`, use real headings (`<h1>`, `<h2>`)
  in order, keep text at 14 px or more, and keep enough contrast.

## 10. The subject

Content kinds need a subject; the layout has none.

- Plain text written in the template language: values and conditions work,
  HTML does not (tags are shown as typed and give a warning).
- It cannot be empty and may be at most 300 characters as typed.
- `html` and `secretUrl` values, and a `flag` used as a value, are errors in
  the subject.
- When rendered, line breaks and control characters become spaces, runs of
  spaces collapse, and the result is cut to 240 characters. If it renders
  empty, the event's (or event group's) title is used.
- Kinds with several situations (`attendance-check`, `team-created`,
  `group-booking`) use their flags to pick the wording; copy the pattern from
  their default subject.

## 11. Worked examples

Each example below is run through `checkEmailTemplate` and rendered with the
catalogue's sample values by the unit test, so it is known to pass. The
**Check:** line before each one records the kind, the subject and the
expected result; `message` is part of the issue the check reports.

### Registration: `registration-confirmed`

A content fragment: greeting, details table, a button and a copyable ticket
link, then Yuyu's blocks on their own lines.

**Check:** kind `registration-confirmed` · subject `You're confirmed: {{event}}` · expect `ok`

```html
<h1 style="margin: 0 0 16px; font-size: 22px; line-height: 1.3; color: #18181B;">You're confirmed</h1>
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">Your place at <strong>{{event}}</strong>{{#if teamName}} with team <strong>{{teamName}}</strong>{{/if}} is confirmed.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 16px; font-size: 15px;">
  <tr>
    <td width="80" style="padding: 4px 16px 4px 0; color: #6b6a70;">When</td>
    <td style="padding: 4px 0;">{{startsAt}}</td>
  </tr>
  {{#if location}}<tr>
    <td width="80" style="padding: 4px 16px 4px 0; color: #6b6a70;">Where</td>
    <td style="padding: 4px 0;">{{location}}</td>
  </tr>{{/if}}
</table>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{ticketUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Open my ticket</a>
    </td>
  </tr>
</table>
<p style="margin: 0 0 16px; font-size: 13px; color: #6b6a70; overflow-wrap: anywhere;">Or copy this link: <a href="{{ticketUrl}}" style="color: #18181B;">{{ticketUrl}}</a></p>
{{walletButtons}}
{{#if calendarUrl}}<p style="margin: 0 0 16px; font-size: 14px;"><a href="{{calendarUrl}}" style="color: #18181B;">Add to Google Calendar</a> (an .ics invite is attached for other calendar apps)</p>{{/if}}
{{childTickets}}
{{#if childrenNotAdded}}<p style="margin: 16px 0; padding: 16px; background-color: #fff8e1; font-size: 14px;">{{childrenNotAdded}}</p>{{/if}}
<p style="margin: 16px 0 0;">See you there,<br>{{organisation}}</p>
```

### Invitations and attendance: `attendance-check`

Two private answer links as buttons, a reminder variant chosen by a flag in
both the subject and the body, and an optional sentence. The layout carries
the unsubscribe link.

**Check:** kind `attendance-check` · subject `{{#if isReminder}}Reminder: are{{else}}Are{{/if}} you still coming to {{event}}?` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
{{#if isReminder}}<p style="margin: 0 0 16px;">We haven't heard back from you yet.</p>{{/if}}
<p style="margin: 0 0 16px;">Are you still coming to <strong>{{event}}</strong> on {{eventDate}}{{#if location}} at {{location}}{{/if}}?</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{yesUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Yes, I'm coming</a>
    </td>
    <td width="12"></td>
    <td style="border-radius: 999px; border: 2px solid {{accentColor}};">
      <a href="{{noUrl}}" style="display: inline-block; padding: 12px 24px; font-size: 16px; font-weight: 600; color: #18181B; text-decoration: none;">No, I can't come</a>
    </td>
  </tr>
</table>
{{#if releaseOnDecline}}<p style="margin: 0 0 16px;">If you can't come, your place goes to someone on the waitlist.</p>{{/if}}
{{#if attendUrl}}<p style="margin: 0 0 16px; font-size: 13px; color: #6b6a70;">Changed your mind later? <a href="{{attendUrl}}" style="color: #18181B;">Change your answer</a>.</p>{{/if}}
<p style="margin: 16px 0 0;">Thanks,<br>{{organisation}}</p>
```

### Teams: `team-created`

One email for three situations, told apart by flags.

**Check:** kind `team-created` · subject `{{#if isNewLeader}}You now lead {{teamName}}{{/if}}{{#if isLinkReset}}New team page link for {{teamName}}{{/if}}{{#if isNewTeam}}Your team {{teamName}} is registered{{/if}} · {{event}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
{{#if isNewTeam}}<p style="margin: 0 0 16px;">Your team <strong>{{teamName}}</strong> is registered for <strong>{{event}}</strong>.</p>{{/if}}
{{#if isNewLeader}}<p style="margin: 0 0 16px;">You are now the leader of <strong>{{teamName}}</strong> for <strong>{{event}}</strong>.</p>{{/if}}
{{#if isLinkReset}}<p style="margin: 0 0 16px;">The team page link for <strong>{{teamName}}</strong> was reset. The old link no longer works.</p>{{/if}}
<p style="margin: 0 0 16px;">Your team page is private: anyone with the link can manage the team, so don't forward this email.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{manageUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Open the team page</a>
    </td>
  </tr>
</table>
{{#if joinUrl}}<p style="margin: 0 0 16px;">Teammates register into the team with this link: <a href="{{joinUrl}}" style="color: #18181B;">{{joinUrl}}</a></p>{{/if}}
```

### Event groups: `group-booking`

The `{{passes}}` block lists every pass; the print link only exists for more
than one pass.

**Check:** kind `group-booking` · subject `{{#if isNewBooking}}Your passes for {{group}}{{/if}}{{#if isRepeatBooking}}You're already registered for {{group}}{{/if}}{{#if isLostPasses}}Your passes for {{group}}, again{{/if}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
{{#if isNewBooking}}<p style="margin: 0 0 16px;">You're registered for <strong>{{group}}</strong>. Each person has their own pass and QR code.</p>{{/if}}
{{#if isRepeatBooking}}<p style="margin: 0 0 16px;">This address already has passes for <strong>{{group}}</strong>, so nothing new was booked. Here they are.</p>{{/if}}
{{#if isLostPasses}}<p style="margin: 0 0 16px;">Here are your passes for <strong>{{group}}</strong> again.</p>{{/if}}
{{passes}}
{{#if printUrl}}<p style="margin: 16px 0;"><a href="{{printUrl}}" style="color: #18181B;">Print every pass</a></p>{{/if}}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{manageUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Add or cancel events</a>
    </td>
  </tr>
</table>
```

### Hackathons and certificates: `results-published`

A public link (`url`), so it may also appear as text; the layout carries the
unsubscribe link.

**Check:** kind `results-published` · subject `The results of {{event}} are out` · expect `ok`

```html
<h1 style="margin: 0 0 16px; font-size: 22px; line-height: 1.3; color: #18181B;">The results are out</h1>
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">Thank you for taking part in <strong>{{event}}</strong>. The judges have finished, and the results and awards are now published.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{resultsUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">See the results</a>
    </td>
  </tr>
</table>
<p style="margin: 0;">{{organisation}}</p>
```

### Crew: `crew-shift-schedule`

The `{{shifts}}` block on its own line lists the recipient's shifts. The crew
ticket link is optional, so it sits inside a condition; the layout carries the
unsubscribe link.

**Check:** kind `crew-shift-schedule` · subject `Your shifts for {{event}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">Thank you for helping at <strong>{{event}}</strong>. These are your shifts:</p>
{{shifts}}
{{#if ticketUrl}}<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{ticketUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Open my crew ticket</a>
    </td>
  </tr>
</table>
<p style="margin: 0 0 16px;">Your crew ticket always shows your shifts as they are now. Bring it to check in.</p>{{/if}}
<p style="margin: 16px 0 0;">See you there,<br>{{organisation}}</p>
```

### Sponsors: `sponsor-portal-invite`

A private portal link as a button and as copyable text, with a warning not to
forward it and an optional closing date.

**Check:** kind `sponsor-portal-invite` · subject `Your sponsor portal for {{event}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">Thank you for sponsoring <strong>{{event}}</strong>. You can review and update the details for <strong>{{sponsor}}</strong> in your sponsor portal.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{portalUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Open the sponsor portal</a>
    </td>
  </tr>
</table>
<p style="margin: 0 0 16px;">The link is private: anyone with it can make changes for {{sponsor}}, so don't forward this email.{{#if portalClosesOn}} It works until {{portalClosesOn}}.{{/if}}</p>
<p style="margin: 0 0 16px; font-size: 13px; color: #6b6a70; overflow-wrap: anywhere;">Or copy this link: <a href="{{portalUrl}}" style="color: #18181B;">{{portalUrl}}</a></p>
<p style="margin: 16px 0 0;">Thanks,<br>{{organisation}}</p>
```

### Speakers: `speaker-portal-invite`

A speaker's private portal link as a button and as copyable text, with a
warning not to forward it and the closing date.

**Check:** kind `speaker-portal-invite` · subject `Your speaker portal for {{event}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">Thank you for speaking at <strong>{{event}}</strong>. Your speaker portal is ready: update your profile, confirm your session and upload your slides there.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{portalUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">Open the speaker portal</a>
    </td>
  </tr>
</table>
<p style="margin: 0 0 16px;">The link is private: anyone with it can change your speaker profile, so don't forward this email. It works until {{portalClosesOn}}.</p>
<p style="margin: 0 0 16px; font-size: 13px; color: #6b6a70; overflow-wrap: anywhere;">Or copy this link: <a href="{{portalUrl}}" style="color: #18181B;">{{portalUrl}}</a></p>
<p style="margin: 16px 0 0;">See you there,<br>{{organisation}}</p>
```

### Followers: `follower-new-event`

A public event link (`url`) as a button, with the ready-made event box on its
own line. The layout carries the unsubscribe link, which also ends the follow.

**Check:** kind `follower-new-event` · subject `New event from {{organisation}}: {{event}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">You follow <strong>{{organisation}}</strong>, so here is our newest event: <strong>{{event}}</strong>.</p>
{{eventDetails}}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{eventUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">See the event</a>
    </td>
  </tr>
</table>
<p style="margin: 16px 0 0;">Hope to see you there,<br>{{organisation}}</p>
```

### Call for speakers: `proposal-received`

The proposal link as a button. `{{privateLink}}` switches the wording: a
private link must not be forwarded, while a speaker who sent the proposal
signed in is pointed to the call page. The format is optional, so it sits
inside a condition.

**Check:** kind `proposal-received` · subject `Proposal received · {{event}}` · expect `ok`

```html
<p style="margin: 0 0 16px;">{{greeting}}</p>
<p style="margin: 0 0 16px;">Thank you for sending <strong>{{proposalTitle}}</strong>{{#if formatName}} ({{formatName}}){{/if}} to the call for speakers of <strong>{{event}}</strong>. The organisers will be in touch once they have reviewed the proposals.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">
  <tr>
    <td bgcolor="{{accentColor}}" style="border-radius: 999px; background-color: {{accentColor}};">
      <a href="{{manageUrl}}" style="display: inline-block; padding: 14px 26px; font-size: 16px; font-weight: 600; color: {{accentTextColor}}; text-decoration: none;">View my proposal</a>
    </td>
  </tr>
</table>
<p style="margin: 0 0 16px;">{{#if privateLink}}This link is private: anyone with it can edit or withdraw your proposal, so don't forward this email.{{else}}Sign in to see your proposals on the call page.{{/if}} You can edit the proposal while the call is open.</p>
<p style="margin: 16px 0 0;">Thanks,<br>{{organisation}}</p>
```

### Layout

A complete document: one centred 600 px table, the logo or the name in a
brand-colour band, dark-mode overrides, and the unsubscribe link in a
condition.

**Check:** kind `layout` · expect `ok`

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>{{subject}}</title>
  <style>
    @media (prefers-color-scheme: dark) {
      .page { background-color: #111113 !important; }
      .card { background-color: #1c1b1f !important; color: #f4f4f2 !important; }
      .footer { background-color: #1c1b1f !important; color: #b8b6bf !important; }
    }
    @media screen and (max-width: 620px) {
      .inner { padding: 24px 16px !important; }
    }
  </style>
</head>
<body class="page" style="margin: 0; padding: 0; background-color: #f4f4f2;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="page" style="background-color: #f4f4f2;">
    <tr>
      <td align="center" style="padding: 24px 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="card" style="width: 100%; max-width: 600px; background-color: #ffffff; color: #1c1b1f;">
          <tr>
            <td bgcolor="{{accentColor}}" style="padding: 24px 32px; background-color: {{accentColor}}; color: {{accentTextColor}}; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 20px; font-weight: 700;">
              {{#if organisationLogoUrl}}<img src="{{organisationLogoUrl}}" alt="{{organisation}}" height="40" style="display: block; height: 40px; width: auto; border: 0;">{{else}}{{organisation}}{{/if}}
            </td>
          </tr>
          <tr>
            <td class="inner" style="padding: 32px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.6;">
              {{content}}
            </td>
          </tr>
          <tr>
            <td class="footer" style="padding: 16px 32px; background-color: #fafafa; color: #6b6a70; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 12px; line-height: 1.6;">
              Sent by <a href="{{organisationUrl}}" style="color: #6b6a70;">{{organisation}}</a> through {{platformName}}.
              {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #6b6a70; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
```

### A complete email that skips the layout: `event-invite`

Because it has `<html>` and `<body>`, it is sent without the layout (the
check warns about that), so it carries its own unsubscribe link.

**Check:** kind `event-invite` · subject `You're invited: {{event}}` · expect `warning` · message `sent as it is, without your layout`

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>You're invited</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #ffffff; color: #1c1b1f; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center" style="width: 100%; max-width: 600px;">
    <tr>
      <td style="font-size: 16px; line-height: 1.6;">
        <p style="margin: 0 0 16px;">{{greeting}}</p>
        <p style="margin: 0 0 16px;"><strong>{{organisation}}</strong> has invited you to <strong>{{event}}</strong>, a private event.</p>
        <p style="margin: 24px 0;"><a href="{{eventUrl}}" style="display: inline-block; padding: 14px 26px; border-radius: 999px; background-color: {{accentColor}}; color: {{accentTextColor}}; font-weight: 600; text-decoration: none;">See the event and register</a></p>
        <p style="margin: 32px 0 0; font-size: 12px; color: #6b6a70;">{{#if unsubscribeUrl}}<a href="{{unsubscribeUrl}}" style="color: #6b6a70;">Unsubscribe or change your email preferences</a>{{/if}}</p>
      </td>
    </tr>
  </table>
</body>
</html>
```

The same email without the unsubscribe paragraph also passes, with one more
warning, and Yuyu adds its own footer line when sending it:

**Check:** kind `event-invite` · subject `You're invited: {{event}}` · expect `warning` · message `has no {{unsubscribeUrl}} link, so Yuyu will add its own unsubscribe line`

```html
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>You're invited</title></head>
<body style="margin: 0; padding: 24px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
  <p style="margin: 0 0 16px;">{{greeting}}</p>
  <p style="margin: 0 0 16px;">You're invited to <strong>{{event}}</strong>.</p>
  <p style="margin: 0;"><a href="{{eventUrl}}">See the event and register</a></p>
</body>
</html>
```

### A required value inside its own condition: `registration-confirmed`

Wrapping a required link in a condition on **itself** is fine: whenever the
value is set, the link is shown.

**Check:** kind `registration-confirmed` · subject `You're confirmed: {{event}}` · expect `ok`

```html
<p>{{greeting}}</p>
<p>Your place at <strong>{{event}}</strong> is confirmed.</p>
{{#if ticketUrl}}<p><a href="{{ticketUrl}}">Open my ticket</a></p>{{/if}}
```

### Mistakes the check catches

Each of these is **wrong** and the test confirms the result shown. Do not
copy them.

A private link with tracking added: the `href` is removed, so the required
link is missing.

**Check:** kind `registration-confirmed` · subject `Your ticket` · expect `error` · message `This email must include {{ticketUrl}}`

```html
<p>{{greeting}}</p>
<p><a href="{{ticketUrl}}?utm_source=email">Open my ticket</a></p>
```

A private link inside another address:

**Check:** kind `registration-confirmed` · subject `Your ticket` · expect `error` · message `must be the whole link destination`

```html
<p>{{greeting}}</p>
<p><a href="https://redirect.example.com/?to={{ticketUrl}}">Open my ticket</a></p>
```

A private link in the subject:

**Check:** kind `registration-confirmed` · subject `Your ticket: {{ticketUrl}}` · expect `error` · message `is a private link and cannot be used in the subject`

```html
<p>{{greeting}}</p>
<p><a href="{{ticketUrl}}">Open my ticket</a></p>
```

A condition inside an attribute:

**Check:** kind `attendance-check` · subject `Are you still coming?` · expect `error` · message `must start and end between tags`

```html
<p style="{{#if isReminder}}font-weight: bold;{{/if}}">Are you still coming to {{event}}?</p>
<p><a href="{{yesUrl}}">Yes</a> · <a href="{{noUrl}}">No</a></p>
```

A block in an attribute:

**Check:** kind `registration-confirmed` · subject `Confirmed` · expect `error` · message `is a block of content and can only be placed between tags`

```html
<div title="{{eventDetails}}"><a href="{{ticketUrl}}">Open my ticket</a></div>
```

A value the kind does not offer (`event-invite` has no ticket):

**Check:** kind `event-invite` · subject `You're invited` · expect `error` · message `is not available in`

```html
<p><a href="{{eventUrl}}">See the event</a> · <a href="{{ticketUrl}}">Ticket</a></p>
```

A yes/no switch printed as a value:

**Check:** kind `attendance-check` · subject `Are you still coming?` · expect `error` · message `is a yes/no switch`

```html
<p>Reminder: {{isReminder}}</p>
<p><a href="{{yesUrl}}">Yes</a> · <a href="{{noUrl}}">No</a></p>
```

Text used as a link:

**Check:** kind `event-invite` · subject `You're invited` · expect `error` · message `is text and cannot be used in the href attribute`

```html
<p><a href="{{organisation}}">{{organisation}}</a> invites you: <a href="{{eventUrl}}">see the event</a></p>
```

A required value that is only tested, never inserted: the condition checks
that the ticket link exists but the email never shows it.

**Check:** kind `registration-confirmed` · subject `You're confirmed: {{event}}` · expect `error` · message `This email must show {{ticketUrl}}, not only test it`

```html
<p>{{greeting}}</p>
<p>Your place at <strong>{{event}}</strong> is confirmed.</p>
{{#if ticketUrl}}<p>Your ticket is ready.</p>{{/if}}
```

A required value inserted only in the `{{else}}` of its own condition: that
branch renders only when the value is missing.

**Check:** kind `registration-confirmed` · subject `Your ticket` · expect `error` · message `This email must show {{ticketUrl}} every time it is sent`

```html
<p>{{greeting}}</p>
{{#if ticketUrl}}<p>Your ticket is ready.</p>{{else}}<p><a href="{{ticketUrl}}">Open my ticket</a></p>{{/if}}
```

A required value inserted only under a condition on another value: people
without a team would get no ticket link.

**Check:** kind `registration-confirmed` · subject `Your ticket` · expect `error` · message `This email must show {{ticketUrl}} every time it is sent`

```html
<p>{{greeting}}</p>
{{#if teamName}}<p><a href="{{ticketUrl}}">Open the ticket for {{teamName}}</a></p>{{/if}}
```

A layout without `{{content}}`:

**Check:** kind `layout` · expect `error` · message `The layout must include {{content}}`

```html
<!DOCTYPE html>
<html><body><p>{{organisation}}</p></body></html>
```

An Outlook conditional comment and a relative image: removed (not an error),
and reported as cleaned.

**Check:** kind `results-published` · subject `Results` · expect `cleaned` · message `Outlook conditional comments`

```html
<!--[if mso]><table><tr><td><![endif]-->
<p><a href="{{resultsUrl}}">See the results</a></p>
<img src="/images/trophy.png" alt="Trophy">
<!--[if mso]></td></tr></table><![endif]-->
```

## 12. Pre-flight checklist

Before you hand over a draft:

- [ ] The kind is right, and every value is in that kind's list (or the
      layout's list for a layout). No other `{{…}}` appears anywhere.
- [ ] Every required value is inserted, as a whole link (or a block on its own
      line), outside any condition or inside a condition on that same value,
      not only tested in a `{{#if}}` or shown under another value's condition.
- [ ] Every `url`, `secretUrl` and `imageUrl` is a **whole** `href`/`src` or
      visible text: no query strings, anchors, redirects or tracking added.
- [ ] No private link in the subject, the `<title>`, `alt`, `title` or a style.
- [ ] Every `{{#if}}`/`{{#unless}}` is closed, sits between tags, and wraps
      whole elements. Optional links and images are inside a condition.
- [ ] `flag` values are only used in conditions.
- [ ] `html` blocks are on their own lines, not inside `<p>` or an attribute.
- [ ] Layout: a complete document with `{{content}}`, at most 600 px wide, and
      `{{#if unsubscribeUrl}}…{{/if}}` in the footer.
- [ ] A complete content email of an opt-out kind (listed in
      [section 5](#5-the-unsubscribe-link-and-the-footer-fallback) and the
      kinds table) has its own `{{unsubscribeUrl}}` link.
- [ ] Tables and inline styles; system fonts; absolute `https://` images with
      `alt`, `width` and `height`; no scripts, forms, buttons, SVG or
      conditional comments.
- [ ] The subject is plain text, not empty, under 300 characters.
- [ ] The check returns `ok` with no errors, and you have read its warnings
      and cleaned notes.

## 13. How to validate a draft

Run the real check rather than reasoning about it:

- **From a checkout of Yuyu** (Node 22.18 or later):

  ```bash
  npm run email-template:check -- registration-confirmed draft.html --subject "You're confirmed: {{event}}"
  npm run email-template:check -- layout layout.html
  npm run email-template:check -- registration-confirmed draft.html --layout layout.html --preview /tmp/preview.html
  ```

  `scripts/check-email-template.mjs` runs `checkEmailTemplate` and prints each
  issue as `ERROR`, `WARNING` or `CLEANED` with its line. `--preview` renders
  the draft with the catalogue's sample values (inside `--layout`, or the
  Standard layout) through `composeTemplatedEmail`, writes the HTML and prints
  the subject and plain-text part. A layout is previewed around Yuyu's
  Standard email of the first opt-out kind (`event-invite`), so its
  `{{#if unsubscribeUrl}}` footer shows; the script notes when a preview has
  no unsubscribe link. `--json` prints the whole result, with the
  cleaned HTML that would be saved. `-` reads the draft from standard input.
  It exits 0 when the draft can be saved and 1 when it cannot. Without
  `--subject`, the kind's default subject is checked.
- **In code or a test**: `checkEmailTemplate(kind, html, subject)` from
  `lib/emailTemplates/sanitize.ts` (pass `null` as the subject for the
  layout) returns `{ ok, issues, html, subject, fullDocument }`. `ok` is false
  when any issue has severity `error`; `warning` and `cleaned` issues do not
  stop a save. `line` is 1-based in the HTML as typed.
- **In the app**: the editor at Settings → **Email templates** runs the same
  check as you type, previews with sample values at desktop and phone widths
  (and the plain-text part), and **Send test to me** emails the sample to the
  member's own address.

Through Yuyu's MCP server ([MCP](../MCP.md#email-templates)) this guide is the
`yuyu://guides/email-templates` resource, and `validate_email_template` runs
the same check without saving anything. `save_email_template_draft` saves a
draft only: an owner or admin reviews it in the editor and saves it there
before any email uses it.

### Limits

<!-- BEGIN:generated:limits -->

| Limit | Value |
| --- | --- |
| Template HTML, as typed (characters) | 100,000 |
| Subject template (characters) | 300 |
| Rendered subject (characters, one line) | 240 |
| Conditions nested inside each other | 20 |
| Errors reported per check | 25 |

<!-- END:generated:limits -->

## 14. If you change the code

For coding agents working on Yuyu itself:

- A new organisation email needs a catalogue kind (`catalog.ts`), a
  **Standard** content preset that keeps the built-in wording (`presets.ts`)
  and its sender passing `organisationId` from the outbox; see `AGENTS.md`.
- After changing `catalog.ts`, `allowlist.ts` or a limit, run
  `npm run docs:agents` and commit the updated guide.
  `tests/unit/agent-email-template-guide.test.ts` fails until you do.
- When you change a rule in `sanitize.ts`, `engine.ts` or `render.ts`, update
  the prose here and the worked examples; the test runs every example.
