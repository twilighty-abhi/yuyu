import { getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { withUnsubscribeFooter, type UnsubscribeLinks } from "./unsubscribeLinks";
import { greetingValues, organisationEmail } from "@/lib/emailTemplates/store";
import { eventDetailsBlock } from "@/lib/emailTemplates/blocks";
import { safeTimeZone } from "@/lib/timeZone";

/*
 * Emails for following an organisation (docs/FOLLOWERS.md). Both use the
 * organisation's own design when it has one (docs/EMAIL_TEMPLATES.md) and
 * these built-in versions otherwise. Paths are site-relative and made
 * absolute with NEXT_PUBLIC_BASE_URL.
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

/** The date format Yuyu's other event emails use. */
export function formatFollowerEventDate(value: Date, timezone: string) {
  return value.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: safeTimeZone(timezone),
    timeZoneName: "short",
  });
}

function shell(title: string, bodyHtml: string) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px;font-size:16px;line-height:1.5;color:#49454f">${bodyHtml}</div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
}

function button(url: string, label: string) {
  const safeUrl = escapeHtml(url);
  return `<p style="margin:28px 0"><a href="${safeUrl}" style="background:#18181B;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:600">${escapeHtml(label)}</a></p><p style="font-size:13px;color:#666;overflow-wrap:anywhere">${safeUrl}</p>`;
}

export type FollowerConfirmEmailParams = {
  organisationName: string;
  organisationPath: string;
  /** Site-relative `/follow/confirm/{token}`: a capability, only in this email. */
  confirmPath: string;
};

/** The built-in confirmation email; exported for the unit tests. */
export function buildFollowerConfirmEmail(params: FollowerConfirmEmailParams) {
  const confirmUrl = `${baseUrl()}${params.confirmPath}`;
  const subject = `Confirm you want news from ${headerText(params.organisationName)}`;
  const name = escapeHtml(params.organisationName);
  const html = shell(
    subject,
    `<h2 style="margin-top:0;color:#18181B;font-size:20px">Confirm you want to follow ${name}</h2><p>Hello,<br><br>Someone asked to hear about future events from <strong>${name}</strong> at this email address. Confirm it was you and we'll email you when they announce a new event.</p>${button(confirmUrl, "Yes, follow")}<p style="font-size:13px;color:#666">The link works for 7 days. If it wasn't you, ignore this email: nothing happens unless you confirm.</p>`,
  );
  const text = `${subject}\n\nHello,\n\nSomeone asked to hear about future events from "${params.organisationName}" at this email address. Confirm it was you and we'll email you when they announce a new event:\n${confirmUrl}\n\nThe link works for 7 days. If it wasn't you, ignore this email: nothing happens unless you confirm.\n\nBest regards,\n${emailSenderName()}`;
  return { subject, html, text, confirmUrl };
}

/** Double opt-in: the link that confirms a follow. Essential mail the person asked for. */
export async function sendFollowerConfirmEmail(params: FollowerConfirmEmailParams & { to: string; messageId?: string; organisationId?: string | null }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const built = buildFollowerConfirmEmail(params);
  const designed = await organisationEmail(params.organisationId, "follower-confirm", { greeting: "Hello,", name: "", confirmUrl: built.confirmUrl });
  if (!transporter) {
    console.log("[EMAIL MOCK] follow confirmation queued");
    return;
  }
  const { confirmUrl: _confirmUrl, ...email } = built;
  void _confirmUrl;
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? email) });
}

export type FollowerNewEventEmailParams = {
  organisationName: string;
  organisationPath: string;
  eventTitle: string;
  eventPath: string;
  startDateTime: Date;
  endDateTime: Date;
  timezone: string;
  /** "Online", the venue, or empty. */
  location: string;
};

/** The built-in announcement; exported for the unit tests and the dashboard. */
export function buildFollowerNewEventEmail(params: FollowerNewEventEmailParams) {
  const eventUrl = `${baseUrl()}${params.eventPath}`;
  const startsAt = formatFollowerEventDate(params.startDateTime, params.timezone);
  const endsAt = formatFollowerEventDate(params.endDateTime, params.timezone);
  const location = params.location.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 300);
  const subject = `New event from ${headerText(params.organisationName)}: ${headerText(params.eventTitle)}`;
  const organisation = escapeHtml(params.organisationName);
  const details = eventDetailsBlock({ startsAt, endsAt, location });
  const html = shell(
    subject,
    `<h2 style="margin-top:0;color:#18181B;font-size:20px">${escapeHtml(params.eventTitle)}</h2><p>Hello,<br><br><strong>${organisation}</strong> has announced a new event.</p>${details}${button(eventUrl, "See the event")}<p style="font-size:13px;color:#666">You're getting this because you follow ${organisation}.</p>`,
  );
  const text = `${subject}\n\nHello,\n\n${params.organisationName} has announced a new event: ${params.eventTitle}\n\nStarts: ${startsAt}\nEnds: ${endsAt}${location ? `\nLocation: ${location}` : ""}\n\n${eventUrl}\n\nYou're getting this because you follow ${params.organisationName}.\n\nBest regards,\n${emailSenderName()}`;
  return { subject, html, text, eventUrl, startsAt, endsAt, location, details };
}

/** An organiser's announcement of a new event to one follower. Non-essential: it carries unsubscribe links. */
export async function sendFollowerNewEventEmail(
  params: FollowerNewEventEmailParams & { to: string; messageId?: string; organisationId?: string | null; unsubscribe?: UnsubscribeLinks | null },
): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const built = buildFollowerNewEventEmail(params);
  const designed = await organisationEmail(params.organisationId, "follower-new-event", {
    ...greetingValues(null),
    event: params.eventTitle,
    eventUrl: built.eventUrl,
    startsAt: built.startsAt,
    endsAt: built.endsAt,
    location: built.location,
    eventDetails: built.details,
    unsubscribeUrl: params.unsubscribe?.preferencesUrl,
  });
  const email = withUnsubscribeFooter(designed ?? { subject: built.subject, html: built.html, text: built.text }, params.unsubscribe);
  if (!transporter) {
    console.log("[EMAIL MOCK] follower announcement queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...email, ...(params.unsubscribe ? { headers: params.unsubscribe.headers } : {}) });
}
