import type { LegalSection } from "@/components/legal/LegalPage";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";

/**
 * The privacy page (/privacy). The built-in wording below is what every
 * instance shows with nothing saved. A super-admin can add the operator's
 * name and a privacy contact email, and turn on a children's section
 * (Super admin -> Settings). Client-safe: no server dependencies, so the
 * settings form can import the limits and the default children's text.
 */

/** Shown as "Last updated" while nothing is saved. */
export const BASE_PRIVACY_UPDATED = "26 December 2026";

export const BASE_PRIVACY_NOTICE =
  "This policy describes how Yuyu handles personal information. Each operator must add its own name, contact details, hosting providers, retention periods and the laws that apply to it, and should have it reviewed by a lawyer. It is not legal advice.";

export const PRIVACY_OPERATOR_NAME_MAX = 120;
export const PRIVACY_CONTACT_EMAIL_MAX = 254;
export const PRIVACY_CHILDREN_TEXT_MAX = 6000;

export const BASE_PRIVACY_SECTIONS: readonly LegalSection[] = [
  {
    id: "who-is-responsible",
    title: "Who is responsible",
    body: [
      "Yuyu is open-source event software that anyone can run on their own server. In this policy, the “operator” is the organisation that runs this Yuyu instance, and “organisers” are the clubs, groups and teams that create events on it.",
      "The operator is responsible for accounts, security and the running of this instance. Each organiser is responsible for the information it asks for and uses to run its own events, such as its registration questions, guest lists and event emails. Depending on where you live, the law may call the operator and the organiser a “controller” or a “data fiduciary” for that information.",
      "The people who build the Yuyu software do not receive the information stored on this instance.",
    ],
  },
  {
    id: "information-we-collect",
    title: "Information we collect",
    body: [
      "Account details. If you create an account, we store your name, email address and whether it has been verified, your password as a one-way hash, an optional profile picture, and your multi-factor authentication settings. If you sign in with Google, we receive your name, email address, profile picture and Google account identifier. We do not keep Google access tokens for new sign-ins.",
      "Registrations. When you register for an event, with or without an account, we store your name, email address, registration status (such as confirmed, waitlisted, pending approval or rejected), your answers to the organiser’s questions, your ticket and when you checked in. If you choose to share your details with one of an event’s sponsors, we record which sponsor, whether you shared your name, your email address or both, when you agreed and which wording you saw. Organisers choose their own questions, which can include a phone number, dietary or accessibility needs, and similar details.",
      "Organisations and teams. We store who belongs to each organisation and their role, event co-organisers and their permissions, invitations including the invited email address, and who checked each guest in.",
      "Feedback and certificates. If you answer a feedback form, we store your answers. Organisers can make feedback anonymous. When a form also issues certificates, your answers are linked to your registration if you open the form from your personal link or while signed in; otherwise you give the email address you registered with, we email the certificate link to that address, and your answers are linked to your registration only if you open that link and confirm.",
      "Information about other people. Organisers can publish speaker profiles with a name, photo, headline, biography and links, and can add guests to a list by hand. They can add a speaker’s email address, which is never published, so the speaker can use a private speaker portal to update their profile, confirm their sessions, upload slides and answer the organiser’s questions (such as travel or dietary needs, seen only by the organisers); we record when each speaker was invited and last opened it, and a speaker who confirms a session can receive a ticket for the event. They can also add people at their sponsors, with a name and email address, so those people can use a private sponsor portal; we record when each was invited and last opened it. Through that portal, sponsors can name their staff, with a name and email address, so those people receive a ticket for the event. Organisers must have permission to share that information.",
      "Uploads. Event covers, logos, speaker photos and profile pictures are checked, resized and re-encoded, and hidden metadata such as camera details and location is removed before they are stored.",
      "Technical and security information. Your IP address is used briefly to limit repeated requests and prevent abuse. It is not stored in our database. We keep an activity log of important actions, such as sign-ins, role changes, exports and check-ins, recording who did what and when.",
    ],
  },
  {
    id: "how-we-use-it",
    title: "How we use it",
    body: [
      "We use this information to run the service: to create and secure your account, publish events, take registrations, manage capacity and waitlists, issue tickets, check guests in, send event emails, collect feedback, issue certificates, and investigate security or technical problems.",
      "We process it because it is needed to provide the service you asked for, because we and the organiser have a legitimate interest in running safe and well-organised events, because you gave your consent (for example, to an optional registration question, or to sharing your details with a sponsor), or because the law requires it.",
      "Yuyu does not sell personal information, does not show ads, does not take payments and does not build advertising profiles. Waitlists are handled automatically in the order people registered, but no decision with legal or similarly significant effects is made about you by automated means.",
    ],
  },
  {
    id: "who-can-see-it",
    title: "Who can see your information",
    body: [
      "Organisers. People with the right role in the organisation hosting an event can see its guest list, registration answers, check-in records and feedback, and can download them as spreadsheets. Organisers decide who on their team has that access. Any member of an organisation may see the first names of recent guests on its dashboard.",
      "Door volunteers. Volunteers using a PIN-locked door station can look up and check in guests for that one event. They cannot download the guest list.",
      "Sponsors. If an organiser turns this on for a sponsor, you can choose to share your name, your email address or both with that sponsor, by scanning the code at its stand or from your ticket page. Nothing is shared unless you confirm, and a sponsor never receives your ticket, its code or your registration answers. That sponsor can see and download what you chose while its sponsor portal works, and may contact you about its organisation or the event; it is responsible for how it uses your details, under its own privacy policy. You can withdraw from your ticket page at any time: the sponsor then stops seeing your details here, but a copy it already downloaded stays with it, so ask it directly to delete that copy.",
      "Connected tools. An organisation can connect its own tools through the Yuyu API. These can read event details and, if allowed, the display names, registration times and check-in times of confirmed guests. They never receive email addresses or registration answers.",
      "The operator. The operator’s administrators can see account and organisation details to support and protect the instance. Registration answers, passwords and tickets are not shown in these tools.",
      "The public. Public event pages show only what the organiser publishes, such as event details, speakers and, if the organiser chooses, the number of people registered. Guest names are not shown publicly, with one exception: when a hackathon organiser publishes the project gallery or results, a project entered by one person without a team is shown with that person's first name and the initial of their last name. Public organisation pages show a member count, not member names. Ticket, invitation and password-reset pages are not listed in search engines.",
    ],
  },
  {
    id: "service-providers",
    title: "Service providers and third parties",
    body: [
      "The operator uses providers to run this instance, such as a hosting provider, file storage, a database, a cache used for rate limiting, an email provider and backups. These providers handle information only to provide their service.",
      "Google. If you sign in with Google, Google shares your basic profile with us. Event pages with a venue show an embedded Google Map, and confirmation emails include an “Add to Google Calendar” link. When these load or are used, Google receives your IP address and the venue or event details under its own privacy policy. If an organisation offers wallet passes and you choose “Save to Google Wallet”, Google receives your name, the event details and your ticket’s QR code so it can keep the pass in your Google account. If this instance keeps passes up to date, later changes to the event or your ticket (a new time or place, a cancellation, a check-in) are sent to Google for that pass too.",
      "Apple Wallet. If you choose “Add to Apple Wallet”, the pass file is downloaded to your device and holds your name, the event details and your ticket’s QR code. Apple Wallet keeps it on your device and may sync it through your iCloud account under Apple’s privacy policy. If this instance keeps passes up to date, your device registers the pass with this instance, and Apple’s push service tells the device when the pass has changed; that notice carries no details, and the device then downloads the new pass from this instance.",
      "Gravatar. Your account page may show your Gravatar picture. To do this, your browser sends Gravatar a one-way hash of your email address.",
      "We may also share information where the law requires it, or to protect the safety and rights of people using the service.",
    ],
  },
  {
    id: "cookies-and-device-storage",
    title: "Cookies and storage on your device",
    body: [
      "We use only the cookies needed to run the service: a sign-in cookie, security cookies that protect forms, a short-lived cookie for administrator verification, and a cookie that keeps a door station unlocked for up to 24 hours. We also remember your light or dark theme and sidebar preference for up to a year.",
      "After you register, your browser remembers your ticket for that event so the page can show it again. Cancelling removes it. If an organiser downloads a guest list for offline check-in, it is kept on their device for up to 24 hours and then deleted.",
      "When you open an event page or an event group's registration page, your browser remembers for that tab only which site or link brought you there and which steps of the registration form have already been counted and which of its questions you last reached, so a registration you make in the same visit can be counted for it and no step is counted twice (see “Page visit counts”). It never holds your answers, and it is deleted when you close the tab.",
      "We do not use advertising or cross-site tracking cookies.",
    ],
  },
  {
    id: "page-visit-counts",
    title: "Page visit counts",
    body: [
      "Unless the operator turns it off, we count visits to public event pages and event group registration pages so organisers can see how many people looked at their event and which sites or links sent them. We keep only daily totals per event or event group: the number of views and visitors, how many were on a phone, the website that linked to the page (its name only, never the full address), the campaign labels in the link (utm_source, utm_medium and utm_campaign), and how many people registered during a visit.",
      "We also count how the registration form on an event page or an event group's registration page is used, as daily totals per event or event group: how many times it was opened, started, sent and completed, how many times it was sent by someone who had already registered, how many people left it without registering and, for them, the question they were on and the furthest question they reached, and which questions needed fixing before the form could be sent. We never record what you type or choose, and this is counted per browser tab without combining your IP address or browser details with anything. Do Not Track, Global Privacy Control and the rule for organisers below apply to it too.",
      "We do not use cookies for this and do not store your IP address, browser details or any identifier. To count each visitor once a day, we briefly combine your IP address and browser details with a random value that changes every day and is then deleted, so the result cannot be linked back to you or across days, events or event groups.",
      "If your browser sends Do Not Track or Global Privacy Control, your visit is not counted. Visits by organisers who can edit the event or manage the event group are not counted either.",
    ],
  },
  {
    id: "emails",
    title: "Emails we send",
    body: [
      "We send emails needed for the service: registration confirmations with your ticket and a calendar file, updates when your registration is approved, rejected or moved off the waitlist, event invitations, co-organiser invitations, sponsor and speaker portal links and share kits that an organiser sends to sponsor contacts and speakers, password resets and email verification.",
      "Organisers can also email the people registered for their events, for example reminders, schedule changes, a thank-you note or a link to slides. These emails are about events you registered for. To stop receiving them, cancel your registration or contact the organiser.",
    ],
  },
  {
    id: "sensitive-information",
    title: "Sensitive information",
    body: [
      "Some registration questions, such as dietary or accessibility needs, can reveal information about your health or beliefs. Answer only what you are comfortable sharing. Optional questions can be left blank.",
      "Organisers should ask only for what they need to run the event, explain why they are asking, and limit who on their team can see the answers.",
    ],
  },
  {
    id: "retention",
    title: "How long we keep it",
    body: [
      "Password-reset and email-verification links expire after one hour. Unused invitations to join an organisation expire after seven days. Requests to join a hackathon team have no expiry date; they are kept with the event's registrations until the team answers them or they are deleted. Copies of sent emails are deleted after 30 days by default, and those containing ticket or sign-in links are deleted as soon as they are sent.",
      "Accounts, registrations, feedback and activity logs are kept until they are deleted by you, the organiser or the operator, or until a retention period described below ends. If you cancel a registration before checking in, it is deleted. A choice to share your details with a sponsor is deleted when you withdraw it, and with your registration. If an organisation is deleted, its events, guest lists, feedback and uploaded images are deleted with it. When you replace or remove a picture, such as a profile photo, logo or speaker photo, the old file is deleted; uploaded files that nothing uses any more are deleted within about a day.",
      "An organisation may set a retention period: that long after each of its events ends, guests’ names, contact details and answers are anonymised or deleted, while counts and check-in totals are kept. The organisation’s owners are told 14 days before anything is removed. The operator may also limit how long any organisation keeps these details, and how long activity logs are kept.",
      "Backups may hold copies of deleted information for a limited time, as set by the operator. Ask the operator or organiser about their retention schedule.",
    ],
  },
  {
    id: "security",
    title: "Security",
    body: [
      "Yuyu keeps each organisation’s data separate, limits access by role, stores passwords as strong one-way hashes, supports authenticator-app multi-factor authentication, encrypts sensitive settings, keeps files in private storage, limits repeated requests and records important actions.",
      "Ticket, invitation and password-reset links work like keys. Do not share them. No system is perfectly secure. The operator is responsible for configuring its servers, backups and access securely, and for telling people about a data breach where the law requires it.",
    ],
  },
  {
    id: "your-rights-and-choices",
    title: "Your rights and choices",
    body: [
      "If you have an account, you can update your name and picture, change your password, turn on multi-factor authentication, sign out of all devices, leave an organisation, cancel a registration and download a copy of your account data from your account settings.",
      "Depending on where you live, you may also have the right to access, correct, delete or restrict the use of your information, to object to its use, to withdraw consent, to move it elsewhere, to nominate someone to act for you, and to complain to a data protection authority.",
      "To delete your account, or for anything about a specific event, contact the operator or the event’s organiser. They will respond as required by the laws that apply to them. We may need to confirm who you are first.",
    ],
  },
  {
    id: "children",
    title: "Children",
    body: "Yuyu is not designed for children. If you are below the age at which you can consent to the use of your personal information where you live, a parent or guardian should register for you. Organisers running events for children are responsible for obtaining any parental consent the law requires.",
  },
  {
    id: "international-transfers",
    title: "Where your information is stored",
    body: "Your information is stored where the operator hosts this instance and its providers. If that is outside your country, the operator is responsible for protecting the transfer as the law requires.",
  },
  {
    id: "changes-to-this-policy",
    title: "Changes to this policy",
    body: "We may update this policy when the service or the way it handles information changes. The date at the top of this page shows when it last changed. If a change is significant, the operator will tell users where the law requires it.",
  },
  {
    id: "contact",
    title: "Contact",
    body: "For questions or requests about your information, contact the operator of this instance. For anything about a particular event, contact the organiser shown on the event page.",
  },
];

