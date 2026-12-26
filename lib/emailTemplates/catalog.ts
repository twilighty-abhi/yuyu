import { childTicketsBlock, crewShiftsBlock, eventDetailsBlock, passesBlock, walletButtonsBlock } from "./blocks";
import { DEFAULT_TEMPLATE_ACCENT, type TemplateValue, type TemplateValueType } from "./engine";

/*
 * Every email an organisation can design (docs/EMAIL_TEMPLATES.md), the
 * values each one offers, and realistic samples for the editor preview.
 * Pure and client-safe. Account emails (password reset, verification,
 * two-step notices) and co-organiser invitations belong to the instance,
 * not an organisation, and are deliberately not listed.
 */

export const EMAIL_LAYOUT_KIND = "layout";

export const EMAIL_TEMPLATE_KIND_IDS = [
  "registration-confirmed",
  "registration-waitlisted",
  "registration-pending",
  "registration-declined",
  "crew-ticket",
  "registration-sign-in",
  "event-invite",
  "attendance-check",
  "team-created",
  "team-member-added",
  "group-booking",
  "submission-received",
  "submission-link",
  "results-published",
  "feedback-certificate",
  "proposal-received",
  "proposal-accepted",
  "proposal-waitlisted",
  "proposal-rejected",
  "follower-confirm",
  "follower-new-event",
  "sponsor-portal-invite",
  "sponsor-share-kit",
  "sponsor-staff-pass",
  "speaker-portal-invite",
  "speaker-share-kit",
  "speaker-ticket",
  "crew-shift-schedule",
  "crew-shift-change",
] as const;

export type EmailTemplateKindId = (typeof EMAIL_TEMPLATE_KIND_IDS)[number];
/** A content kind or the shared layout. */
export type EmailTemplateId = EmailTemplateKindId | typeof EMAIL_LAYOUT_KIND;

export const EMAIL_TEMPLATE_IDS = [EMAIL_LAYOUT_KIND, ...EMAIL_TEMPLATE_KIND_IDS] as const;

export function isEmailTemplateKind(value: unknown): value is EmailTemplateKindId {
  return typeof value === "string" && (EMAIL_TEMPLATE_KIND_IDS as readonly string[]).includes(value);
}

export function isEmailTemplateId(value: unknown): value is EmailTemplateId {
  return value === EMAIL_LAYOUT_KIND || isEmailTemplateKind(value);
}

export type TemplateVariableDef = {
  name: string;
  label: string;
  description: string;
  type: TemplateValueType;
  sample: TemplateValue;
};

export type EmailTemplateGroup = "Registration" | "Invitations and attendance" | "Teams" | "Event groups" | "Hackathons and certificates" | "Sponsors" | "Speakers" | "Crew" | "Call for speakers" | "Followers";

export const EMAIL_TEMPLATE_GROUPS: readonly EmailTemplateGroup[] = ["Registration", "Invitations and attendance", "Teams", "Event groups", "Hackathons and certificates", "Sponsors", "Speakers", "Crew", "Call for speakers", "Followers"];

export type EmailTemplateKindDef = {
  id: EmailTemplateKindId;
  label: string;
  group: EmailTemplateGroup;
  /** When it is sent and to whom. */
  description: string;
  /** Kind-specific values; the common ones are added by `variablesFor`. */
  variables: TemplateVariableDef[];
  /** Values the email cannot work without (the link it exists to deliver). */
  required: string[];
  /** The subject Yuyu uses, written in the template language. */
  defaultSubject: string;
  /**
   * Recipients can unsubscribe from this email (docs/EMAIL_PREFERENCES.md):
   * it offers `{{unsubscribeUrl}}`, and the sender adds Yuyu's own
   * unsubscribe line when the design leaves it out.
   */
  optOut?: true;
};

export type EmailLayoutDef = {
  id: typeof EMAIL_LAYOUT_KIND;
  label: string;
  description: string;
  variables: TemplateVariableDef[];
  required: string[];
};

const SAMPLE_BASE = "https://events.example.org";
const SAMPLE_EVENT = "Community Tech Meetup";

