import type { EmailTemplateKindId } from "./catalog";

/*
 * Starting points for organisation email templates (docs/EMAIL_TEMPLATES.md).
 * Pure and client-safe: the editor offers them, and delivery uses the
 * "standard" ones for any email an organisation has not designed itself
 * once it has its own layout. "Standard" content keeps Yuyu's built-in
 * wording, so a layout alone changes the look and nothing else.
 */

export type EmailTemplatePreset = {
  id: string;
  name: string;
  description: string;
  html: string;
  /** Content presets only; layouts have no subject. */
  subject?: string;
};

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const SERIF = "Georgia, 'Times New Roman', Times, serif";
const HEAD = `<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{subject}}</title>
</head>`;

export const STANDARD_PRESET_ID = "standard";

export const LAYOUT_PRESETS: readonly EmailTemplatePreset[] = [
  {
    id: STANDARD_PRESET_ID,
    name: "Standard",
    description: "Yuyu's own frame: the site logo on top and the standard footer.",
    html: `<!DOCTYPE html>
<html>
${HEAD}
<body style="font-family: ${SANS}; background-color: #f8f9fa; margin: 0; padding: 20px; color: #1c1b1f;">
  <div style="max-width: 600px; margin: 40px auto; background-color: #ffffff; border: 1px solid #e0e0e0; border-radius: 16px; overflow: hidden;">
    {{platformHeader}}
    <div style="padding: 32px; font-size: 16px; line-height: 1.5; color: #49454f;">
      {{content}}
    </div>
    <div style="background-color: #f4f4f2; padding: 16px; text-align: center; font-size: 12px; color: #79747e; border-top: 1px solid #e0e0e0;">
      {{platformFooter}}
      {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #79747e; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
    </div>
  </div>
</body>
</html>`,
  },
  {
    id: "brand-band",
    name: "Brand band",
    description: "A bold header in your brand colour with your logo or name.",
    html: `<!DOCTYPE html>
<html>
${HEAD}
<body style="font-family: ${SANS}; background-color: #f4f4f2; margin: 0; padding: 20px; color: #1c1b1f;">
  <div style="max-width: 600px; margin: 24px auto; background-color: #ffffff; border-radius: 16px; overflow: hidden;">
    <div style="background-color: {{accentColor}}; color: {{accentTextColor}}; padding: 28px 32px;">
      {{#if organisationLogoUrl}}<img src="{{organisationLogoUrl}}" alt="{{organisation}}" height="40" style="display: block; height: 40px; width: auto; border: 0; margin-bottom: 12px;">{{/if}}
      <p style="margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em;">{{organisation}}</p>
    </div>
    <div style="padding: 32px; font-size: 16px; line-height: 1.6; color: #3f3e44;">
      {{content}}
    </div>
    <div style="padding: 18px 32px; font-size: 12px; line-height: 1.6; color: #79747e; border-top: 1px solid #ecebe8;">
      Sent by <a href="{{organisationUrl}}" style="color: #79747e;">{{organisation}}</a> through {{platformName}}.
      {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #79747e; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
    </div>
  </div>
</body>
</html>`,
  },
  {
    id: "minimal",
    name: "Minimal",
    description: "Plain and quiet, like a personal note. No boxes or colours.",
    html: `<!DOCTYPE html>
<html>
${HEAD}
<body style="font-family: ${SANS}; background-color: #ffffff; margin: 0; padding: 20px; color: #1c1b1f;">
  <div style="max-width: 560px; margin: 16px auto;">
    <div style="padding: 0 0 18px; border-bottom: 1px solid #e7e6e2; margin-bottom: 28px;">
      {{#if organisationLogoUrl}}<img src="{{organisationLogoUrl}}" alt="{{organisation}}" height="32" style="display: block; height: 32px; width: auto; border: 0; margin: 0 0 8px;">{{/if}}
      <p style="margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: #6b6a70;">{{organisation}}</p>
    </div>
    <div style="font-size: 16px; line-height: 1.6; color: #2a2a2e;">
      {{content}}
    </div>
    <div style="margin-top: 32px; padding-top: 16px; border-top: 1px solid #e7e6e2; font-size: 12px; line-height: 1.6; color: #8a8990;">
      {{organisation}} · sent through {{platformName}}
      {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #8a8990; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
    </div>
  </div>
</body>
</html>`,
  },
  {
    id: "card",
    name: "Rounded card",
    description: "A soft tinted background with a centred card and an accent line.",
    html: `<!DOCTYPE html>
<html>
${HEAD}
<body style="font-family: ${SANS}; background-color: #eef0f5; margin: 0; padding: 24px 12px; color: #1c1b1f;">
  <div style="max-width: 600px; margin: 0 auto;">
    <div style="text-align: center; padding: 8px 0 20px;">
      {{#if organisationLogoUrl}}<img src="{{organisationLogoUrl}}" alt="{{organisation}}" height="44" style="display: inline-block; height: 44px; width: auto; border: 0;">{{else}}<span style="font-size: 20px; font-weight: 700; color: #1c1b1f;">{{organisation}}</span>{{/if}}
    </div>
    <div style="background-color: #ffffff; border-radius: 20px; border-top: 6px solid {{accentColor}}; padding: 36px 32px; font-size: 16px; line-height: 1.6; color: #3f3e44; box-shadow: 0 6px 24px rgba(20, 20, 40, 0.06);">
      {{content}}
    </div>
    <div style="text-align: center; padding: 20px 12px; font-size: 12px; line-height: 1.6; color: #7c7f8a;">
      <a href="{{organisationUrl}}" style="color: #7c7f8a;">{{organisation}}</a><br>
      {{platformFooter}}
      {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #7c7f8a; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
    </div>
  </div>
</body>
</html>`,
  },
  {
    id: "letter",
    name: "Letter",
    description: "Warm paper, a serif heading and a signed-off feel.",
    html: `<!DOCTYPE html>
<html>
${HEAD}
<body style="font-family: ${SANS}; background-color: #f6f1e9; margin: 0; padding: 20px; color: #2b2a28;">
  <div style="max-width: 580px; margin: 24px auto; background-color: #fffdf8; border: 1px solid #e9e1d3; border-radius: 6px; padding: 40px 40px 32px;">
    <div style="text-align: center; padding-bottom: 22px; margin-bottom: 28px; border-bottom: 1px solid #e9e1d3;">
      {{#if organisationLogoUrl}}<img src="{{organisationLogoUrl}}" alt="{{organisation}}" height="40" style="display: inline-block; height: 40px; width: auto; border: 0; margin-bottom: 10px;"><br>{{/if}}
      <span style="font-family: ${SERIF}; font-size: 24px; color: #2b2a28;">{{organisation}}</span>
    </div>
    <div style="font-size: 16px; line-height: 1.65; color: #3a3833;">
      {{content}}
    </div>
    <p style="margin: 28px 0 0; font-family: ${SERIF}; font-size: 16px; font-style: italic; color: #5c564c;">— {{organisation}}</p>
    <div style="margin-top: 28px; padding-top: 16px; border-top: 1px solid #e9e1d3; font-size: 12px; line-height: 1.6; color: #8b8273; text-align: center;">
      Sent through {{platformName}}
      {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #8b8273; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
    </div>
  </div>
</body>
</html>`,
  },
  {
    id: "classic-tables",
    name: "Classic (tables)",
    description: "Built from tables for the widest support, including older Outlook.",
    html: `<!DOCTYPE html>
<html>
${HEAD}
<body style="margin: 0; padding: 0; background-color: #f2f2f2;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f2f2f2">
    <tr>
      <td align="center" style="padding: 24px 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width: 100%; max-width: 600px; background-color: #ffffff; border: 1px solid #dddddd;">
          <tr>
            <td style="background-color: {{accentColor}}; padding: 24px 28px; font-family: ${SANS}; font-size: 22px; font-weight: bold; color: {{accentTextColor}};">
              {{#if organisationLogoUrl}}<img src="{{organisationLogoUrl}}" alt="{{organisation}}" height="36" style="display: block; height: 36px; width: auto; border: 0;">{{else}}{{organisation}}{{/if}}
            </td>
          </tr>
          <tr>
            <td style="padding: 32px 28px; font-family: ${SANS}; font-size: 16px; line-height: 1.6; color: #333333;">
              {{content}}
            </td>
          </tr>
          <tr>
            <td style="padding: 16px 28px; background-color: #fafafa; border-top: 1px solid #eeeeee; font-family: ${SANS}; font-size: 12px; line-height: 1.6; color: #888888;">
              {{organisation}} · {{platformFooter}}
              {{#if unsubscribeUrl}}<br><a href="{{unsubscribeUrl}}" style="color: #888888; text-decoration: underline;">Unsubscribe or change your email preferences</a>{{/if}}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`,
  },
];