/**
 * The default children's section, used when the operator turns the section
 * on without writing its own text. It describes what event groups collect
 * about minors (docs/EVENT_GROUPS.md). A person must review this wording
 * before an instance relies on it; it is not legal advice.
 */
export const DEFAULT_PRIVACY_CHILDREN_TEXT = [
  "Some events on this instance welcome children and young people. When an organiser collects details for minors in an event group, the person registering says whether each person is under the organiser’s age limit, which is 18 unless the organiser sets another. For each minor we store that they are under the limit, the name and phone number of a parent or guardian, and the answers to the organiser’s registration questions about them. For the booking we store when the contact confirmed that they are the parent or guardian, or have their permission, and which version of that wording they agreed to. The minor’s name, the events they registered for and their check-ins are stored as for every other guest.",
  "We use these details to register the minor, to reach a parent or guardian during the event, for example if a child is unwell or cannot find their group, and to show that a parent or guardian agreed. They are not used for marketing and are never shown publicly. The QR code on a pass does not contain them.",
  "The organisers who manage registrations for the event (the organisation’s owners and admins, and anyone they allow to manage that event’s registrations) can see these details for that event, in its guest list and exports. The operator’s administrators do not see guardian details or registration answers in their tools. If the contact was signed in when they registered, they can download the booking from their account.",
  "After an event group has ended, its organiser can delete the guardian details, minor flags, consent records and registration answers for the whole group in one step. Names, registrations, attendance numbers and check-in records are kept. Until then, these details are kept like other registration details, until the organiser or the operator deletes them or the organisation is deleted. Ask the organiser when they will delete them.",
  "A parent or guardian can ask the organiser, or the operator, to see, correct or delete a child’s details at any time. If you are under the age limit, ask a parent or guardian to register you. Organisers running events for children are responsible for obtaining any parental consent the law requires.",
].join("\n\n");