/** Values every content template can use. */
export const COMMON_VARIABLES: TemplateVariableDef[] = [
  { name: "greeting", label: "Greeting", description: "“Hello Priya,” or “Hello,” when no usable name was given", type: "text", sample: "Hello Priya," },
  { name: "name", label: "Recipient name", description: "The recipient's name; empty when none was given (use it inside {{#if name}})", type: "text", sample: "Priya" },
  { name: "organisation", label: "Organisation", description: "Your organisation's name", type: "text", sample: "Riverside Makers" },
  { name: "organisationUrl", label: "Organisation page link", description: "Your organisation's public page", type: "url", sample: `${SAMPLE_BASE}/riverside-makers` },
  { name: "platformName", label: "Platform name", description: "The name of this Yuyu site", type: "text", sample: "Yuyu Events" },
  { name: "accentColor", label: "Brand colour", description: "The brand colour chosen for your layout (for style attributes)", type: "color", sample: DEFAULT_TEMPLATE_ACCENT },
  { name: "accentTextColor", label: "Text on brand colour", description: "Black or white, whichever reads better on the brand colour (for button text)", type: "color", sample: "#ffffff" },
];

/**
 * The recipient's email preferences page (docs/EMAIL_PREFERENCES.md), for
 * emails people can unsubscribe from. Private: it changes that person's
 * preferences, so it may only be a whole link or visible text.
 */
export const UNSUBSCRIBE_URL_VARIABLE: TemplateVariableDef = {
  name: "unsubscribeUrl",
  label: "Unsubscribe link",
  description: "Where the recipient stops these emails or changes their email preferences. Private. Empty for emails people can't unsubscribe from (tickets, account emails); if you leave it out, Yuyu adds its own unsubscribe line",
  type: "secretUrl",
  sample: `${SAMPLE_BASE}/email/preferences/sample-unsubscribe-link`,
};

const event: TemplateVariableDef = { name: "event", label: "Event title", description: "The event's title", type: "text", sample: SAMPLE_EVENT };
const teamName: TemplateVariableDef = { name: "teamName", label: "Team name", description: "The team the registration belongs to; empty for individual registrations", type: "text", sample: "Night Owls" };
const ticketUrl: TemplateVariableDef = { name: "ticketUrl", label: "Ticket link", description: "The recipient's private ticket and QR code. Only for a link (href) or shown as text", type: "secretUrl", sample: `${SAMPLE_BASE}/ticket/sample-ticket` };
const eventUrl: TemplateVariableDef = { name: "eventUrl", label: "Event page link", description: "The public event page", type: "url", sample: `${SAMPLE_BASE}/riverside-makers/community-tech-meetup` };
const startsAt: TemplateVariableDef = { name: "startsAt", label: "Starts", description: "Start date and time in the event's time zone", type: "text", sample: "Sat, Mar 14, 2026, 10:00 AM GMT" };
const endsAt: TemplateVariableDef = { name: "endsAt", label: "Ends", description: "End date and time in the event's time zone", type: "text", sample: "Sat, Mar 14, 2026, 4:00 PM GMT" };
const location: TemplateVariableDef = { name: "location", label: "Location", description: "The venue, or “Online”; empty when not set", type: "text", sample: "Riverside Library, Hall B" };
const calendarUrl: TemplateVariableDef = { name: "calendarUrl", label: "Add to Google Calendar link", description: "Adds the event to Google Calendar (an .ics invite is attached as well)", type: "url", sample: "https://calendar.google.com/calendar/render?action=TEMPLATE&text=Community+Tech+Meetup" };
const eventDetails: TemplateVariableDef = { name: "eventDetails", label: "Event details box", description: "A ready-made box with start, end and location", type: "html", sample: eventDetailsBlock({ startsAt: "Sat, Mar 14, 2026, 10:00 AM GMT", endsAt: "Sat, Mar 14, 2026, 4:00 PM GMT", location: "Riverside Library, Hall B" }) };
const childTickets: TemplateVariableDef = {
  name: "childTickets",
  label: "Children's tickets",
  description: "A box listing each child registered in the same form with their own ticket link; empty when there are none",
  type: "html",
  sample: childTicketsBlock([
    { name: "Asha", status: "Confirmed", url: `${SAMPLE_BASE}/ticket/sample-child-1` },
    { name: "Ravi", status: "Confirmed", url: `${SAMPLE_BASE}/ticket/sample-child-2` },
  ]),
};
const walletButtons: TemplateVariableDef = {
  name: "walletButtons",
  label: "Wallet buttons",
  description: "Add to Apple Wallet and Save to Google Wallet buttons for the ticket; empty when this site hasn't set up wallet passes",
  type: "html",
  sample: walletButtonsBlock({ appleUrl: `${SAMPLE_BASE}/api/ticket/sample-ticket/wallet/apple`, googleUrl: `${SAMPLE_BASE}/api/ticket/sample-ticket/wallet/google` }),
};
const sponsor: TemplateVariableDef = { name: "sponsor", label: "Sponsor name", description: "The sponsor's name as the event page shows it", type: "text", sample: "Acme Robotics" };
const shiftList: TemplateVariableDef = {
  name: "shifts",
  label: "Shift list",
  description: "A box listing each of the recipient's shifts with its time, role and place",
  type: "html",
  sample: crewShiftsBlock([
    { title: "Registration desk", when: "Sat, Mar 14 · 9:00 AM – 1:00 PM GMT", role: "Welcome team", place: "Main entrance" },
    { title: "Stage crew", when: "Sat, Mar 14 · 2:00 PM – 5:00 PM GMT", role: "Stage", place: "Hall B" },
  ]),
};
const childrenNotAdded: TemplateVariableDef = {
  name: "childrenNotAdded",
  label: "Children not added note",
  description: "Explains why children in a repeated request were not added; usually empty",
  type: "text",
  sample: "",
};