// Building blocks for content presets. All colours come from the layout's
// brand colour, so one choice restyles every email.
const h2 = (text: string) => `<h2 style="margin: 0 0 16px; color: #18181B; font-size: 20px; font-weight: 600;">${text}</h2>`;
const p = (html: string) => `<p style="margin: 0 0 16px;">${html}</p>`;
const small = (html: string) => `<p style="margin: 0 0 16px; font-size: 13px; color: #6b6a70; overflow-wrap: anywhere;">${html}</p>`;
const button = (url: string, label: string) =>
  `<p style="margin: 28px 0;"><a href="{{${url}}}" style="display: inline-block; background-color: {{accentColor}}; color: {{accentTextColor}}; padding: 14px 26px; border-radius: 999px; text-decoration: none; font-weight: 600; font-size: 16px;">${label}</a></p>`;
const outline = (url: string, label: string) =>
  `<a href="{{${url}}}" style="display: inline-block; margin: 6px 8px 6px 0; padding: 12px 22px; border-radius: 999px; text-decoration: none; font-weight: 600; font-size: 16px; color: {{accentColor}}; border: 2px solid {{accentColor}};">${label}</a>`;
const solid = (url: string, label: string) =>
  `<a href="{{${url}}}" style="display: inline-block; margin: 6px 8px 6px 0; padding: 14px 24px; border-radius: 999px; text-decoration: none; font-weight: 600; font-size: 16px; background-color: {{accentColor}}; color: {{accentTextColor}};">${label}</a>`;
const linkLine = (url: string) => small(`Or copy this link: <a href="{{${url}}}" style="color: #18181B;">{{${url}}}</a>`);
const lines = (...parts: string[]) => parts.filter(Boolean).join("\n");

const team = "{{#if teamName}} with team <strong>{{teamName}}</strong>{{/if}}";
const children = lines(
  "{{childTickets}}",
  `{{#if childrenNotAdded}}<p style="margin: 24px 0; padding: 16px; border-radius: 12px; background-color: #fff8e1; font-size: 14px; color: #49454f;">{{childrenNotAdded}}</p>{{/if}}`,
);
const calendar = `{{#if calendarUrl}}<p style="margin: 0 0 16px; font-size: 14px;"><a href="{{calendarUrl}}" style="color: #18181B;">Add to Google Calendar</a> · an .ics invite is attached for other calendar apps.</p>{{/if}}`;
const signoff = p("See you there,<br>{{organisation}}");

type KindPresets = Record<EmailTemplateKindId, EmailTemplatePreset[]>;