/** The saved `InstanceSetting` columns; null means no row has been saved. */
export type PrivacySettingsRow = {
  privacyOperatorName: string | null;
  privacyContactEmail: string | null;
  privacyChildrenEnabled: boolean;
  privacyChildrenText: string | null;
  privacyUpdatedAt: Date | null;
} | null;

export const PRIVACY_SETTINGS_SELECT = {
  privacyOperatorName: true,
  privacyContactEmail: true,
  privacyChildrenEnabled: true,
  privacyChildrenText: true,
  privacyUpdatedAt: true,
} as const;

/** What the privacy page renders. Plain data. */
export type PrivacyPolicy = { updated: string; notice: string; sections: LegalSection[] };

// Line breaks, tabs and other control characters never belong in a name or an address.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;
// In the children's text, line breaks separate paragraphs; other control characters are refused.
const TEXT_CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// A plain address: one @, no spaces or angle brackets, a dot in the domain.
const EMAIL_SHAPE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/** An operator name: plain text on one line. */
export function isPlainPrivacyName(value: string) {
  return !CONTROL_CHARACTERS.test(value);
}

/** The canonical contact address (trimmed, lower case), or null when it is not a plain address. */
export function parsePrivacyContactEmail(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed || trimmed.length > PRIVACY_CONTACT_EMAIL_MAX || CONTROL_CHARACTERS.test(trimmed) || !EMAIL_SHAPE.test(trimmed)) return null;
  return trimmed;
}