export const EMAIL_LAYOUT: EmailLayoutDef = {
  id: EMAIL_LAYOUT_KIND,
  label: "Layout",
  description: "The frame around every email: header, colours and footer. Each email's content is placed where {{content}} appears.",
  required: ["content"],
  variables: [
    { name: "content", label: "Email content", description: "Where each email's content goes (required)", type: "html", sample: "" },
    { name: "subject", label: "Subject", description: "The email's subject line", type: "text", sample: `RSVP Confirmed: ${SAMPLE_EVENT}` },
    { name: "organisation", label: "Organisation", description: "Your organisation's name", type: "text", sample: "Riverside Makers" },
    { name: "organisationUrl", label: "Organisation page link", description: "Your organisation's public page", type: "url", sample: `${SAMPLE_BASE}/riverside-makers` },
    { name: "organisationLogoUrl", label: "Organisation logo", description: "Your organisation's logo image; empty when none is uploaded (use {{#if organisationLogoUrl}})", type: "imageUrl", sample: "" },
    { name: "accentColor", label: "Brand colour", description: "The brand colour chosen below (for style attributes)", type: "color", sample: DEFAULT_TEMPLATE_ACCENT },
    { name: "accentTextColor", label: "Text on brand colour", description: "Black or white, whichever reads better on the brand colour", type: "color", sample: "#ffffff" },
    { name: "platformName", label: "Platform name", description: "The name of this Yuyu site", type: "text", sample: "Yuyu Events" },
    { name: "platformHeader", label: "Platform header", description: "This site's logo header, exactly as Yuyu's own emails show it", type: "html", sample: "" },
    { name: "platformFooter", label: "Platform footer", description: "This site's standard footer lines", type: "html", sample: "This email was sent by Yuyu Events.<br>Yuyu is free software under the GNU AGPL v3.0 only." },
    UNSUBSCRIBE_URL_VARIABLE,
  ],
};

