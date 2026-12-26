import { getEmailTransport } from "./transporter";
import { emailSenderName } from "./brand";
import { emailSafePersonName } from "./personName";
import { teamButton, teamEmailShell } from "./index";
import { greetingValues, organisationEmail } from "@/lib/emailTemplates/store";

/*
 * Speaker portal emails (docs/SPEAKER_PORTAL.md). Both are sent only when an
 * organiser presses a button: the portal link to one speaker, and a
 * speaker's share kit. Organisations can design them (catalogue kinds
 * `speaker-portal-invite` and `speaker-share-kit`); the built-in wording
 * below matches their Standard presets. The speaker ticket is an ordinary
 * `rsvp-confirmation` message worded for speakers (lib/email/index.ts).
 */

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

function headerText(value: string) {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 240);
}

function baseUrl(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

function greeting(name?: string) {
  const safe = emailSafePersonName(name);
  return safe ? { html: `Hello ${escapeHtml(safe)},`, text: `Hello ${safe},` } : { html: "Hello,", text: "Hello," };
}

export type SpeakerPortalInviteEmail = {
  to: string;
  recipientName?: string;
  eventTitle: string;
  /** Site-relative `/speaker/{token}`. A bearer capability: never log it. */
  portalPath: string;
  /** "12 June 2027". */
  portalClosesOn: string;
  messageId?: string;
  organisationId?: string | null;
};

/** The built-in invitation (the `speaker-portal-invite` Standard preset's wording). */
export function buildSpeakerPortalInviteEmail(params: SpeakerPortalInviteEmail) {
  const portalUrl = `${baseUrl()}${params.portalPath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Your speaker portal for ${headerText(params.eventTitle)}`;
  const intro = (event: string) => `The organisers of ${event} invited you to the speaker portal. Use it to update your profile, confirm your sessions, upload your slides and answer the organisers' questions.`;
  const keep = `Keep this link to yourself: anyone with it can change your speaker profile. It works until ${params.portalClosesOn}, and a new invitation replaces it.`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your speaker portal</h2>
          <p>${salutation.html}<br><br>${intro(`<strong>${escapeHtml(params.eventTitle)}</strong>`)}</p>
          <p>${escapeHtml(keep)}</p>
          ${teamButton(portalUrl, "Open the speaker portal")}`);
  const text = `${subject}\n\n${salutation.text}\n\n${intro(`"${params.eventTitle}"`)}\n\n${keep}\n\n${portalUrl}\n\nBest regards,\n${emailSenderName()}`;
  return { subject, html, text, portalUrl };
}

export async function sendSpeakerPortalInviteEmail(params: SpeakerPortalInviteEmail): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const builtIn = buildSpeakerPortalInviteEmail(params);
  const designed = await organisationEmail(params.organisationId, "speaker-portal-invite", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    portalUrl: builtIn.portalUrl,
    portalClosesOn: params.portalClosesOn,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] speaker portal invitation queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject: builtIn.subject, text: builtIn.text, html: builtIn.html }) });
}

export type SpeakerShareKitEmail = {
  to: string;
  recipientName?: string;
  eventTitle: string;
  /** Absolute tracked event page link. */
  kitLink: string;
  postText: string;
  /** Absolute image download links. */
  images: { square: string; story: string; landscape: string };
  messageId?: string;
  organisationId?: string | null;
};

/** The built-in share kit email (the `speaker-share-kit` Standard preset's wording). Public links only. */
export function buildSpeakerShareKitEmail(params: SpeakerShareKitEmail) {
  const salutation = greeting(params.recipientName);
  const subject = `Your speaker share kit for ${headerText(params.eventTitle)}`;
  const link = (url: string, label: string) => `<a href="${escapeHtml(url)}" style="color:#18181B;">${escapeHtml(label)}</a>`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your share kit</h2>
          <p>${salutation.html}<br><br>Thank you for speaking at <strong>${escapeHtml(params.eventTitle)}</strong>. Here is a ready-made image and post to tell people about your session.</p>
          <p><strong>Suggested post</strong><br>${escapeHtml(params.postText)}</p>
          ${teamButton(params.images.square, "Download the square image")}
          <p>Other sizes: ${link(params.images.story, "story")} · ${link(params.images.landscape, "landscape")}</p>
          <p style="font-size:13px; color:#666; overflow-wrap:anywhere;">Share this link so the organisers can see the sign-ups you bring: ${link(params.kitLink, params.kitLink)}</p>`);
  const text = `${subject}\n\n${salutation.text}\n\nThank you for speaking at "${params.eventTitle}". Here is a ready-made image and post to tell people about your session.\n\nSuggested post:\n${params.postText}\n\nSquare image: ${params.images.square}\nStory image: ${params.images.story}\nLandscape image: ${params.images.landscape}\n\nShare this link so the organisers can see the sign-ups you bring:\n${params.kitLink}\n\nBest regards,\n${emailSenderName()}`;
  return { subject, html, text };
}

export async function sendSpeakerShareKitEmail(params: SpeakerShareKitEmail): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const designed = await organisationEmail(params.organisationId, "speaker-share-kit", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    kitLink: params.kitLink,
    postText: params.postText,
    squareImageUrl: params.images.square,
    storyImageUrl: params.images.story,
    landscapeImageUrl: params.images.landscape,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] speaker share kit queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? buildSpeakerShareKitEmail(params)) });
}