/** The children's text: plain text, paragraphs separated by blank lines. */
export function isPlainPrivacyText(value: string) {
  return !TEXT_CONTROL_CHARACTERS.test(value);
}

/** Paragraphs of a saved text: split on blank lines, single line breaks become spaces. */
export function privacyParagraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/g, " ").replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);
}

/** The values that actually change the page, with unsafe saved values dropped. */
function effectiveSettings(row: PrivacySettingsRow) {
  const savedName = row?.privacyOperatorName?.trim();
  const operatorName = savedName && isPlainPrivacyName(savedName) ? savedName.slice(0, PRIVACY_OPERATOR_NAME_MAX) : null;
  const contactEmail = parsePrivacyContactEmail(row?.privacyContactEmail);
  const savedText = row?.privacyChildrenText?.trim();
  const customText = savedText && isPlainPrivacyText(savedText) ? privacyParagraphs(savedText.slice(0, PRIVACY_CHILDREN_TEXT_MAX)) : [];
  const children = row?.privacyChildrenEnabled ? (customText.length > 0 ? customText : privacyParagraphs(DEFAULT_PRIVACY_CHILDREN_TEXT)) : null;
  return { operatorName, contactEmail, children };
}

/** The built-in policy's date; a saved change shows its own date only when later. */
export const BASE_PRIVACY_UPDATED_AT = Date.UTC(2026, 11, 26);

