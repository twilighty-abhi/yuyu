import { getEmailTransport } from "./transporter";
import { emailSenderName } from "./brand";
import { emailSafePersonName } from "./personName";
import { teamButton, teamEmailShell } from "./index";
import { greetingValues, organisationEmail } from "@/lib/emailTemplates/store";

/*
 * Sponsor portal emails (docs/SPONSOR_PORTAL.md). Both are sent only when an
 * organiser presses a button: the portal link to one contact, and a sponsor's
 * share kit to its contacts. Organisations can design them (catalogue kinds
 * `sponsor-portal-invite` and `sponsor-share-kit`); the built-in wording
 * below matches their Standard presets.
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

export type SponsorPortalInviteEmail = {
  to: string;
  recipientName?: string;
  eventTitle: string;
  sponsorName: string;
  /** Site-relative `/sponsor/{token}`. A bearer capability: never log it. */
  portalPath: string;
  /** "12 June 2027". */
  portalClosesOn: string;
  messageId?: string;
  organisationId?: string | null;
};

/** The built-in invitation (the `sponsor-portal-invite` Standard preset's wording). */
export function buildSponsorPortalInviteEmail(params: SponsorPortalInviteEmail) {
  const portalUrl = `${baseUrl()}${params.portalPath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Your sponsor portal for ${headerText(params.eventTitle)}`;
  const intro = (event: string, sponsor: string) => `The organisers of ${event} invited you to the sponsor portal for ${sponsor}. Use it to update your logo, description and website, and to send the items the organisers asked for.`;
  const keep = (sponsor: string) => `Keep this link to yourself: anyone with it can make changes for ${sponsor}. It works until ${params.portalClosesOn}, and a new invitation replaces it.`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your sponsor portal</h2>
          <p>${salutation.html}<br><br>${intro(`<strong>${escapeHtml(params.eventTitle)}</strong>`, `<strong>${escapeHtml(params.sponsorName)}</strong>`)}</p>
          <p>${escapeHtml(keep(params.sponsorName))}</p>
          ${teamButton(portalUrl, "Open the sponsor portal")}`);
  const text = `${subject}\n\n${salutation.text}\n\n${intro(`"${params.eventTitle}"`, params.sponsorName)}\n\n${keep(params.sponsorName)}\n\n${portalUrl}\n\nBest regards,\n${emailSenderName()}`;
  return { subject, html, text, portalUrl };
}

export async function sendSponsorPortalInviteEmail(params: SponsorPortalInviteEmail): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const builtIn = buildSponsorPortalInviteEmail(params);
  const designed = await organisationEmail(params.organisationId, "sponsor-portal-invite", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    sponsor: params.sponsorName,
    portalUrl: builtIn.portalUrl,
    portalClosesOn: params.portalClosesOn,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] sponsor portal invitation queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject: builtIn.subject, text: builtIn.text, html: builtIn.html }) });
}

export type SponsorShareKitEmail = {
  to: string;
  recipientName?: string;
  eventTitle: string;
  sponsorName: string;
  /** Absolute tracked event page link. */
  kitLink: string;
  postText: string;
  /** Absolute image download links. */
  images: { square: string; story: string; landscape: string };
  messageId?: string;
  organisationId?: string | null;
};

/** The built-in share kit email (the `sponsor-share-kit` Standard preset's wording). Public links only. */
export function buildSponsorShareKitEmail(params: SponsorShareKitEmail) {
  const salutation = greeting(params.recipientName);
  const subject = `Your share kit for ${headerText(params.eventTitle)}`;
  const link = (url: string, label: string) => `<a href="${escapeHtml(url)}" style="color:#18181B;">${escapeHtml(label)}</a>`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your share kit</h2>
          <p>${salutation.html}<br><br>Thank you for supporting <strong>${escapeHtml(params.eventTitle)}</strong>. Here is a ready-made image and post for ${escapeHtml(params.sponsorName)} to share.</p>
          <p><strong>Suggested post</strong><br>${escapeHtml(params.postText)}</p>
          ${teamButton(params.images.square, "Download the square image")}
          <p>Other sizes: ${link(params.images.story, "story")} · ${link(params.images.landscape, "landscape")}</p>
          <p style="font-size:13px; color:#666; overflow-wrap:anywhere;">Share this link so the organisers can see the sign-ups you bring: ${link(params.kitLink, params.kitLink)}</p>`);
  const text = `${subject}\n\n${salutation.text}\n\nThank you for supporting "${params.eventTitle}". Here is a ready-made image and post for ${params.sponsorName} to share.\n\nSuggested post:\n${params.postText}\n\nSquare image: ${params.images.square}\nStory image: ${params.images.story}\nLandscape image: ${params.images.landscape}\n\nShare this link so the organisers can see the sign-ups you bring:\n${params.kitLink}\n\nBest regards,\n${emailSenderName()}`;
  return { subject, html, text };
}

export async function sendSponsorShareKitEmail(params: SponsorShareKitEmail): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const designed = await organisationEmail(params.organisationId, "sponsor-share-kit", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    sponsor: params.sponsorName,
    kitLink: params.kitLink,
    postText: params.postText,
    squareImageUrl: params.images.square,
    storyImageUrl: params.images.story,
    landscapeImageUrl: params.images.landscape,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] sponsor share kit queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? buildSponsorShareKitEmail(params)) });
}