export const EMAIL_TEMPLATE_KINDS: readonly EmailTemplateKindDef[] = [
  {
    id: "registration-confirmed",
    label: "Registration confirmed",
    group: "Registration",
    description: "Sent to an attendee whose place is confirmed: on registering, on approval, and when promoted from the waitlist. Carries the ticket.",
    required: ["ticketUrl"],
    defaultSubject: "RSVP Confirmed: {{event}}",
    variables: [event, teamName, startsAt, endsAt, location, eventDetails, calendarUrl, ticketUrl, walletButtons, childTickets, childrenNotAdded],
  },
  {
    id: "registration-waitlisted",
    label: "Added to the waitlist",
    group: "Registration",
    description: "Sent when someone registers after the event is full and joins the waitlist.",
    required: [],
    defaultSubject: "RSVP Waitlisted: {{event}}",
    variables: [event, teamName, { ...ticketUrl, description: "The recipient's private registration page (shows their waitlist place and lets them cancel)" }, childTickets, childrenNotAdded],
  },
  {
    id: "registration-pending",
    label: "Waiting for approval",
    group: "Registration",
    description: "Sent when a registration needs an organiser's approval before it is confirmed.",
    required: [],
    defaultSubject: "RSVP Pending Approval: {{event}}",
    variables: [event, teamName, { ...ticketUrl, description: "The recipient's private registration page" }, childTickets, childrenNotAdded],
  },
  {
    id: "registration-declined",
    label: "Registration declined",
    group: "Registration",
    description: "Sent when an organiser declines a registration that was waiting for approval.",
    required: [],
    defaultSubject: "RSVP Update: Declined - {{event}}",
    variables: [event, teamName, { name: "alsoFor", label: "Also applies to", description: "Other family members the decision applies to, e.g. “Asha and Ravi”; usually empty", type: "text", sample: "" }],
  },
  {
    id: "crew-ticket",
    label: "Crew ticket",
    group: "Registration",
    description: "Sent to a crew member added to the event's organising crew. Carries their crew ticket.",
    required: ["ticketUrl"],
    defaultSubject: "You're on the crew for {{event}}",
    variables: [event, startsAt, endsAt, location, eventDetails, calendarUrl, ticketUrl, walletButtons],
  },
  {
    id: "registration-sign-in",
    label: "Sign in to register",
    group: "Registration",
    description: "Sent when someone registers without signing in using an address that already has an account. No registration is made.",
    required: ["eventUrl"],
    defaultSubject: "Sign in to register · {{event}}",
    variables: [event, eventUrl],
  },
  {
    id: "event-invite",
    label: "Event invitation",
    group: "Invitations and attendance",
    description: "Sent when an organiser invites an email address to a private event.",
    required: ["eventUrl"],
    defaultSubject: "You’re invited: {{event}}",
    optOut: true,
    variables: [event, eventUrl, UNSUBSCRIBE_URL_VARIABLE],
  },
  {
    id: "attendance-check",
    label: "Are you still coming?",
    group: "Invitations and attendance",
    description: "Sent to confirmed attendees when an organiser asks them to confirm they are still coming, and as a reminder to those who have not answered.",
    required: ["yesUrl", "noUrl"],
    defaultSubject: "{{#if isReminder}}Reminder: are{{else}}Are{{/if}} you still coming to {{event}}?",
    variables: [
      event,
      { name: "eventDate", label: "Date and time", description: "Start date and time in the event's time zone", type: "text", sample: "Sat, Mar 14, 2026, 10:00 AM GMT" },
      location,
      { name: "yesUrl", label: "“Yes” link", description: "Answers Yes (opens a short confirmation page). Private", type: "secretUrl", sample: `${SAMPLE_BASE}/attend/sample?answer=yes` },
      { name: "noUrl", label: "“No” link", description: "Answers No (opens a short confirmation page). Private", type: "secretUrl", sample: `${SAMPLE_BASE}/attend/sample?answer=no` },
      { name: "attendUrl", label: "Answer page link", description: "The page where the recipient answers or changes their answer. Private", type: "secretUrl", sample: `${SAMPLE_BASE}/attend/sample` },
      { name: "isReminder", label: "Is a reminder", description: "On when this is a reminder to someone who has not answered", type: "flag", sample: false },
      { name: "releaseOnDecline", label: "No frees the place", description: "On when answering No gives the place to someone else", type: "flag", sample: true },
      UNSUBSCRIBE_URL_VARIABLE,
    ],
    optOut: true,
  },
  {
    id: "team-created",
    label: "Team page link",
    group: "Teams",
    description: "Sent to a team leader when the team is registered, when they become leader, and when the team page link is reset.",
    required: ["manageUrl"],
    defaultSubject: "{{#if isNewLeader}}You now lead {{teamName}} · {{event}}{{/if}}{{#if isLinkReset}}New team page link for {{teamName}} · {{event}}{{/if}}{{#if isNewTeam}}Your team {{teamName}} · {{event}}{{/if}}",
    variables: [
      event,
      { ...teamName, description: "The team's name" },
      { name: "manageUrl", label: "Team page link", description: "The leader's private team page. Anyone with it can manage the team", type: "secretUrl", sample: `${SAMPLE_BASE}/team/manage/sample` },
      { name: "joinUrl", label: "Join link", description: "The link teammates use to register into the team", type: "secretUrl", sample: `${SAMPLE_BASE}/riverside-makers/community-tech-meetup/join/sample` },
      { name: "isNewTeam", label: "New team", description: "On when the team was just registered", type: "flag", sample: true },
      { name: "isNewLeader", label: "New leader", description: "On when the recipient just became the team's leader", type: "flag", sample: false },
      { name: "isLinkReset", label: "Link reset", description: "On when the team page link was reset", type: "flag", sample: false },
    ],
  },
  {
    id: "team-member-added",
    label: "Added to a team",
    group: "Teams",
    description: "Sent to a person a team leader adds to their team, with their own registration link.",
    required: ["ticketUrl"],
    defaultSubject: "You're on team {{teamName}} · {{event}}",
    variables: [
      event,
      { ...teamName, description: "The team's name" },
      { name: "addedBy", label: "Added by", description: "The team leader's name; empty when it does not read like a name", type: "text", sample: "Sam" },
      { name: "statusLine", label: "Status sentence", description: "One sentence about the team's place (confirmed, waitlisted or waiting for approval)", type: "text", sample: "Your place is confirmed." },
      { ...ticketUrl, label: "Registration link", description: "The recipient's private registration page with their ticket" },
    ],
  },
  {
    id: "group-booking",
    label: "Event group passes",
    group: "Event groups",
    description: "Sent to the person who booked passes for an event group, when they book, book again with the same address, or ask for their passes again.",
    required: ["manageUrl"],
    defaultSubject: "{{#if isNewBooking}}You're registered: {{group}}{{/if}}{{#if isRepeatBooking}}Your registration for {{group}}{{/if}}{{#if isLostPasses}}Your passes for {{group}}{{/if}}",
    variables: [
      { name: "group", label: "Event group title", description: "The event group's title", type: "text", sample: "Spring Science Weekend" },
      { name: "passes", label: "Passes", description: "Each person's pass with their events and own pass link", type: "html", sample: passesBlock([
        { name: "Priya", url: `${SAMPLE_BASE}/pass/sample-1`, events: [{ title: "Main entry", when: "Sat 14 Mar, 9:00 AM", status: "Confirmed" }, { title: "Robotics workshop", when: "Sat 14 Mar, 11:00 AM", status: "Confirmed" }] },
        { name: "Asha", url: `${SAMPLE_BASE}/pass/sample-2`, events: [{ title: "Main entry", when: "Sat 14 Mar, 9:00 AM", status: "Confirmed" }] },
      ]) },
      { name: "printUrl", label: "Print all passes link", description: "Prints every pass, one per page; empty for a single pass. Private", type: "secretUrl", sample: `${SAMPLE_BASE}/pass/print/sample` },
      { name: "manageUrl", label: "Manage booking link", description: "The private link to add or cancel events in the booking", type: "secretUrl", sample: `${SAMPLE_BASE}/pass/manage/sample` },
      { name: "isNewBooking", label: "New booking", description: "On when the passes were just booked", type: "flag", sample: true },
      { name: "isRepeatBooking", label: "Booked again", description: "On when someone tried to book again with an address that already has passes", type: "flag", sample: false },
      { name: "isLostPasses", label: "Passes requested again", description: "On when the booker asked for their passes again", type: "flag", sample: false },
    ],
  },
  {
    id: "submission-received",
    label: "Project submitted",
    group: "Hackathons and certificates",
    description: "Sent when a hackathon project is submitted, if the event sends submission receipts.",
    required: [],
    defaultSubject: "Submission received · {{event}}",
    variables: [event, { name: "projectTitle", label: "Project title", description: "The submitted project's title", type: "text", sample: "Bin Buddy" }, teamName, eventUrl],
  },
  {
    id: "proposal-received",
    label: "Proposal received",
    group: "Call for speakers",
    description: "Sent to the speaker when they send a proposal to the event's call for speakers.",
    required: ["manageUrl"],
    defaultSubject: "Proposal received · {{event}}",
    variables: [
      event,
      { name: "proposalTitle", label: "Proposal title", description: "The title of the proposal", type: "text", sample: "Repairing everyday electronics" },
      { name: "formatName", label: "Format", description: "The format the speaker chose (for example Talk); empty when the call has none", type: "text", sample: "Talk" },
      { name: "manageUrl", label: "Proposal link", description: "Where the speaker edits or withdraws the proposal while the call is open: their private link, or the call page when they sent it signed in", type: "secretUrl", sample: `${SAMPLE_BASE}/proposal/sample` },
      { name: "privateLink", label: "Private link", description: "On when the proposal link is private (the speaker sent it without signing in)", type: "flag", sample: true },
    ],
  },
  // Decisions (docs/SPEAKER_CALL.md): sent only when an organiser presses Send decisions.
  {
    id: "proposal-accepted",
    label: "Proposal accepted",
    group: "Call for speakers",
    description: "Sent to the speaker when an organiser sends the decisions and their proposal was accepted. The speaker confirms or declines from it.",
    required: ["respondUrl"],
    defaultSubject: "Your proposal was accepted · {{event}}",
    variables: [
      event,
      { name: "proposalTitle", label: "Proposal title", description: "The title of the proposal", type: "text", sample: "Repairing everyday electronics" },
      { name: "formatName", label: "Format", description: "The format the speaker chose (for example Talk); empty when the call has none", type: "text", sample: "Talk" },
      { name: "respondUrl", label: "Confirm link", description: "Where the speaker confirms or declines: their private link, or the call page when they sent the proposal signed in", type: "secretUrl", sample: `${SAMPLE_BASE}/proposal/sample` },
      { name: "privateLink", label: "Private link", description: "On when the confirm link is private (the speaker sent the proposal without signing in)", type: "flag", sample: true },
      eventUrl,
    ],
  },
  {
    id: "proposal-waitlisted",
    label: "Proposal waitlisted",
    group: "Call for speakers",
    description: "Sent to the speaker when an organiser sends the decisions and their proposal is on the waiting list.",
    required: [],
    defaultSubject: "Your proposal is on the waiting list · {{event}}",
    variables: [
      event,
      { name: "proposalTitle", label: "Proposal title", description: "The title of the proposal", type: "text", sample: "Repairing everyday electronics" },
      { name: "formatName", label: "Format", description: "The format the speaker chose (for example Talk); empty when the call has none", type: "text", sample: "Talk" },
      eventUrl,
    ],
  },
  {
    id: "proposal-rejected",
    label: "Proposal not selected",
    group: "Call for speakers",
    description: "Sent to the speaker when an organiser sends the decisions and their proposal was not selected.",
    required: [],
    defaultSubject: "About your proposal · {{event}}",
    variables: [
      event,
      { name: "proposalTitle", label: "Proposal title", description: "The title of the proposal", type: "text", sample: "Repairing everyday electronics" },
      { name: "formatName", label: "Format", description: "The format the speaker chose (for example Talk); empty when the call has none", type: "text", sample: "Talk" },
      eventUrl,
    ],
  },
  {
    id: "submission-link",
    label: "Submission link",
    group: "Hackathons and certificates",
    description: "Sent to a solo entrant who asks for their private link to submit a project.",
    required: ["submitUrl"],
    defaultSubject: "Your submission link · {{event}}",
    variables: [event, { name: "submitUrl", label: "Submission link", description: "The private link to draft, submit, edit or withdraw the project", type: "secretUrl", sample: `${SAMPLE_BASE}/submit/sample` }],
  },
  {
    id: "results-published",
    label: "Results published",
    group: "Hackathons and certificates",
    description: "Sent to entrants when hackathon results are published, if the event emails results.",
    required: ["resultsUrl"],
    defaultSubject: "Results are out · {{event}}",
    optOut: true,
    variables: [event, { name: "resultsUrl", label: "Results link", description: "The public results page", type: "url", sample: `${SAMPLE_BASE}/riverside-makers/community-tech-meetup/results` }, UNSUBSCRIBE_URL_VARIABLE],
  },
  {
    id: "feedback-certificate",
    label: "Certificate link",
    group: "Hackathons and certificates",
    description: "Sent after feedback given with only an email address, with the link to claim a certificate.",
    required: ["certificateUrl"],
    defaultSubject: "Your certificate · {{event}}",
    variables: [event, { name: "certificateUrl", label: "Certificate link", description: "The private link to get the certificate", type: "secretUrl", sample: `${SAMPLE_BASE}/certificates/claim/sample` }],
  },
  // Sponsor portal (docs/SPONSOR_PORTAL.md): both are sent only when an organiser presses a button.
  {
    id: "sponsor-portal-invite",
    label: "Sponsor portal link",
    group: "Sponsors",
    description: "Sent to a sponsor contact when an organiser invites them to the sponsor portal or sends them a new link.",
    required: ["portalUrl"],
    defaultSubject: "Your sponsor portal for {{event}}",
    variables: [
      event,
      sponsor,
      { name: "portalUrl", label: "Portal link", description: "The contact's private sponsor portal. Anyone with it can make changes for the sponsor", type: "secretUrl", sample: `${SAMPLE_BASE}/sponsor/sample` },
      { name: "portalClosesOn", label: "Link works until", description: "The last day the link works (some time after the event ends)", type: "text", sample: "12 June 2026" },
    ],
  },
  {
    id: "sponsor-share-kit",
    label: "Sponsor share kit",
    group: "Sponsors",
    description: "Sent to a sponsor's contacts when an organiser emails them the sponsor's share kit: images, a suggested post and a tracked link.",
    required: ["kitLink"],
    defaultSubject: "Your share kit for {{event}}",
    variables: [
      event,
      sponsor,
      { name: "kitLink", label: "Tracked event link", description: "The public event page with the sponsor's tracking values, so sign-ups they bring are counted", type: "url", sample: `${SAMPLE_BASE}/riverside-makers/community-tech-meetup?utm_source=sponsor&utm_medium=social&utm_campaign=sn-sample` },
      { name: "postText", label: "Suggested post", description: "Ready-to-copy post text with the tracked link", type: "text", sample: "We’re proud to partner with Community Tech Meetup on Saturday, 14 March 2026. Join us, it’s free to register: https://events.example.org/riverside-makers/community-tech-meetup" },
      { name: "squareImageUrl", label: "Square image link", description: "Downloads the 1080 × 1080 image", type: "url", sample: `${SAMPLE_BASE}/api/share-kit/sponsor/sample?format=square&download=1` },
      { name: "storyImageUrl", label: "Story image link", description: "Downloads the 1080 × 1920 image", type: "url", sample: `${SAMPLE_BASE}/api/share-kit/sponsor/sample?format=story&download=1` },
      { name: "landscapeImageUrl", label: "Landscape image link", description: "Downloads the 1200 × 627 image", type: "url", sample: `${SAMPLE_BASE}/api/share-kit/sponsor/sample?format=landscape&download=1` },
    ],
  },
  {
    id: "sponsor-staff-pass",
    label: "Sponsor staff pass",
    group: "Sponsors",
    description: "Sent to a person a sponsor named as their staff in the sponsor portal. Carries their staff pass, a ticket that does not take a guest place.",
    required: ["ticketUrl"],
    defaultSubject: "Your staff pass for {{event}}",
    variables: [event, sponsor, startsAt, endsAt, location, eventDetails, calendarUrl, ticketUrl, walletButtons],
  },
  // Speaker portal (docs/SPEAKER_PORTAL.md): the link and the share kit are
  // sent only when an organiser presses a button; the ticket answers the
  // speaker confirming a session (or an organiser sending it).
  {
    id: "speaker-portal-invite",
    label: "Speaker portal link",
    group: "Speakers",
    description: "Sent to a speaker when an organiser invites them to the speaker portal or sends them a new link.",
    required: ["portalUrl"],
    defaultSubject: "Your speaker portal for {{event}}",
    variables: [
      event,
      { name: "portalUrl", label: "Portal link", description: "The speaker's private portal. Anyone with it can change the speaker's profile", type: "secretUrl", sample: `${SAMPLE_BASE}/speaker/sample` },
      { name: "portalClosesOn", label: "Link works until", description: "The last day the link works (some time after the event ends)", type: "text", sample: "13 April 2026" },
    ],
  },
  {
    id: "speaker-share-kit",
    label: "Speaker share kit",
    group: "Speakers",
    description: "Sent to a speaker when an organiser emails them their share kit: images, a suggested post and a tracked link.",
    required: ["kitLink"],
    defaultSubject: "Your speaker share kit for {{event}}",
    variables: [
      event,
      { name: "kitLink", label: "Tracked event link", description: "The public event page with the speaker's tracking values, so sign-ups they bring are counted", type: "url", sample: `${SAMPLE_BASE}/riverside-makers/community-tech-meetup?utm_source=speaker&utm_medium=social&utm_campaign=sp-sample` },
      { name: "postText", label: "Suggested post", description: "Ready-to-copy post text with the tracked link", type: "text", sample: "I’m speaking at Community Tech Meetup about “Building with open data” on Saturday, 14 March 2026. Come along, it’s free to register: https://events.example.org/riverside-makers/community-tech-meetup" },
      { name: "squareImageUrl", label: "Square image link", description: "Downloads the 1080 × 1080 image", type: "url", sample: `${SAMPLE_BASE}/api/share-kit/speaker/sample?format=square&download=1` },
      { name: "storyImageUrl", label: "Story image link", description: "Downloads the 1080 × 1920 image", type: "url", sample: `${SAMPLE_BASE}/api/share-kit/speaker/sample?format=story&download=1` },
      { name: "landscapeImageUrl", label: "Landscape image link", description: "Downloads the 1200 × 627 image", type: "url", sample: `${SAMPLE_BASE}/api/share-kit/speaker/sample?format=landscape&download=1` },
    ],
  },
  {
    id: "speaker-ticket",
    label: "Speaker ticket",
    group: "Speakers",
    description: "Sent to a speaker when they confirm a session in the speaker portal, or when an organiser sends them a ticket. A ticket that does not take a guest place.",
    required: ["ticketUrl"],
    defaultSubject: "Your speaker ticket for {{event}}",
    variables: [event, startsAt, endsAt, location, eventDetails, calendarUrl, ticketUrl, walletButtons],
  },
  {
    id: "follower-confirm",
    label: "Confirm following",
    group: "Followers",
    description: "Sent when someone who isn't signed in (or hasn't verified their address) asks to follow your organisation, with the link that confirms it.",
    required: ["confirmUrl"],
    defaultSubject: "Confirm you want news from {{organisation}}",
    variables: [{ name: "confirmUrl", label: "Confirmation link", description: "The private link that confirms the follow; it works for 7 days", type: "secretUrl", sample: `${SAMPLE_BASE}/follow/confirm/sample` }],
  },
  {
    id: "follower-new-event",
    label: "New event for followers",
    group: "Followers",
    description: "Sent to your followers when you choose to tell them about a new live event that is listed publicly.",
    required: ["eventUrl"],
    defaultSubject: "New event from {{organisation}}: {{event}}",
    optOut: true,
    variables: [event, eventUrl, startsAt, endsAt, location, eventDetails, UNSUBSCRIBE_URL_VARIABLE],
  },
  {
    id: "crew-shift-schedule",
    label: "Shift schedule",
    group: "Crew",
    description: "Sent to each crew member with shifts when an organiser presses Send shift schedule (docs/VOLUNTEER_SHIFTS.md).",
    required: ["shifts"],
    defaultSubject: "Your shifts for {{event}}",
    optOut: true,
    variables: [
      event,
      shiftList,
      { name: "shiftCount", label: "Number of shifts", description: "How many shifts the recipient has, as a number", type: "text", sample: "2" },
      { ...ticketUrl, label: "Crew ticket link", description: "The recipient's private crew ticket, with My shifts. Only for a link (href) or shown as text" },
      UNSUBSCRIBE_URL_VARIABLE,
    ],
  },
  {
    id: "crew-shift-change",
    label: "Shift changed",
    group: "Crew",
    description: "Sent to the crew on a shift when an organiser changes it and ticks Email the crew on this shift.",
    required: ["shift"],
    defaultSubject: "Shift changed: {{shiftTitle}} · {{event}}",
    optOut: true,
    variables: [
      event,
      { name: "shiftTitle", label: "Shift title", description: "The shift's title as it is now", type: "text", sample: "Registration desk" },
      { name: "shift", label: "Shift details box", description: "A ready-made box with the shift's time, role and place as they are now", type: "html", sample: crewShiftsBlock([{ title: "Registration desk", when: "Sat, Mar 14 · 9:00 AM – 1:00 PM GMT", role: "Welcome team", place: "Main entrance" }], "Your shift now") },
      { name: "changes", label: "What changed", description: "The parts that changed, e.g. “time and place”", type: "text", sample: "time and place" },
      { ...ticketUrl, label: "Crew ticket link", description: "The recipient's private crew ticket, with My shifts. Only for a link (href) or shown as text" },
      UNSUBSCRIBE_URL_VARIABLE,
    ],
  },
];