function paragraphsOf(section: LegalSection) {
  return Array.isArray(section.body) ? [...section.body] : [section.body];
}

/**
 * Saved settings -> the page. With nothing saved (or only blank values and
 * the children's section off) this is exactly the built-in policy. The
 * operator's name joins "Who is responsible", the name and address go into
 * "Contact", and an enabled children's section replaces "Children".
 */
export function resolvePrivacyPolicy(row: PrivacySettingsRow): PrivacyPolicy {
  const { operatorName, contactEmail, children } = effectiveSettings(row);
  if (!operatorName && !contactEmail && !children) {
    return { updated: BASE_PRIVACY_UPDATED, notice: BASE_PRIVACY_NOTICE, sections: BASE_PRIVACY_SECTIONS.map((section) => ({ ...section })) };
  }
  const sections = BASE_PRIVACY_SECTIONS.map((section): LegalSection => {
    if (section.id === "who-is-responsible" && operatorName) {
      const [first, ...rest] = paragraphsOf(section);
      return { ...section, body: [first!, `This instance is run by ${operatorName}.`, ...rest] };
    }
    if (section.id === "children" && children) return { ...section, body: children };
    if (section.id === "contact" && (operatorName || contactEmail)) {
      const who = operatorName ? `the operator of this instance, ${operatorName}` : "the operator of this instance";
      return {
        ...section,
        body: contactEmail
          ? `For questions or requests about your information, contact ${who}, at ${contactEmail}. For anything about a particular event, contact the organiser shown on the event page.`
          : `For questions or requests about your information, contact ${who}. For anything about a particular event, contact the organiser shown on the event page.`,
      };
    }
    return { ...section };
  });
  const savedAt = row?.privacyUpdatedAt?.getTime();
  const updated = savedAt && savedAt > BASE_PRIVACY_UPDATED_AT ? cachedDateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(savedAt) : BASE_PRIVACY_UPDATED;
  return { updated, notice: BASE_PRIVACY_NOTICE, sections };
}