export const CONTENT_PRESETS: KindPresets = {
  "registration-confirmed": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording: status, event details, calendar and ticket.",
      subject: "RSVP Confirmed: {{event}}",
      html: lines(
        h2("RSVP Status: Confirmed"),
        p(`{{greeting}}<br><br>Thank you for registering for <strong>{{event}}</strong>${team}. Your RSVP has been confirmed. We look forward to seeing you!`),
        "{{eventDetails}}",
        `{{#if calendarUrl}}<div style="text-align: center; margin: 24px 0;">${solid("calendarUrl", "Add to Google Calendar")}<p style="font-size: 12px; color: #79747e; margin: 12px 0 0;">An .ics calendar invite is also attached for other calendar apps.</p></div>{{/if}}`,
        `<div style="text-align: center; margin: 32px 0 8px;">${solid("ticketUrl", "View Your Ticket &amp; QR Code")}</div>`,
        `<p style="font-size: 14px; text-align: center; color: #79747e; margin: 0 0 24px; overflow-wrap: anywhere;">Or copy and paste this link:<br><a href="{{ticketUrl}}" style="color: #18181B;">{{ticketUrl}}</a></p>`,
        "{{walletButtons}}",
        children,
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Warm and personal, with the essentials up front.",
      subject: "You're in! See you at {{event}}",
      html: lines(
        h2("You're in! 🎉"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p(`Your place at <strong>{{event}}</strong>${team} is confirmed. We can't wait to see you.`),
        `<table role="presentation" style="margin: 0 0 16px; border-collapse: collapse; font-size: 15px;">
  <tr><td style="padding: 4px 16px 4px 0; color: #79747e;">When</td><td style="padding: 4px 0;">{{startsAt}}</td></tr>
  {{#if location}}<tr><td style="padding: 4px 16px 4px 0; color: #79747e;">Where</td><td style="padding: 4px 0;">{{location}}</td></tr>{{/if}}
</table>`,
        p("Bring your ticket on your phone: we'll scan the QR code at the door."),
        button("ticketUrl", "Open my ticket"),
        "{{walletButtons}}",
        calendar,
        children,
        signoff,
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "Two lines and the ticket.",
      subject: "Confirmed: {{event}}",
      html: lines(
        p(`{{greeting}} you're confirmed for <strong>{{event}}</strong>{{#if startsAt}} on {{startsAt}}{{/if}}.`),
        button("ticketUrl", "View ticket"),
        linkLine("ticketUrl"),
        "{{walletButtons}}",
        children,
      ),
    },
  ],
  "registration-waitlisted": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording for the waitlist.",
      subject: "RSVP Waitlisted: {{event}}",
      html: lines(
        h2("RSVP Status: Waitlisted"),
        p(`{{greeting}}<br><br>Thank you for registering for <strong>{{event}}</strong>${team}. The event is currently at capacity, so you've been placed on the waitlist. We will notify you if a spot opens up!`),
        children,
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Reassuring, with a link to their registration.",
      subject: "You're on the waitlist for {{event}}",
      html: lines(
        h2("You're on the waitlist"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p(`<strong>{{event}}</strong> is full right now, so we've added you${team} to the waitlist. If a place opens up, we'll send you a ticket straight away, so there's nothing you need to do.`),
        `{{#if ticketUrl}}${button("ticketUrl", "See my registration")}{{/if}}`,
        p("Can't come any more? Open your registration and cancel, so the next person can have the place."),
        children,
        p("Fingers crossed,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "One line.",
      subject: "Waitlisted: {{event}}",
      html: lines(p(`{{greeting}} {{event}} is full, so you're on the waitlist. We'll email you if a place opens up.`), children),
    },
  ],
  "registration-pending": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording while waiting for approval.",
      subject: "RSVP Pending Approval: {{event}}",
      html: lines(
        h2("RSVP Status: Pending Approval"),
        p(`{{greeting}}<br><br>Thank you for registering for <strong>{{event}}</strong>${team}. Your RSVP is pending organizer approval. We will let you know once it's reviewed.`),
        children,
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Explains what happens next.",
      subject: "We've got your registration for {{event}}",
      html: lines(
        h2("Thanks, we've got it"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p(`Thanks for registering for <strong>{{event}}</strong>${team}. Our team reviews every registration, and we'll email you as soon as yours has been looked at.`),
        `{{#if ticketUrl}}${button("ticketUrl", "See my registration")}{{/if}}`,
        children,
        p("Thanks for your patience,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "One line.",
      subject: "Received: {{event}}",
      html: lines(p(`{{greeting}} we've received your registration for <strong>{{event}}</strong>. We'll let you know once it's reviewed.`), children),
    },
  ],
  "registration-declined": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording for a declined registration.",
      subject: "RSVP Update: Declined - {{event}}",
      html: lines(
        h2("RSVP Update: Declined"),
        p(`{{greeting}}<br><br>We regret to inform you that your RSVP request for <strong>{{event}}</strong>{{#if teamName}} (team <strong>{{teamName}}</strong>){{/if}} has been declined by the organizer.{{#if alsoFor}} This also applies to <strong>{{alsoFor}}</strong>.{{/if}}`),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Kind and brief, pointing to future events.",
      subject: "About your registration for {{event}}",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p(`Thank you for your interest in <strong>{{event}}</strong>. Unfortunately we're not able to offer you a place this time{{#if teamName}} (team {{teamName}}){{/if}}.{{#if alsoFor}} This also applies to {{alsoFor}}.{{/if}}`),
        p(`We'd love to see you at a future event. <a href="{{organisationUrl}}" style="color: #18181B;">See what else is coming up</a>.`),
        p("Best wishes,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "One line.",
      subject: "Registration declined: {{event}}",
      html: p(`{{greeting}} your registration for <strong>{{event}}</strong> was not approved.{{#if alsoFor}} This also applies to {{alsoFor}}.{{/if}}`),
    },
  ],
  "crew-ticket": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's crew wording with details and the crew ticket.",
      subject: "You're on the crew for {{event}}",
      html: lines(
        h2("You're on the crew"),
        p(`{{greeting}}<br><br>You're on the crew for <strong>{{event}}</strong>. This is your crew ticket — show it at check-in.`),
        "{{eventDetails}}",
        `{{#if calendarUrl}}<div style="text-align: center; margin: 24px 0;">${solid("calendarUrl", "Add to Google Calendar")}</div>{{/if}}`,
        `<div style="text-align: center; margin: 32px 0 8px;">${solid("ticketUrl", "View Your Ticket &amp; QR Code")}</div>`,
        `<p style="font-size: 14px; text-align: center; color: #79747e; overflow-wrap: anywhere;">Or copy and paste this link:<br><a href="{{ticketUrl}}" style="color: #18181B;">{{ticketUrl}}</a></p>`,
        "{{walletButtons}}",
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Welcomes them to the team.",
      subject: "Welcome to the {{event}} crew",
      html: lines(
        h2("Welcome to the crew!"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Thanks for helping make <strong>{{event}}</strong> happen. Here's your crew ticket: show it at check-in and you're in."),
        "{{eventDetails}}",
        button("ticketUrl", "Open my crew ticket"),
        "{{walletButtons}}",
        calendar,
        p("Thank you,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The ticket, nothing else.",
      subject: "Crew ticket: {{event}}",
      html: lines(p("{{greeting}} you're on the crew for <strong>{{event}}</strong>."), button("ticketUrl", "Crew ticket"), linkLine("ticketUrl"), "{{walletButtons}}"),
    },
  ],
  "registration-sign-in": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording asking the account holder to sign in.",
      subject: "Sign in to register · {{event}}",
      html: lines(
        h2("Sign in to register"),
        p("Hello,<br><br>Someone used this email address to register for <strong>{{event}}</strong> without signing in. This address belongs to a {{platformName}} account, so no registration was made."),
        p("If it was you, sign in with this address and register from the event page. Your ticket then appears in your account."),
        button("eventUrl", "Open the event"),
        small("{{eventUrl}}"),
        small("If it wasn't you, you can ignore this email."),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Same message, warmer tone.",
      subject: "One more step to register for {{event}}",
      html: lines(
        p("Hi there,"),
        p("You (or someone using your address) tried to register for <strong>{{event}}</strong> without signing in. You already have a {{platformName}} account, so please sign in first and register from the event page: your ticket will then be in your account."),
        button("eventUrl", "Sign in and register"),
        small("Didn't try to register? No problem, just ignore this email."),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "Brief instruction and link.",
      subject: "Sign in to register for {{event}}",
      html: lines(p("Hello, this address has a {{platformName}} account. Sign in to register for <strong>{{event}}</strong>; no registration was made."), button("eventUrl", "Open the event"), small("Not you? Ignore this email.")),
    },
  ],
  "event-invite": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's invitation wording.",
      subject: "You’re invited: {{event}}",
      html: lines(h2("You’re invited"), p("<strong>{{organisation}}</strong> invited you to <strong>{{event}}</strong>."), p("Open the event and register with this email address."), button("eventUrl", "View event"), small("{{eventUrl}}")),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "A warm personal invitation.",
      subject: "{{organisation}} would love to see you at {{event}}",
      html: lines(
        h2("You're invited ✉️"),
        p("Hi there,"),
        p("We'd love for you to join us at <strong>{{event}}</strong>. This is an invitation-only event, so please register using this email address."),
        button("eventUrl", "Accept and register"),
        p("Hope to see you there,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "Just the invitation and link.",
      subject: "Invitation: {{event}}",
      html: lines(p("{{organisation}} invited you to <strong>{{event}}</strong>. Register with this email address."), button("eventUrl", "Register")),
    },
  ],
  "attendance-check": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with Yes and No buttons.",
      subject: "{{#if isReminder}}Reminder: are{{else}}Are{{/if}} you still coming to {{event}}?",
      html: lines(
        h2("Are you still coming?"),
        p(`{{greeting}}<br><br>{{organisation}} would like to know whether you can still make it to <strong>{{event}}</strong>. Your answer helps them plan.{{#if releaseOnDecline}} If you can't come, answering No gives up your place so someone else can have it.{{/if}}`),
        `<table role="presentation" style="margin: 16px 0; border-collapse: collapse; font-size: 15px; color: #1c1b1f;">
  <tr><td style="padding: 4px 12px 4px 0; color: #79747e;">When</td><td style="padding: 4px 0;">{{eventDate}}</td></tr>
  {{#if location}}<tr><td style="padding: 4px 12px 4px 0; color: #79747e;">Where</td><td style="padding: 4px 0;">{{location}}</td></tr>{{/if}}
</table>`,
        `<p style="margin: 24px 0 8px;">${solid("yesUrl", "Yes, I'll be there")}${outline("noUrl", "No, I can't make it")}</p>`,
        small("Each button opens a short page where you confirm your answer. You can change it there until the event starts. This link is personal; please don't forward it."),
        small("{{attendUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Light and quick to answer.",
      subject: "{{#if isReminder}}Quick reminder: {{/if}}Still joining us at {{event}}?",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p(`<strong>{{event}}</strong> is coming up on {{eventDate}}{{#if location}} at {{location}}{{/if}}. Could you let us know if you're still coming? It takes one click.{{#if releaseOnDecline}} If you can't make it, saying No passes your place to someone on the waitlist.{{/if}}`),
        `<p style="margin: 24px 0;">${solid("yesUrl", "I'll be there")}${outline("noUrl", "I can't make it")}</p>`,
        small("This link is just for you, so please don't forward it."),
        p("Thanks!<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The question and two buttons.",
      subject: "Still coming to {{event}}?",
      html: lines(p("{{greeting}} are you still coming to <strong>{{event}}</strong> ({{eventDate}})?"), `<p style="margin: 20px 0;">${solid("yesUrl", "Yes")}${outline("noUrl", "No")}</p>`),
    },
  ],
  "team-created": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the team page and join link.",
      subject: "{{#if isNewLeader}}You now lead {{teamName}} · {{event}}{{/if}}{{#if isLinkReset}}New team page link for {{teamName}} · {{event}}{{/if}}{{#if isNewTeam}}Your team {{teamName}} · {{event}}{{/if}}",
      html: lines(
        h2("Your team page"),
        p(`{{greeting}}<br><br>{{#if isNewLeader}}You are now the leader of team <strong>{{teamName}}</strong> for <strong>{{event}}</strong>.{{/if}}{{#if isLinkReset}}The link to the team page of <strong>{{teamName}}</strong> for <strong>{{event}}</strong> was reset. Earlier team page links no longer work.{{/if}}{{#if isNewTeam}}Your team <strong>{{teamName}}</strong> is registered for <strong>{{event}}</strong>.{{/if}}`),
        p("Use your private team page to add or remove members, rename the team, and share the join link. Keep this link to yourself: anyone with it can manage the team."),
        button("manageUrl", "Manage your team"),
        small("{{manageUrl}}"),
        `<h3 style="margin: 24px 0 8px; color: #18181B; font-size: 16px;">Invite teammates</h3>`,
        p("Share this join link with your teammates so they can register into your team:"),
        small(`<a href="{{joinUrl}}" style="color: #18181B;">{{joinUrl}}</a>`),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Encouraging, with clear next steps.",
      subject: "{{teamName}} is ready for {{event}}",
      html: lines(
        h2("Your team is set up"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p(`{{#if isNewTeam}}Team <strong>{{teamName}}</strong> is registered for <strong>{{event}}</strong>. Nice!{{/if}}{{#if isNewLeader}}You're now leading <strong>{{teamName}}</strong> at <strong>{{event}}</strong>.{{/if}}{{#if isLinkReset}}Here's the new link to <strong>{{teamName}}</strong>'s team page; old links no longer work.{{/if}}`),
        `<ol style="margin: 0 0 16px; padding-left: 22px;"><li>Share the join link with your teammates.</li><li>Check the team page to see who has joined.</li><li>Keep the team page link private: it lets anyone manage the team.</li></ol>`,
        button("manageUrl", "Open team page"),
        p(`Join link for teammates: <a href="{{joinUrl}}" style="color: #18181B; overflow-wrap: anywhere;">{{joinUrl}}</a>`),
        p("Good luck,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "Two links.",
      subject: "Team {{teamName}} · {{event}}",
      html: lines(
        p("{{greeting}} here are the links for team <strong>{{teamName}}</strong> at <strong>{{event}}</strong>."),
        button("manageUrl", "Manage team (private)"),
        small(`Teammates join with: <a href="{{joinUrl}}" style="color: #18181B;">{{joinUrl}}</a>`),
      ),
    },
  ],
  "team-member-added": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the registration link.",
      subject: "You're on team {{teamName}} · {{event}}",
      html: lines(
        h2("You're on the team"),
        p("{{greeting}}<br><br>{{#if addedBy}}{{addedBy}} added you{{else}}Your team leader added you{{/if}} to team <strong>{{teamName}}</strong> for <strong>{{event}}</strong>. {{statusLine}}"),
        p("Your registration page shows your ticket, your team, and lets you leave the team if you can't make it."),
        button("ticketUrl", "View your registration"),
        small("{{ticketUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "A welcome to the team.",
      subject: "Welcome to {{teamName}}!",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Welcome aboard! {{#if addedBy}}{{addedBy}}{{else}}Your team leader{{/if}} added you to <strong>{{teamName}}</strong> for <strong>{{event}}</strong>. {{statusLine}}"),
        button("ticketUrl", "See my registration"),
        p("See you there,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The news and the link.",
      subject: "Added to {{teamName}} · {{event}}",
      html: lines(p("{{greeting}} you're on team <strong>{{teamName}}</strong> for {{event}}. {{statusLine}}"), button("ticketUrl", "Registration")),
    },
  ],
  "group-booking": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with every pass and the manage link.",
      subject: "{{#if isNewBooking}}You're registered: {{group}}{{/if}}{{#if isRepeatBooking}}Your registration for {{group}}{{/if}}{{#if isLostPasses}}Your passes for {{group}}{{/if}}",
      html: lines(
        h2("{{group}}"),
        p(`{{greeting}}<br><br>{{#if isNewBooking}}You're registered for <strong>{{group}}</strong>. Each person has their own pass with one QR code that works at every event below.{{/if}}{{#if isRepeatBooking}}Someone tried to register this email for <strong>{{group}}</strong> again. It's already registered, so here are your passes and a new link to manage the booking.{{/if}}{{#if isLostPasses}}Here are your passes for <strong>{{group}}</strong> and a new link to manage the booking.{{/if}}`),
        "{{passes}}",
        `{{#if printUrl}}<p style="margin: 0 0 16px;"><a href="{{printUrl}}" style="color: #18181B; font-weight: 600;">Print all passes</a> (each on its own page)</p>{{/if}}`,
        `<h3 style="margin: 24px 0 8px; color: #18181B; font-size: 16px;">Change your booking</h3>`,
        p("Use this private link to add or cancel events for anyone in your booking. Keep it to yourself: anyone with it can change the booking.{{#unless isNewBooking}} Your earlier manage link keeps working until you add or cancel something with this one; after that, only this link works. This link stops working if nothing is changed with it within 30 days.{{/unless}}"),
        button("manageUrl", "Manage your booking"),
        small("{{manageUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Excited, with the passes front and centre.",
      subject: "Your passes for {{group}}",
      html: lines(
        h2("Your passes are ready"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Here's everything you need for <strong>{{group}}</strong>. Each person has their own pass, and one QR code gets them into every event listed."),
        "{{passes}}",
        `{{#if printUrl}}<p style="margin: 0 0 16px;"><a href="{{printUrl}}" style="color: #18181B;">Print all passes</a></p>{{/if}}`,
        p("Plans changed? Add or cancel events any time with your private booking link:"),
        button("manageUrl", "Manage my booking"),
        p("Have a great time,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "Passes and the manage link.",
      subject: "Passes: {{group}}",
      html: lines("{{passes}}", button("manageUrl", "Manage booking (private)")),
    },
  ],
  "submission-received": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's receipt wording.",
      subject: "Submission received · {{event}}",
      html: lines(
        h2("Your project is in"),
        p("{{greeting}}<br><br>We received <strong>{{projectTitle}}</strong>{{#if teamName}} for team <strong>{{teamName}}</strong>{{/if}} for <strong>{{event}}</strong>."),
        p("You can still edit or withdraw it until submissions close."),
        button("eventUrl", "View the event"),
        small("{{eventUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Celebrates the submission.",
      subject: "🎉 {{projectTitle}} is submitted",
      html: lines(
        h2("Nice work!"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("<strong>{{projectTitle}}</strong>{{#if teamName}} by {{teamName}}{{/if}} is safely submitted to <strong>{{event}}</strong>. You can keep improving it until submissions close."),
        button("eventUrl", "Go to the event"),
        p("Good luck with judging!<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "A one-line receipt.",
      subject: "Received: {{projectTitle}}",
      html: p("{{greeting}} we received <strong>{{projectTitle}}</strong> for {{event}}. You can edit it until submissions close."),
    },
  ],
  "proposal-received": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's receipt wording with the proposal link.",
      subject: "Proposal received · {{event}}",
      html: lines(
        h2("Your proposal is in"),
        p("{{greeting}}<br><br>We received <strong>{{proposalTitle}}</strong>{{#if formatName}} ({{formatName}}){{/if}} for <strong>{{event}}</strong>. The organisers will let you know their decision."),
        p("{{#if privateLink}}You can edit or withdraw it while the call is open. Keep this link to yourself: anyone with it can change your proposal.{{else}}You can edit or withdraw it on the call page while the call is open.{{/if}}"),
        button("manageUrl", "View your proposal"),
        small("{{manageUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Thanks the speaker for proposing.",
      subject: "Thanks for your proposal to {{event}}",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Thank you for proposing <strong>{{proposalTitle}}</strong> for <strong>{{event}}</strong>! We'll read every proposal and get back to you once we've decided."),
        button("manageUrl", "See or edit my proposal"),
        small("{{#if privateLink}}This link is just for you: anyone with it can change your proposal.{{/if}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "A one-line receipt.",
      subject: "Proposal received: {{event}}",
      html: lines(p("{{greeting}} we received {{proposalTitle}} for {{event}}."), button("manageUrl", "View proposal")),
    },
  ],
  "proposal-accepted": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's acceptance wording with the confirm link.",
      subject: "Your proposal was accepted · {{event}}",
      html: lines(
        h2("Your proposal was accepted"),
        p("{{greeting}}<br><br>Good news: the organisers of <strong>{{event}}</strong> accepted <strong>{{proposalTitle}}</strong>{{#if formatName}} ({{formatName}}){{/if}}."),
        p("Please let them know whether you can speak. {{#if privateLink}}Keep this link to yourself: anyone with it can answer for you.{{else}}Sign in with this email address to answer on the call page.{{/if}}"),
        button("respondUrl", "Confirm or decline"),
        small("{{respondUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Celebrates the acceptance.",
      subject: "🎉 You're speaking at {{event}}!",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("We loved <strong>{{proposalTitle}}</strong> and would be delighted to have you speak at <strong>{{event}}</strong>. Can you make it? Let us know with the button below."),
        button("respondUrl", "Yes, I can (or no, sorry)"),
        small("{{#if privateLink}}This link is just for you: anyone with it can answer for you.{{/if}}"),
        p("Thank you,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "A one-line acceptance.",
      subject: "Accepted: {{proposalTitle}}",
      html: lines(p("{{greeting}} {{proposalTitle}} was accepted for {{event}}. Please confirm."), button("respondUrl", "Confirm or decline")),
    },
  ],
  "proposal-waitlisted": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's waiting list wording.",
      subject: "Your proposal is on the waiting list · {{event}}",
      html: lines(
        h2("You're on the waiting list"),
        p("{{greeting}}<br><br>Thank you for proposing <strong>{{proposalTitle}}</strong>{{#if formatName}} ({{formatName}}){{/if}} for <strong>{{event}}</strong>. The organisers have put it on their waiting list and will email you if a place opens up."),
        button("eventUrl", "See the event"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Warm, with hope for a place.",
      subject: "You're on our waiting list for {{event}}",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Thank you for <strong>{{proposalTitle}}</strong>! We had more great proposals than slots, so it's on our waiting list for now. We'll be in touch straight away if a place opens up."),
        p("Thank you,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "A one-line notice.",
      subject: "Waiting list: {{proposalTitle}}",
      html: p("{{greeting}} {{proposalTitle}} is on the waiting list for {{event}}. We'll email you if a place opens up."),
    },
  ],
  "proposal-rejected": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording for a proposal that wasn't selected.",
      subject: "About your proposal · {{event}}",
      html: lines(
        h2("Thank you for your proposal"),
        p("{{greeting}}<br><br>Thank you for proposing <strong>{{proposalTitle}}</strong>{{#if formatName}} ({{formatName}}){{/if}} for <strong>{{event}}</strong>. The organisers received more proposals than they have room for, and didn't select this one this time."),
        button("eventUrl", "See the event"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Kind, with an invitation to come along.",
      subject: "Thank you for proposing to {{event}}",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Thank you for sending us <strong>{{proposalTitle}}</strong>. Choosing was hard, and we couldn't fit it into this programme. We hope you'll still join us at <strong>{{event}}</strong>, and propose again next time."),
        button("eventUrl", "See the event"),
        p("Thank you,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "A one-line notice.",
      subject: "Your proposal to {{event}}",
      html: p("{{greeting}} thank you for proposing {{proposalTitle}} for {{event}}. It wasn't selected this time."),
    },
  ],
  "submission-link": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the private link.",
      subject: "Your submission link · {{event}}",
      html: lines(
        h2("Submit your project"),
        p("{{greeting}}<br><br>Use this private link to draft, submit, edit, or withdraw your project for <strong>{{event}}</strong>. Keep it to yourself: anyone with it can change your submission. Requesting a new link retires this one."),
        button("submitUrl", "Open your submission"),
        small("{{submitUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Encouraging, with a privacy reminder.",
      subject: "Here's your link to submit for {{event}}",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Ready to share what you built at <strong>{{event}}</strong>? Use your personal link to draft and submit your project. You can come back and edit it until submissions close."),
        button("submitUrl", "Start my submission"),
        small("This link is just for you: anyone with it can change your submission."),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The link.",
      subject: "Submission link: {{event}}",
      html: lines(p("{{greeting}} here is your private submission link for {{event}}."), button("submitUrl", "Submit project")),
    },
  ],
  "results-published": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's announcement wording.",
      subject: "Results are out · {{event}}",
      html: lines(h2("The results are in"), p("{{greeting}}<br><br>The organisers of <strong>{{event}}</strong> have published the results. Thank you for taking part."), button("resultsUrl", "See the results"), small("{{resultsUrl}}")),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Thanks everyone for taking part.",
      subject: "🏆 The {{event}} results are here",
      html: lines(
        h2("The results are here!"),
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Thank you for everything you put into <strong>{{event}}</strong>. The judges have finished, and the results are now published."),
        button("resultsUrl", "See who won"),
        p("Thank you for taking part,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The link.",
      subject: "Results: {{event}}",
      html: lines(p("{{greeting}} the results for {{event}} are published."), button("resultsUrl", "See results")),
    },
  ],
  "feedback-certificate": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's certificate wording.",
      subject: "Your certificate · {{event}}",
      html: lines(
        h2("Get your certificate"),
        p("{{greeting}}<br><br>Thanks for sending feedback. Use this link to get your certificate of participation. If you did not send feedback for this event, ignore this email: nothing is attached to your registration unless you open the link and confirm."),
        p("<strong>{{event}}</strong>"),
        button("certificateUrl", "Get your certificate"),
        small("{{certificateUrl}}"),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "Thanks them for the feedback.",
      subject: "Thanks for your feedback on {{event}}",
      html: lines(
        p(`{{#if name}}Hi {{name}},{{else}}Hi there,{{/if}}`),
        p("Thank you for telling us what you thought of <strong>{{event}}</strong>. As promised, here's your certificate of participation."),
        button("certificateUrl", "Download my certificate"),
        small("Didn't send feedback? Just ignore this email: nothing happens unless you open the link and confirm."),
        p("With thanks,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The link.",
      subject: "Certificate: {{event}}",
      html: lines(p("{{greeting}} your certificate for {{event}} is ready."), button("certificateUrl", "Get certificate")),
    },
  ],
  "follower-confirm": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's confirmation wording.",
      subject: "Confirm you want news from {{organisation}}",
      html: lines(
        h2("Confirm you want to follow {{organisation}}"),
        p("Hello,<br><br>Someone asked to hear about future events from <strong>{{organisation}}</strong> at this email address. Confirm it was you and we'll email you when they announce a new event."),
        button("confirmUrl", "Yes, follow"),
        small("{{confirmUrl}}"),
        small("The link works for 7 days. If it wasn't you, ignore this email: nothing happens unless you confirm."),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The link.",
      subject: "Follow {{organisation}}?",
      html: lines(p("Confirm you want to hear about new events from {{organisation}}."), button("confirmUrl", "Confirm"), small("Didn't ask? Ignore this email.")),
    },
  ],
  "follower-new-event": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's announcement wording with the event details.",
      subject: "New event from {{organisation}}: {{event}}",
      html: lines(
        h2("{{event}}"),
        p("Hello,<br><br><strong>{{organisation}}</strong> has announced a new event."),
        "{{eventDetails}}",
        button("eventUrl", "See the event"),
        small("{{eventUrl}}"),
        small("You're getting this because you follow {{organisation}}."),
      ),
    },
    {
      id: "friendly",
      name: "Friendly",
      description: "A warmer invitation to come along.",
      subject: "You're invited: {{event}}",
      html: lines(
        h2("Something new from {{organisation}} ✨"),
        p("Hi there,"),
        p("We've just announced <strong>{{event}}</strong>{{#if startsAt}}, starting {{startsAt}}{{/if}}{{#if location}} at {{location}}{{/if}}. We'd love to see you there."),
        button("eventUrl", "Take a look"),
        p("See you soon,<br>{{organisation}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The event and the link.",
      subject: "{{event}}",
      html: lines(p("{{organisation}} announced <strong>{{event}}</strong>: {{startsAt}}."), button("eventUrl", "See the event")),
    },
  ],
  "crew-shift-schedule": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's shift schedule wording.",
      subject: "Your shifts for {{event}}",
      html: lines(
        h2("Your shifts"),
        p("{{greeting}}<br><br>Here are your volunteer shifts for <strong>{{event}}</strong>. Your crew ticket shows them too, and stays up to date if anything changes."),
        "{{shifts}}",
        button("ticketUrl", "Open my crew ticket"),
        small("{{ticketUrl}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The list and the link.",
      subject: "Shifts: {{event}}",
      html: lines(p("{{greeting}} your shifts for {{event}}:"), "{{shifts}}", button("ticketUrl", "My crew ticket")),
    },
  ],
  "crew-shift-change": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's shift change wording.",
      subject: "Shift changed: {{shiftTitle}} · {{event}}",
      html: lines(
        h2("Your shift has changed"),
        p("{{greeting}}<br><br>The organisers of <strong>{{event}}</strong> changed the {{changes}} of a shift you are on. This is the shift as it is now:"),
        "{{shift}}",
        button("ticketUrl", "Open my crew ticket"),
        small("{{ticketUrl}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The new details.",
      subject: "Shift update: {{shiftTitle}}",
      html: lines(p("{{greeting}} a shift you are on for {{event}} has changed:"), "{{shift}}", button("ticketUrl", "My crew ticket")),
    },
  ],
  // Sponsor portal (docs/SPONSOR_PORTAL.md). The built-in senders are in lib/email/sponsorPortal.ts.
  "sponsor-portal-invite": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the private portal link.",
      subject: "Your sponsor portal for {{event}}",
      html: lines(
        h2("Your sponsor portal"),
        p("{{greeting}}<br><br>The organisers of <strong>{{event}}</strong> invited you to the sponsor portal for <strong>{{sponsor}}</strong>. Use it to update your logo, description and website, and to send the items the organisers asked for."),
        p("Keep this link to yourself: anyone with it can make changes for {{sponsor}}. It works until {{portalClosesOn}}, and a new invitation replaces it."),
        button("portalUrl", "Open the sponsor portal"),
        small("{{portalUrl}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The link and a privacy reminder.",
      subject: "Sponsor portal: {{event}}",
      html: lines(
        p("{{greeting}} here is your private link to the sponsor portal for {{sponsor}} at {{event}}."),
        button("portalUrl", "Open the portal"),
        small("Please don't forward it: anyone with the link can make changes for {{sponsor}}."),
      ),
    },
  ],
  "sponsor-share-kit": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the images, post and tracked link.",
      subject: "Your share kit for {{event}}",
      html: lines(
        h2("Your share kit"),
        p("{{greeting}}<br><br>Thank you for supporting <strong>{{event}}</strong>. Here is a ready-made image and post for {{sponsor}} to share."),
        p("<strong>Suggested post</strong><br>{{postText}}"),
        button("squareImageUrl", "Download the square image"),
        p(`Other sizes: <a href="{{storyImageUrl}}" style="color: #18181B;">story</a> · <a href="{{landscapeImageUrl}}" style="color: #18181B;">landscape</a>`),
        small(`Share this link so the organisers can see the sign-ups you bring: <a href="{{kitLink}}" style="color: #18181B;">{{kitLink}}</a>`),
      ),
    },
  ],
  "sponsor-staff-pass": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's staff pass wording with details and the ticket.",
      subject: "Your staff pass for {{event}}",
      html: lines(
        h2("Your staff pass"),
        p(`{{greeting}}<br><br><strong>{{sponsor}}</strong> named you as their staff for <strong>{{event}}</strong>. This is your staff pass — show it at check-in.`),
        "{{eventDetails}}",
        `{{#if calendarUrl}}<div style="text-align: center; margin: 24px 0;">${solid("calendarUrl", "Add to Google Calendar")}</div>{{/if}}`,
        `<div style="text-align: center; margin: 32px 0 8px;">${solid("ticketUrl", "View Your Ticket &amp; QR Code")}</div>`,
        `<p style="font-size: 14px; text-align: center; color: #79747e; overflow-wrap: anywhere;">Or copy and paste this link:<br><a href="{{ticketUrl}}" style="color: #18181B;">{{ticketUrl}}</a></p>`,
        "{{walletButtons}}",
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The pass, nothing else.",
      subject: "Staff pass: {{event}}",
      html: lines(p("{{greeting}} {{sponsor}} named you as their staff for <strong>{{event}}</strong>."), button("ticketUrl", "Staff pass"), linkLine("ticketUrl"), "{{walletButtons}}"),
    },
  ],
  // Speaker portal (docs/SPEAKER_PORTAL.md). The built-in senders are in
  // lib/email/speakerPortal.ts; the ticket's in lib/email/index.ts.
  "speaker-portal-invite": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the private portal link.",
      subject: "Your speaker portal for {{event}}",
      html: lines(
        h2("Your speaker portal"),
        p("{{greeting}}<br><br>The organisers of <strong>{{event}}</strong> invited you to the speaker portal. Use it to update your profile, confirm your sessions, upload your slides and answer the organisers' questions."),
        p("Keep this link to yourself: anyone with it can change your speaker profile. It works until {{portalClosesOn}}, and a new invitation replaces it."),
        button("portalUrl", "Open the speaker portal"),
        small("{{portalUrl}}"),
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The link and a privacy reminder.",
      subject: "Speaker portal: {{event}}",
      html: lines(
        p("{{greeting}} here is your private link to the speaker portal for {{event}}."),
        button("portalUrl", "Open the portal"),
        small("Please don't forward it: anyone with the link can change your speaker profile."),
      ),
    },
  ],
  "speaker-share-kit": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's wording with the images, post and tracked link.",
      subject: "Your speaker share kit for {{event}}",
      html: lines(
        h2("Your share kit"),
        p("{{greeting}}<br><br>Thank you for speaking at <strong>{{event}}</strong>. Here is a ready-made image and post to tell people about your session."),
        p("<strong>Suggested post</strong><br>{{postText}}"),
        button("squareImageUrl", "Download the square image"),
        p(`Other sizes: <a href="{{storyImageUrl}}" style="color: #18181B;">story</a> · <a href="{{landscapeImageUrl}}" style="color: #18181B;">landscape</a>`),
        small(`Share this link so the organisers can see the sign-ups you bring: <a href="{{kitLink}}" style="color: #18181B;">{{kitLink}}</a>`),
      ),
    },
  ],
  "speaker-ticket": [
    {
      id: STANDARD_PRESET_ID,
      name: "Standard",
      description: "Yuyu's speaker ticket wording with details and the ticket.",
      subject: "Your speaker ticket for {{event}}",
      html: lines(
        h2("Your speaker ticket"),
        p(`{{greeting}}<br><br>Thank you for speaking at <strong>{{event}}</strong>. This is your speaker ticket — show it at check-in.`),
        "{{eventDetails}}",
        `{{#if calendarUrl}}<div style="text-align: center; margin: 24px 0;">${solid("calendarUrl", "Add to Google Calendar")}</div>{{/if}}`,
        `<div style="text-align: center; margin: 32px 0 8px;">${solid("ticketUrl", "View Your Ticket &amp; QR Code")}</div>`,
        `<p style="font-size: 14px; text-align: center; color: #79747e; overflow-wrap: anywhere;">Or copy and paste this link:<br><a href="{{ticketUrl}}" style="color: #18181B;">{{ticketUrl}}</a></p>`,
        "{{walletButtons}}",
      ),
    },
    {
      id: "short",
      name: "Short",
      description: "The ticket, nothing else.",
      subject: "Speaker ticket: {{event}}",
      html: lines(p("{{greeting}} here is your speaker ticket for <strong>{{event}}</strong>."), button("ticketUrl", "Speaker ticket"), linkLine("ticketUrl"), "{{walletButtons}}"),
    },
  ],
};

export function contentPresets(kind: EmailTemplateKindId): EmailTemplatePreset[] {
  return CONTENT_PRESETS[kind];
}

export function standardContentPreset(kind: EmailTemplateKindId): EmailTemplatePreset {
  return CONTENT_PRESETS[kind].find((preset) => preset.id === STANDARD_PRESET_ID)!;
}

export function standardLayoutPreset(): EmailTemplatePreset {
  return LAYOUT_PRESETS.find((preset) => preset.id === STANDARD_PRESET_ID)!;
}