const KIND_BY_ID = new Map(EMAIL_TEMPLATE_KINDS.map((kind) => [kind.id, kind]));

export function emailTemplateKind(id: EmailTemplateKindId): EmailTemplateKindDef {
  return KIND_BY_ID.get(id)!;
}

/** All values a template may use: the kind's own and the common ones (the layout has its own list). */
export function variablesFor(id: EmailTemplateId): TemplateVariableDef[] {
  if (id === EMAIL_LAYOUT_KIND) return EMAIL_LAYOUT.variables;
  const own = emailTemplateKind(id).variables;
  const names = new Set(own.map((variable) => variable.name));
  return [...own, ...COMMON_VARIABLES.filter((variable) => !names.has(variable.name))];
}

/** Whether recipients can unsubscribe from this email (the layout offers the link for those that can). */
export function offersUnsubscribe(id: EmailTemplateId): boolean {
  return id === EMAIL_LAYOUT_KIND || emailTemplateKind(id).optOut === true;
}

export function requiredFor(id: EmailTemplateId): string[] {
  return id === EMAIL_LAYOUT_KIND ? EMAIL_LAYOUT.required : emailTemplateKind(id).required;
}

export function variableTypes(id: EmailTemplateId): Record<string, TemplateValueType> {
  return Object.fromEntries(variablesFor(id).map((variable) => [variable.name, variable.type]));
}

export function sampleValues(id: EmailTemplateId): Record<string, TemplateValue> {
  return Object.fromEntries(variablesFor(id).map((variable) => [variable.name, variable.sample]));
}

export function emailTemplateLabel(id: EmailTemplateId): string {
  return id === EMAIL_LAYOUT_KIND ? EMAIL_LAYOUT.label : emailTemplateKind(id).label;
}

/** Limits for one template. Gmail clips messages over about 102 KB. */
export const EMAIL_TEMPLATE_HTML_MAX = 100_000;
export const EMAIL_TEMPLATE_SUBJECT_MAX = 300;
