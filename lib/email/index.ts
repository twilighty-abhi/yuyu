import type { RsvpStatus } from "@prisma/client";
import { getEmailTransport } from "./transporter";
import { calendarInviteFilename, createCalendarInvite, googleCalendarEventUrl } from "@/lib/calendarInvite";
import { safeTimeZone } from "@/lib/timeZone";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { emailSafePersonName } from "./personName";
import { greetingValues, organisationEmail } from "@/lib/emailTemplates/store";
import { childTicketsBlock, eventDetailsBlock, joinNames, passesBlock, walletButtonsBlock, type WalletLinks } from "@/lib/emailTemplates/blocks";
import { getOrganisationWalletAvailability, type WalletAvailability } from "@/lib/wallet/settings";
import type { EmailTemplateKindId } from "@/lib/emailTemplates/catalog";
import { DEFAULT_BROADCAST_DESIGN, inlineBroadcastStyles, isBroadcastDesign, renderBroadcastDesign, type BroadcastBrand, type BroadcastDesignId } from "./broadcastDesigns";
import { unsubscribeFooterText, withUnsubscribeFooter, type UnsubscribeLinks } from "./unsubscribeLinks";

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

function headerText(value: string) {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 240);
}

/** Greets by name only when the stored name reads like one (lib/email/personName.ts). */
function greeting(name?: string) {
  const safeName = emailSafePersonName(name);
  return safeName ? { html: `Hello ${escapeHtml(safeName)},`, text: `Hello ${safeName},` } : { html: "Hello,", text: "Hello," };
}

function getBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

/**
 * Which wallet buttons a confirmation email carries (docs/WALLET_PASSES.md).
 * Read at send time, only for an organisation that turned wallet passes on;
 * a failure leaves the buttons out and never stops the email.
 */
async function walletAvailabilityForEmail(organisationId: string | null | undefined): Promise<WalletAvailability> {
  try {
    return await getOrganisationWalletAvailability(organisationId);
  } catch {
    return { apple: false, google: false };
  }
}

function walletLinksFor(baseUrl: string, checkInToken: string, availability: WalletAvailability): WalletLinks {
  const base = `${baseUrl}/api/ticket/${encodeURIComponent(checkInToken)}/wallet`;
  return { appleUrl: availability.apple ? `${base}/apple` : null, googleUrl: availability.google ? `${base}/google` : null };
}

function formatEventDateTime(value: Date, timezone: string) {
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

export async function sendRSVPConfirmation(params: {
  to: string;
  eventTitle: string;
  status: RsvpStatus;
  checkInToken?: string;
  calendarEvent?: {
    startDateTime: Date;
    endDateTime: Date;
    timezone: string;
    location?: string | null;
    /** The stable calendarUid of the event or series date; older callers fall back to the message ID. */
    uid?: string;
    sequence?: number;
  };
  messageId?: string;
  recipientName?: string;
  /** Names the team for a registration on a TEAM event. */
  teamName?: string;
  /** A confirmed crew ticket (docs/CREW.md) is worded for the organising team. */
  crew?: boolean;
  /** A confirmed sponsor staff pass (docs/SPONSOR_PORTAL.md): the sponsor's name, and the email is worded for booth staff. */
  staffPassSponsor?: string | null;
  /** A confirmed speaker ticket (docs/SPEAKER_PORTAL.md): the email is worded for a speaker. */
  speakerTicket?: boolean;
  /**
   * Children the parent registered in the same form (docs/FEATURES.md,
   * "Registering children"): each with their own ticket, listed in this one
   * email. Their status matches the parent's when registered.
   */
  children?: Array<{ name: string; status: RsvpStatus; checkInToken: string }>;
  /** The address was already registered, so this many children in the new request were not added. */
  childrenNotAdded?: number;
  /** The organisation the registration belongs to: its own email design is used when it has one (docs/EMAIL_TEMPLATES.md). */
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const baseUrl = getBaseUrl();
  const crew = params.crew === true && params.status === "CONFIRMED";
  const staffSponsor = !crew && params.status === "CONFIRMED" && params.staffPassSponsor?.trim() ? params.staffPassSponsor.trim() : null;
  const speaker = !crew && !staffSponsor && params.status === "CONFIRMED" && params.speakerTicket === true;

  const ticketUrl = params.checkInToken ? `${baseUrl}/ticket/${params.checkInToken}` : null;
  const safeTitle = escapeHtml(params.eventTitle);
  const subjectTitle = headerText(params.eventTitle);
  const safeTicketUrl = ticketUrl ? escapeHtml(ticketUrl) : null;
  const calendarUrl = params.status === "CONFIRMED" && params.calendarEvent
    ? googleCalendarEventUrl({ ...params.calendarEvent, title: params.eventTitle })
    : null;
  const safeCalendarUrl = calendarUrl ? escapeHtml(calendarUrl) : null;
  const salutation = greeting(params.recipientName);
  const eventDetails = params.status === "CONFIRMED" && params.calendarEvent
    ? {
      startsAt: formatEventDateTime(params.calendarEvent.startDateTime, params.calendarEvent.timezone),
      endsAt: formatEventDateTime(params.calendarEvent.endDateTime, params.calendarEvent.timezone),
      location: params.calendarEvent.location?.trim() || null,
    }
    : null;

  let statusText = "Confirmed";
  let statusMessage = "Your RSVP has been confirmed. We look forward to seeing you!";
  if (params.status === "WAITLISTED") {
    statusText = "Waitlisted";
    statusMessage = "The event is currently at capacity, so you've been placed on the waitlist. We will notify you if a spot opens up!";
  } else if (params.status === "PENDING_APPROVAL") {
    statusText = "Pending Approval";
    statusMessage = "Your RSVP is pending organizer approval. We will let you know once it's reviewed.";
  }
  const heading = crew ? "You're on the crew" : staffSponsor ? "Your staff pass" : speaker ? "Your speaker ticket" : `RSVP Status: ${statusText}`;
  const subject = crew ? `You're on the crew for ${subjectTitle}` : staffSponsor ? `Your staff pass for ${subjectTitle}` : speaker ? `Your speaker ticket for ${subjectTitle}` : `RSVP ${statusText}: ${subjectTitle}`;
  const introHtml = crew
    ? `You're on the crew for <strong>${safeTitle}</strong>. This is your crew ticket — show it at check-in.`
    : staffSponsor
      ? `<strong>${escapeHtml(staffSponsor)}</strong> named you as their staff for <strong>${safeTitle}</strong>. This is your staff pass — show it at check-in.`
      : speaker
        ? `Thank you for speaking at <strong>${safeTitle}</strong>. This is your speaker ticket — show it at check-in.`
        : `Thank you for registering for <strong>${safeTitle}</strong>${params.teamName ? ` with team <strong>${escapeHtml(params.teamName)}</strong>` : ""}. ${statusMessage}`;
  const introText = crew
    ? `You're on the crew for "${params.eventTitle}". This is your crew ticket — show it at check-in.`
    : staffSponsor
      ? `${staffSponsor} named you as their staff for "${params.eventTitle}". This is your staff pass — show it at check-in.`
      : speaker
        ? `Thank you for speaking at "${params.eventTitle}". This is your speaker ticket — show it at check-in.`
        : `Thank you for registering for "${params.eventTitle}"${params.teamName ? ` with team "${params.teamName}"` : ""}. ${statusMessage}`;

  // Wallet passes only for confirmed tickets; a crew ticket is one too.
  const walletAvailability = params.status === "CONFIRMED" ? await walletAvailabilityForEmail(params.organisationId) : { apple: false, google: false };
  const hasWallet = walletAvailability.apple || walletAvailability.google;
  const wallet = hasWallet && params.checkInToken ? walletLinksFor(baseUrl, params.checkInToken, walletAvailability) : null;
  const childTickets = (params.children ?? []).map((child) => ({
    name: emailSafePersonName(child.name) ?? "Your child",
    url: `${baseUrl}/ticket/${child.checkInToken}`,
    status: child.status === "CONFIRMED" ? "Confirmed" : child.status === "WAITLISTED" ? "Waitlisted" : child.status === "PENDING_APPROVAL" ? "Pending approval" : "Registered",
    ...(hasWallet && child.status === "CONFIRMED" ? { wallet: walletLinksFor(baseUrl, child.checkInToken, walletAvailability) } : {}),
  }));
  const walletHtml = wallet ? walletButtonsBlock(wallet) : "";
  const walletText = wallet
    ? `${wallet.appleUrl ? `\nAdd to Apple Wallet: ${wallet.appleUrl}` : ""}${wallet.googleUrl ? `\nSave to Google Wallet: ${wallet.googleUrl}` : ""}`
    : "";
  const childWalletText = (child: (typeof childTickets)[number]) =>
    "wallet" in child && child.wallet
      ? `${child.wallet.appleUrl ? `\n  Add to Apple Wallet: ${child.wallet.appleUrl}` : ""}${child.wallet.googleUrl ? `\n  Save to Google Wallet: ${child.wallet.googleUrl}` : ""}`
      : "";
  const childrenHtml = childTickets.length > 0
    ? `
              <div style="margin: 24px 0; padding: 20px; border: 1px solid #e0e0e0; border-radius: 12px;">
                <h3 style="margin: 0 0 8px; color: #18181B; font-size: 16px;">Your children's tickets</h3>
                <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.5; color: #49454f;">Each child has their own ticket and QR code. Show each one at check-in.</p>
                ${childTickets.map((child) => `<p style="margin: 8px 0; font-size: 14px; line-height: 1.5;"><strong>${escapeHtml(child.name)}</strong> (${child.status}): <a href="${escapeHtml(child.url)}" style="color: #18181B; text-decoration: underline;">View ticket</a>${"wallet" in child && child.wallet?.appleUrl ? ` · <a href="${escapeHtml(child.wallet.appleUrl)}" style="color: #18181B; text-decoration: underline;">Add to Apple Wallet</a>` : ""}${"wallet" in child && child.wallet?.googleUrl ? ` · <a href="${escapeHtml(child.wallet.googleUrl)}" style="color: #18181B; text-decoration: underline;">Save to Google Wallet</a>` : ""}</p>`).join("")}
              </div>
            `
    : "";
  const notAdded = params.childrenNotAdded
    ? `This email address was already registered for this event, so the ${params.childrenNotAdded === 1 ? "child" : `${params.childrenNotAdded} children`} in your new request ${params.childrenNotAdded === 1 ? "was" : "were"} not added. To register them, cancel this registration from your ticket and register again together, or ask the organisers.`
    : "";
  const notAddedHtml = notAdded ? `<p style="margin: 24px 0; padding: 16px; border-radius: 12px; background-color: #fff8e1; font-size: 14px; line-height: 1.5; color: #49454f;">${escapeHtml(notAdded)}</p>` : "";
  const childrenText = childTickets.length > 0
    ? `\n\nYour children's tickets (each child shows their own at check-in):\n${childTickets.map((child) => `${child.name} (${child.status}): ${child.url}${childWalletText(child)}`).join("\n")}`
    : "";

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <title>${crew ? `Crew ticket: ${safeTitle}` : staffSponsor ? `Staff pass: ${safeTitle}` : speaker ? `Speaker ticket: ${safeTitle}` : `RSVP ${statusText}: ${safeTitle}`}</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8f9fa; margin: 0; padding: 20px; color: #1c1b1f;">
        <div style="max-width: 600px; margin: 40px auto; background-color: #ffffff; border-radius: 16px; border: 1px solid #e0e0e0; box-shadow: 0 4px 12px rgba(0,0,0,0.05); overflow: hidden;">
          ${emailBrandHeader()}
          <div style="padding: 32px;">
            <h2 style="margin-top: 0; color: #18181B; font-size: 20px; font-weight: 600;">${heading}</h2>
            <p style="font-size: 16px; line-height: 1.5; color: #49454f; margin-bottom: 24px;">
              ${salutation.html}<br><br>
              ${introHtml}
            </p>
            ${eventDetails ? `
              <div style="margin: 24px 0; padding: 20px; border: 1px solid #e0e0e0; border-radius: 12px; background-color: #f8f9fa;">
                <h3 style="margin: 0 0 12px; color: #18181B; font-size: 16px;">Event details</h3>
                <p style="margin: 8px 0; font-size: 14px; line-height: 1.5;"><strong>Starts:</strong> ${escapeHtml(eventDetails.startsAt)}</p>
                <p style="margin: 8px 0; font-size: 14px; line-height: 1.5;"><strong>Ends:</strong> ${escapeHtml(eventDetails.endsAt)}</p>
                ${eventDetails.location ? `<p style="margin: 8px 0; font-size: 14px; line-height: 1.5;"><strong>Location:</strong> ${escapeHtml(eventDetails.location)}</p>` : ""}
              </div>
            ` : ""}
            ${safeCalendarUrl ? `
              <div style="text-align: center; margin: 24px 0;">
                <a href="${safeCalendarUrl}" style="background-color: #18181B; color: #ffffff; padding: 14px 28px; border-radius: 100px; text-decoration: none; font-weight: 600; font-size: 16px; display: inline-block; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                  Add to Google Calendar
                </a>
                <p style="font-size: 12px; color: #79747e; margin: 12px 0 0;">An .ics calendar invite is also attached for other calendar apps.</p>
              </div>
            ` : ""}
            ${
              ticketUrl && params.status === "CONFIRMED"
                ? `
              <div style="text-align: center; margin: 32px 0;">
                <a href="${safeTicketUrl}" style="background-color: #18181B; color: #ffffff; padding: 14px 28px; border-radius: 100px; text-decoration: none; font-weight: 600; font-size: 16px; display: inline-block; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                  View Your Ticket & QR Code
                </a>
              </div>
              <p style="font-size: 14px; text-align: center; color: #79747e; margin-bottom: 24px;">
                Or copy and paste this link: <br>
                <a href="${safeTicketUrl}" style="color: #18181B; text-decoration: underline;">${safeTicketUrl}</a>
              </p>
              ${walletHtml}
            `
                : ""
            }
            ${childrenHtml}
            ${notAddedHtml}
          </div>
          <div style="background-color: #f4f4f2; padding: 16px; text-align: center; font-size: 12px; color: #79747e; border-top: 1px solid #e0e0e0;">
            ${emailFooterHtml()}
          </div>
        </div>
      </body>
    </html>
  `;

  const text = `${crew ? `Crew ticket: ${params.eventTitle}` : staffSponsor ? `Staff pass: ${params.eventTitle}` : speaker ? `Speaker ticket: ${params.eventTitle}` : `RSVP ${statusText}: ${params.eventTitle}`}\n\n${salutation.text}\n\n${introText}${eventDetails ? `\n\nEvent details\nStarts: ${eventDetails.startsAt}\nEnds: ${eventDetails.endsAt}${eventDetails.location ? `\nLocation: ${eventDetails.location}` : ""}` : ""}${calendarUrl ? `\n\nAdd to Google Calendar: ${calendarUrl}\nAn .ics calendar invite is also attached for other calendar apps.` : ""}${ticketUrl && params.status === "CONFIRMED" ? `\n\nView your ticket here: ${ticketUrl}${walletText}` : ""}${childrenText}${notAdded ? `\n\n${notAdded}` : ""}\n\nBest regards,\n${emailSenderName()}`;


  const templateKind: EmailTemplateKindId | null = crew
    ? "crew-ticket"
    : staffSponsor
      ? "sponsor-staff-pass"
      : speaker
        ? "speaker-ticket"
        : params.status === "CONFIRMED"
      ? "registration-confirmed"
      : params.status === "WAITLISTED"
        ? "registration-waitlisted"
        : params.status === "PENDING_APPROVAL"
          ? "registration-pending"
          : null;
  const designed = templateKind
    ? await organisationEmail(params.organisationId, templateKind, {
      ...greetingValues(params.recipientName),
      event: params.eventTitle,
      sponsor: staffSponsor ?? "",
      teamName: params.teamName ?? "",
      startsAt: eventDetails?.startsAt ?? "",
      endsAt: eventDetails?.endsAt ?? "",
      location: eventDetails?.location ?? "",
      eventDetails: eventDetails ? eventDetailsBlock(eventDetails) : "",
      calendarUrl: calendarUrl ?? "",
      ticketUrl: ticketUrl ?? "",
      walletButtons: walletHtml,
      childTickets: childTicketsBlock(childTickets),
      childrenNotAdded: notAdded,
    })
    : null;

  if (!transporter) {
    // Email bodies can contain attendee PII and bearer ticket links. Mock
    // delivery must remain safe for shared developer and CI logs.
    console.log("[EMAIL MOCK] RSVP confirmation queued");
    return;
  }

  await transporter.sendMail({
    messageId: params.messageId,
    from,
    to: params.to,
    subject: designed?.subject ?? subject,
    text: designed?.text ?? text,
    html: designed?.html ?? html,
    // `icalEvent` emits both a text/calendar MIME alternative (which mail
    // clients recognise as an add-to-calendar action) and an .ics fallback.
    icalEvent: params.status === "CONFIRMED" && params.calendarEvent
      ? {
        filename: calendarInviteFilename(params.eventTitle),
        content: createCalendarInvite({
          ...params.calendarEvent,
          title: params.eventTitle,
          uid: params.calendarEvent.uid ?? params.messageId?.replace(/[<>]/g, "") ?? `yuyu-${Date.now()}@calendar.yuyu.invalid`,
        }),
        method: "PUBLISH",
      }
      : undefined,
  });
}

export async function sendApprovalNotification(params: {
  to: string;
  eventTitle: string;
  approved: boolean;
  messageId?: string;
  recipientName?: string;
  /** Team status changes name the team the decision applied to. */
  teamName?: string;
  /** The rest of a family the same decision applied to (docs/FEATURES.md, "Registering children"). */
  alsoFor?: string[];
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();

  const statusText = params.approved ? "Approved" : "Declined";
  const alsoNames = (params.alsoFor ?? []).map((name) => emailSafePersonName(name) ?? "your child");
  const alsoHtml = alsoNames.length > 0 ? ` This also applies to ${alsoNames.map((name) => `<strong>${escapeHtml(name)}</strong>`).join(", ")}.` : "";
  const alsoText = alsoNames.length > 0 ? ` This also applies to ${alsoNames.join(", ")}.` : "";
  const safeTitle = escapeHtml(params.eventTitle);
  const subjectTitle = headerText(params.eventTitle);
  const salutation = greeting(params.recipientName);
  const safeTeam = params.teamName ? ` (team <strong>${escapeHtml(params.teamName)}</strong>)` : "";
  const textTeam = params.teamName ? ` (team "${params.teamName}")` : "";
  const statusMessage = params.approved
    ? `Great news! Your RSVP request for <strong>${safeTitle}</strong>${safeTeam} has been approved by the organizer.`
    : `We regret to inform you that your RSVP request for <strong>${safeTitle}</strong>${safeTeam} has been declined by the organizer.`;

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <title>RSVP Update: ${statusText}</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8f9fa; margin: 0; padding: 20px; color: #1c1b1f;">
        <div style="max-width: 600px; margin: 40px auto; background-color: #ffffff; border-radius: 16px; border: 1px solid #e0e0e0; box-shadow: 0 4px 12px rgba(0,0,0,0.05); overflow: hidden;">
          ${emailBrandHeader()}
          <div style="padding: 32px;">
            <h2 style="margin-top: 0; color: #18181B; font-size: 20px; font-weight: 600;">RSVP Update: ${statusText}</h2>
            <p style="font-size: 16px; line-height: 1.5; color: #49454f; margin-bottom: 24px;">
              ${salutation.html}<br><br>
              ${statusMessage}${alsoHtml}
            </p>
          </div>
          <div style="background-color: #f4f4f2; padding: 16px; text-align: center; font-size: 12px; color: #79747e; border-top: 1px solid #e0e0e0;">
            ${emailFooterHtml()}
          </div>
        </div>
      </body>
    </html>
  `;

  const text = `RSVP Update: ${statusText}\n\n${salutation.text}\n\n${params.approved ? `Your RSVP for "${params.eventTitle}"${textTeam} was approved!` : `Your RSVP for "${params.eventTitle}"${textTeam} was declined.`}${alsoText}\n\nBest regards,\n${emailSenderName()}`;

  // Only a decline reaches this email; an approval is a confirmation with a ticket.
  const designed = params.approved
    ? null
    : await organisationEmail(params.organisationId, "registration-declined", {
      ...greetingValues(params.recipientName),
      event: params.eventTitle,
      teamName: params.teamName ?? "",
      alsoFor: joinNames(alsoNames),
    });

  if (!transporter) {
    console.log("[EMAIL MOCK] RSVP update queued");
    return;
  }

  await transporter.sendMail({
    messageId: params.messageId,
    from,
    to: params.to,
    subject: designed?.subject ?? `RSVP Update: ${statusText} - ${subjectTitle}`,
    text: designed?.text ?? text,
    html: designed?.html ?? html,
  });
}

export async function sendEventInvitation(params: {
  to: string;
  eventTitle: string;
  organisationName: string;
  orgSlug: string;
  eventSlug: string;
  messageId?: string;
  organisationId?: string | null;
  /** Unsubscribe links for this recipient (docs/EMAIL_PREFERENCES.md); an invitation is non-essential mail. */
  unsubscribe?: UnsubscribeLinks | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const eventUrl = `${getBaseUrl()}/${encodeURIComponent(params.orgSlug)}/${encodeURIComponent(params.eventSlug)}`;
  const safeTitle = escapeHtml(params.eventTitle);
  const safeOrganisationName = escapeHtml(params.organisationName);
  const safeEventUrl = escapeHtml(eventUrl);
  const subject = `You’re invited: ${headerText(params.eventTitle)}`;
  const text = `You’re invited to "${params.eventTitle}" by ${params.organisationName}.\n\nOpen the event and register with this email address:\n${eventUrl}\n\n${emailSenderName()}`;
  const html = `
    <!DOCTYPE html>
    <html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background:#f8f9fa; margin:0; padding:20px; color:#1c1b1f;">
      <div style="max-width:600px; margin:40px auto; background:#fff; border:1px solid #e0e0e0; border-radius:16px; overflow:hidden;">
        ${emailBrandHeader()}
        <div style="padding:32px;">
          <h2 style="margin-top:0; color:#18181B;">You’re invited</h2>
          <p><strong>${safeOrganisationName}</strong> invited you to <strong>${safeTitle}</strong>.</p>
          <p>Open the event and register with this email address.</p>
          <p style="margin:28px 0;"><a href="${safeEventUrl}" style="background:#18181B; color:#fff; padding:14px 24px; border-radius:999px; text-decoration:none; font-weight:600;">View event</a></p>
          <p style="font-size:13px; color:#666; overflow-wrap:anywhere;">${safeEventUrl}</p>
        </div>
      </div>
    </body></html>`;

  const designed = await organisationEmail(params.organisationId, "event-invite", { ...greetingValues(null), event: params.eventTitle, eventUrl, unsubscribeUrl: params.unsubscribe?.preferencesUrl });
  const email = withUnsubscribeFooter(designed ?? { subject, text, html }, params.unsubscribe);

  if (!transporter) {
    console.log("[EMAIL MOCK] event invitation queued");
    return;
  }

  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...email, ...(params.unsubscribe ? { headers: params.unsubscribe.headers } : {}) });
}

export function teamEmailShell(title: string, bodyHtml: string) {
  return `
    <!DOCTYPE html>
    <html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background:#f8f9fa; margin:0; padding:20px; color:#1c1b1f;">
      <div style="max-width:600px; margin:40px auto; background:#fff; border:1px solid #e0e0e0; border-radius:16px; overflow:hidden;">
        ${emailBrandHeader()}
        <div style="padding:32px; font-size:16px; line-height:1.5; color:#49454f;">${bodyHtml}</div>
        <div style="background-color:#f4f4f2; padding:16px; text-align:center; font-size:12px; color:#79747e; border-top:1px solid #e0e0e0;">
          ${emailFooterHtml()}
        </div>
      </div>
    </body></html>`;
}

export function teamButton(url: string, label: string) {
  const safeUrl = escapeHtml(url);
  return `<p style="margin:28px 0;"><a href="${safeUrl}" style="background:#18181B; color:#fff; padding:14px 24px; border-radius:999px; text-decoration:none; font-weight:600;">${escapeHtml(label)}</a></p>
          <p style="font-size:13px; color:#666; overflow-wrap:anywhere;">${safeUrl}</p>`;
}

/**
 * Team page link for a team leader. The management link is a bearer
 * capability shown only here; the join link is safe to share with teammates.
 * Paths are site-relative and made absolute with NEXT_PUBLIC_BASE_URL.
 */
export async function sendTeamCreatedEmail(params: {
  to: string;
  eventTitle: string;
  teamName: string;
  managePath: string;
  joinPath: string;
  reason: "created" | "leader" | "reset";
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const baseUrl = getBaseUrl();
  const manageUrl = `${baseUrl}${params.managePath}`;
  const joinUrl = `${baseUrl}${params.joinPath}`;
  const salutation = greeting(params.recipientName);
  const safeTeam = escapeHtml(params.teamName);
  const safeTitle = escapeHtml(params.eventTitle);
  const subject = params.reason === "leader"
    ? `You now lead ${headerText(params.teamName)} · ${headerText(params.eventTitle)}`
    : params.reason === "reset"
      ? `New team page link for ${headerText(params.teamName)} · ${headerText(params.eventTitle)}`
      : `Your team ${headerText(params.teamName)} · ${headerText(params.eventTitle)}`;
  const intro = params.reason === "leader"
    ? `You are now the leader of team <strong>${safeTeam}</strong> for <strong>${safeTitle}</strong>.`
    : params.reason === "reset"
      ? `The link to the team page of <strong>${safeTeam}</strong> for <strong>${safeTitle}</strong> was reset. Earlier team page links no longer work.`
      : `Your team <strong>${safeTeam}</strong> is registered for <strong>${safeTitle}</strong>.`;
  const introText = params.reason === "leader"
    ? `You are now the leader of team "${params.teamName}" for "${params.eventTitle}".`
    : params.reason === "reset"
      ? `The link to the team page of "${params.teamName}" for "${params.eventTitle}" was reset. Earlier team page links no longer work.`
      : `Your team "${params.teamName}" is registered for "${params.eventTitle}".`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your team page</h2>
          <p>${salutation.html}<br><br>${intro}</p>
          <p>Use your private team page to add or remove members, rename the team, and share the join link. Keep this link to yourself: anyone with it can manage the team.</p>
          ${teamButton(manageUrl, "Manage your team")}
          <h3 style="margin:24px 0 8px; color:#18181B; font-size:16px;">Invite teammates</h3>
          <p>Share this join link with your teammates so they can register into your team:</p>
          <p style="font-size:13px; color:#666; overflow-wrap:anywhere;"><a href="${escapeHtml(joinUrl)}" style="color:#18181B;">${escapeHtml(joinUrl)}</a></p>`);
  const text = `${subject}\n\n${salutation.text}\n\n${introText}\n\nManage your team (keep this link private):\n${manageUrl}\n\nShare this join link with your teammates:\n${joinUrl}\n\nBest regards,\n${emailSenderName()}`;

  const designed = await organisationEmail(params.organisationId, "team-created", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    teamName: params.teamName,
    manageUrl,
    joinUrl,
    isNewTeam: params.reason === "created",
    isNewLeader: params.reason === "leader",
    isLinkReset: params.reason === "reset",
  });
  if (!transporter) {
    // The management link is a bearer capability; never log it.
    console.log("[EMAIL MOCK] team page link queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/** A member the team leader added receives their own ticket link. */
export async function sendTeamMemberAddedEmail(params: {
  to: string;
  eventTitle: string;
  teamName: string;
  status: RsvpStatus;
  checkInToken: string;
  addedByName?: string;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const ticketUrl = `${getBaseUrl()}/ticket/${params.checkInToken}`;
  const salutation = greeting(params.recipientName);
  // The leader's name is their own free text and goes to an address they typed.
  const addedBy = emailSafePersonName(params.addedByName) ?? "";
  const subject = `You're on team ${headerText(params.teamName)} · ${headerText(params.eventTitle)}`;
  const statusLine = params.status === "CONFIRMED"
    ? "Your place is confirmed."
    : params.status === "WAITLISTED"
      ? "The team is on the waitlist for now. We will email you if it gets a place."
      : params.status === "PENDING_APPROVAL"
        ? "The team is waiting for organiser approval. We will email you once it's reviewed."
        : "";
  const who = addedBy ? `${escapeHtml(addedBy)} added you` : "Your team leader added you";
  const whoText = addedBy ? `${addedBy} added you` : "Your team leader added you";
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">You're on the team</h2>
          <p>${salutation.html}<br><br>${who} to team <strong>${escapeHtml(params.teamName)}</strong> for <strong>${escapeHtml(params.eventTitle)}</strong>. ${statusLine}</p>
          <p>Your registration page shows your ticket, your team, and lets you leave the team if you can't make it.</p>
          ${teamButton(ticketUrl, "View your registration")}`);
  const text = `${subject}\n\n${salutation.text}\n\n${whoText} to team "${params.teamName}" for "${params.eventTitle}". ${statusLine}\n\nView your registration: ${ticketUrl}\n\nBest regards,\n${emailSenderName()}`;

  const designed = await organisationEmail(params.organisationId, "team-member-added", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    teamName: params.teamName,
    addedBy,
    statusLine,
    ticketUrl,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] team member ticket queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/** Confirmation that a hackathon project was submitted. Carries no capability. */
export async function sendSubmissionReceivedEmail(params: {
  to: string;
  eventTitle: string;
  projectTitle: string;
  teamName?: string;
  eventPath: string;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const eventUrl = `${getBaseUrl()}${params.eventPath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Submission received · ${headerText(params.eventTitle)}`;
  const forTeam = params.teamName ? ` for team <strong>${escapeHtml(params.teamName)}</strong>` : "";
  const forTeamText = params.teamName ? ` for team "${params.teamName}"` : "";
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your project is in</h2>
          <p>${salutation.html}<br><br>We received <strong>${escapeHtml(params.projectTitle)}</strong>${forTeam} for <strong>${escapeHtml(params.eventTitle)}</strong>.</p>
          <p>You can still edit or withdraw it until submissions close.</p>
          ${teamButton(eventUrl, "View the event")}`);
  const text = `${subject}\n\n${salutation.text}\n\nWe received "${params.projectTitle}"${forTeamText} for "${params.eventTitle}".\nYou can still edit or withdraw it until submissions close.\n\n${eventUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "submission-received", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    projectTitle: params.projectTitle,
    teamName: params.teamName ?? "",
    eventUrl,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] submission confirmation queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/**
 * The receipt for a call-for-speakers proposal (docs/SPEAKER_CALL.md). When
 * the proposal was sent by email, `managePath` is its private manage link (a
 * bearer capability: never log it); for a signed-in speaker it is the call
 * page. Sent only to the address on the proposal.
 */
export async function sendProposalReceivedEmail(params: {
  to: string;
  eventTitle: string;
  proposalTitle: string;
  formatName: string;
  managePath: string;
  privateLink: boolean;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const manageUrl = `${getBaseUrl()}${params.managePath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Proposal received · ${headerText(params.eventTitle)}`;
  const format = params.formatName ? ` (${escapeHtml(params.formatName)})` : "";
  const formatText = params.formatName ? ` (${params.formatName})` : "";
  const editLine = params.privateLink
    ? "You can edit or withdraw it while the call is open. Keep this link to yourself: anyone with it can change your proposal."
    : "You can edit or withdraw it on the call page while the call is open.";
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your proposal is in</h2>
          <p>${salutation.html}<br><br>We received <strong>${escapeHtml(params.proposalTitle)}</strong>${format} for <strong>${escapeHtml(params.eventTitle)}</strong>. The organisers will let you know their decision.</p>
          <p>${editLine}</p>
          ${teamButton(manageUrl, "View your proposal")}`);
  const text = `${subject}\n\n${salutation.text}\n\nWe received "${params.proposalTitle}"${formatText} for "${params.eventTitle}". The organisers will let you know their decision.\n${editLine}\n\n${manageUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "proposal-received", {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    proposalTitle: params.proposalTitle,
    formatName: params.formatName,
    manageUrl,
    privateLink: params.privateLink,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] proposal receipt queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/**
 * A solo registrant's private submission link. The path carries a bearer
 * capability; never log it. Sent only to the registration's own address.
 */
export async function sendSubmissionLinkEmail(params: {
  to: string;
  eventTitle: string;
  submitPath: string;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const submitUrl = `${getBaseUrl()}${params.submitPath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Your submission link · ${headerText(params.eventTitle)}`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Submit your project</h2>
          <p>${salutation.html}<br><br>Use this private link to draft, submit, edit, or withdraw your project for <strong>${escapeHtml(params.eventTitle)}</strong>. Keep it to yourself: anyone with it can change your submission. Requesting a new link retires this one.</p>
          ${teamButton(submitUrl, "Open your submission")}`);
  const text = `${subject}\n\n${salutation.text}\n\nUse this private link to draft, submit, edit, or withdraw your project for "${params.eventTitle}". Keep it to yourself: anyone with it can change your submission. Requesting a new link retires this one.\n\n${submitUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "submission-link", { ...greetingValues(params.recipientName), event: params.eventTitle, submitUrl });
  if (!transporter) {
    console.log("[EMAIL MOCK] submission link queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/**
 * Certificate link after feedback sent with only an e-mail address
 * (lib/feedbackCertificateMail.ts). The link is a bearer capability for this
 * inbox; the page it opens asks before attaching the registration, so a
 * message nobody asked for can simply be ignored.
 */
export async function sendFeedbackCertificateEmail(params: {
  to: string;
  eventTitle: string;
  claimPath: string;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const claimUrl = `${getBaseUrl()}${params.claimPath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Your certificate · ${headerText(params.eventTitle)}`;
  const intro = "Thanks for sending feedback. Use this link to get your certificate of participation. If you did not send feedback for this event, ignore this email: nothing is attached to your registration unless you open the link and confirm.";
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Get your certificate</h2>
          <p>${salutation.html}<br><br>${escapeHtml(intro)}</p>
          <p><strong>${escapeHtml(params.eventTitle)}</strong></p>
          ${teamButton(claimUrl, "Get your certificate")}`);
  const text = `${subject}\n\n${salutation.text}\n\n${intro}\n\n"${params.eventTitle}"\n\n${claimUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "feedback-certificate", { ...greetingValues(params.recipientName), event: params.eventTitle, certificateUrl: claimUrl });
  if (!transporter) {
    console.log("[EMAIL MOCK] feedback certificate link queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/** Results are published: link to the public results page. Never includes scores. */
export async function sendResultsPublishedEmail(params: {
  to: string;
  eventTitle: string;
  resultsPath: string;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
  /** Unsubscribe links for this recipient (docs/EMAIL_PREFERENCES.md); a results announcement is non-essential mail. */
  unsubscribe?: UnsubscribeLinks | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const resultsUrl = `${getBaseUrl()}${params.resultsPath}`;
  const salutation = greeting(params.recipientName);
  const subject = `Results are out · ${headerText(params.eventTitle)}`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">The results are in</h2>
          <p>${salutation.html}<br><br>The organisers of <strong>${escapeHtml(params.eventTitle)}</strong> have published the results. Thank you for taking part.</p>
          ${teamButton(resultsUrl, "See the results")}`);
  const text = `${subject}\n\n${salutation.text}\n\nThe organisers of "${params.eventTitle}" have published the results. Thank you for taking part.\n\n${resultsUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "results-published", { ...greetingValues(params.recipientName), event: params.eventTitle, resultsUrl, unsubscribeUrl: params.unsubscribe?.preferencesUrl });
  const email = withUnsubscribeFooter(designed ?? { subject, text, html }, params.unsubscribe);
  if (!transporter) {
    console.log("[EMAIL MOCK] results announcement queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...email, ...(params.unsubscribe ? { headers: params.unsubscribe.headers } : {}) });
}

/** Content of the "Are you still coming?" email; exported for the dashboard preview and unit tests. */
export type AttendanceCheckEmailParams = {
  eventTitle: string;
  organisationName: string;
  startDateTime: Date;
  timezone: string;
  /** "Online", the venue, or empty. */
  location: string;
  /** Site-relative `/attend/{token}` path; made absolute with NEXT_PUBLIC_BASE_URL. */
  attendPath: string;
  recipientName?: string;
  /** A reminder to someone who has not replied yet. */
  reminder?: boolean;
  /**
   * The event's "free the place on No" setting at delivery. Only then does the
   * email say a No gives the place up; otherwise a No is just recorded.
   */
  releaseOnDecline?: boolean;
  /** Absolute base for links; defaults to NEXT_PUBLIC_BASE_URL. */
  baseUrl?: string;
};

export function buildAttendanceCheckEmail(params: AttendanceCheckEmailParams): { subject: string; html: string; text: string } {
  const baseUrl = (params.baseUrl ?? getBaseUrl()).replace(/\/$/, "");
  const formUrl = `${baseUrl}${params.attendPath}`;
  const join = formUrl.includes("?") ? "&" : "?";
  const yesUrl = `${formUrl}${join}answer=yes`;
  const noUrl = `${formUrl}${join}answer=no`;
  const salutation = greeting(params.recipientName);
  const when = formatEventDateTime(params.startDateTime, params.timezone);
  const where = params.location.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 300);
  const subject = `${params.reminder ? "Reminder: are" : "Are"} you still coming to ${headerText(params.eventTitle)}?`;
  const safeTitle = escapeHtml(params.eventTitle);
  const safeOrg = escapeHtml(params.organisationName);
  const purpose = params.releaseOnDecline
    ? "Your answer helps them plan. If you can't come, answering No gives up your place so someone else can have it."
    : "Your answer helps them plan.";
  const button = (url: string, label: string, primary: boolean) =>
    `<a href="${escapeHtml(url)}" style="display:inline-block; margin:6px 8px 6px 0; padding:14px 24px; border-radius:999px; text-decoration:none; font-weight:600; font-size:16px; ${primary ? "background:#18181B; color:#fff;" : "background:#fff; color:#18181B; border:2px solid #18181B;"}">${escapeHtml(label)}</a>`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Are you still coming?</h2>
          <p>${salutation.html}<br><br>${safeOrg} would like to know whether you can still make it to <strong>${safeTitle}</strong>. ${escapeHtml(purpose)}</p>
          <table role="presentation" style="margin:16px 0; border-collapse:collapse; font-size:15px; color:#1c1b1f;">
            <tr><td style="padding:4px 12px 4px 0; color:#79747e;">When</td><td style="padding:4px 0;">${escapeHtml(when)}</td></tr>
            ${where ? `<tr><td style="padding:4px 12px 4px 0; color:#79747e;">Where</td><td style="padding:4px 0;">${escapeHtml(where)}</td></tr>` : ""}
          </table>
          <p style="margin:24px 0 8px;">${button(yesUrl, "Yes, I'll be there", true)}${button(noUrl, "No, I can't make it", false)}</p>
          <p style="font-size:13px; color:#666;">Each button opens a short page where you confirm your answer. You can change it there until the event starts. This link is personal; please don't forward it.</p>
          <p style="font-size:13px; color:#666; overflow-wrap:anywhere;">${escapeHtml(formUrl)}</p>`);
  const text = [
    subject,
    "",
    salutation.text,
    "",
    `${params.organisationName} would like to know whether you can still make it to "${params.eventTitle}". ${purpose}`,
    "",
    `When: ${when}`,
    ...(where ? [`Where: ${where}`] : []),
    "",
    `Yes, I'll be there: ${yesUrl}`,
    `No, I can't make it: ${noUrl}`,
    "",
    "Each link opens a short page where you confirm your answer. You can change it there until the event starts. This link is personal; please don't forward it.",
    "",
    "Best regards,",
    emailSenderName(),
  ].join("\n");
  return { subject, html, text };
}

/** Values for an organisation's own "Are you still coming?" template (docs/EMAIL_TEMPLATES.md). */
function attendanceCheckTemplateValues(params: AttendanceCheckEmailParams) {
  const baseUrl = (params.baseUrl ?? getBaseUrl()).replace(/\/$/, "");
  const attendUrl = `${baseUrl}${params.attendPath}`;
  const join = attendUrl.includes("?") ? "&" : "?";
  return {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    eventDate: formatEventDateTime(params.startDateTime, params.timezone),
    location: params.location.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 300),
    attendUrl,
    yesUrl: `${attendUrl}${join}answer=yes`,
    noUrl: `${attendUrl}${join}answer=no`,
    isReminder: params.reminder === true,
    releaseOnDecline: params.releaseOnDecline === true,
  };
}

/**
 * Sends one attendance confirmation question. The link is a bearer capability;
 * never log it. Non-essential mail: it carries the recipient's unsubscribe
 * links when given (docs/EMAIL_PREFERENCES.md).
 */
export async function sendAttendanceCheckEmail(params: AttendanceCheckEmailParams & { to: string; messageId?: string; organisationId?: string | null; unsubscribe?: UnsubscribeLinks | null }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const designed = await organisationEmail(params.organisationId, "attendance-check", { ...attendanceCheckTemplateValues(params), unsubscribeUrl: params.unsubscribe?.preferencesUrl });
  const email = withUnsubscribeFooter(designed ?? buildAttendanceCheckEmail(params), params.unsubscribe);
  if (!transporter) {
    console.log("[EMAIL MOCK] attendance confirmation queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject: email.subject, text: email.text, html: email.html, ...(params.unsubscribe ? { headers: params.unsubscribe.headers } : {}) });
}

export async function sendCollaboratorInvitation(params: { to: string; eventTitle: string; inviteUrl: string; messageId?: string }) {
  const { transporter, from } = await getEmailTransport();
  const subject = `Co-organiser invitation: ${headerText(params.eventTitle)}`;
  const safeUrl = escapeHtml(params.inviteUrl);
  const text = `You have been invited to co-organise "${params.eventTitle}". Sign in with this email address to accept:\n${params.inviteUrl}`;
  const html = `<p>You have been invited to co-organise <strong>${escapeHtml(params.eventTitle)}</strong>.</p><p><a href="${safeUrl}">Accept co-organiser invite</a></p><p>${safeUrl}</p>`;
  if (!transporter) { console.log("[EMAIL MOCK] collaborator invitation queued"); return; }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject, text, html });
}

export async function sendReminder(params: {
  to: string;
  eventTitle: string;
  startsAtIso: string;
  messageId?: string;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();

  const formattedDate = new Date(params.startsAtIso).toLocaleString();
  const safeTitle = escapeHtml(params.eventTitle);
  const subjectTitle = headerText(params.eventTitle);

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <title>Upcoming Event Reminder: ${safeTitle}</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8f9fa; margin: 0; padding: 20px; color: #1c1b1f;">
        <div style="max-width: 600px; margin: 40px auto; background-color: #ffffff; border-radius: 16px; border: 1px solid #e0e0e0; box-shadow: 0 4px 12px rgba(0,0,0,0.05); overflow: hidden;">
          ${emailBrandHeader()}
          <div style="padding: 32px;">
            <h2 style="margin-top: 0; color: #18181B; font-size: 20px; font-weight: 600;">Upcoming Event Reminder</h2>
            <p style="font-size: 16px; line-height: 1.5; color: #49454f; margin-bottom: 24px;">
              Hello,<br><br>
              This is a reminder that the event <strong>${safeTitle}</strong> is starting soon!<br><br>
              <strong>Start Time:</strong> ${formattedDate}
            </p>
          </div>
          <div style="background-color: #f4f4f2; padding: 16px; text-align: center; font-size: 12px; color: #79747e; border-top: 1px solid #e0e0e0;">
            ${emailFooterHtml()}
          </div>
        </div>
      </body>
    </html>
  `;

  const text = `Upcoming Event Reminder: ${params.eventTitle}\n\nHello,\n\nThis is a reminder that "${params.eventTitle}" is starting at ${formattedDate}.\n\nBest regards,\n${emailSenderName()}`;

  if (!transporter) {
    console.log("[EMAIL MOCK] event reminder queued");
    return;
  }

  await transporter.sendMail({
    messageId: params.messageId,
    from,
    to: params.to,
    subject: `Reminder: ${subjectTitle} is starting soon`,
    text,
    html,
  });
}

export { inlineBroadcastStyles };

/** The exact message a recipient receives; also used for the dashboard preview. */
export function buildBroadcastEmail(params: {
  subject: string;
  bodyHtml: string;
  bodyText: string;
  eventTitle: string;
  organisationName: string;
  design?: BroadcastDesignId;
  brand?: BroadcastBrand;
  /** Only the dashboard preview sets this (to ""), so site images load relative to the page. */
  imageBaseUrl?: string;
  /** The recipient's preferences page (docs/EMAIL_PREFERENCES.md): a footer link in every design. */
  unsubscribeUrl?: string | null;
}) {
  const subject = headerText(params.subject) || headerText(params.eventTitle) || "Event update";
  const design = isBroadcastDesign(params.design) ? params.design : DEFAULT_BROADCAST_DESIGN;
  const html = renderBroadcastDesign(design, {
    subject,
    bodyHtml: params.bodyHtml,
    eventTitle: params.eventTitle,
    organisationName: params.organisationName,
    brand: params.brand ?? {},
    // Recipients need an absolute public address; without one, site images are left out.
    baseUrl: params.imageBaseUrl ?? (process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") || null),
    platformName: emailSenderName(),
    unsubscribeUrl: params.unsubscribeUrl ?? null,
  });
  const unsubscribe = params.unsubscribeUrl ? `\n${unsubscribeFooterText(params.unsubscribeUrl)}` : "";
  const text = `${params.bodyText.replace(/\r\n?/g, "\n").trim()}\n\n—\nYou are receiving this because you registered for "${params.eventTitle}" with ${params.organisationName}.${unsubscribe}`;
  return { subject, html, text };
}

/** Organiser-written broadcast to an existing registration. The body is sanitised HTML rendered per recipient. */
export async function sendEventBroadcast(params: {
  to: string;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  eventTitle: string;
  organisationName: string;
  design?: BroadcastDesignId;
  brand?: BroadcastBrand;
  messageId?: string;
  /** Unsubscribe links for this recipient (docs/EMAIL_PREFERENCES.md); test sends to the organiser have none. */
  unsubscribe?: UnsubscribeLinks | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const { subject, html, text } = withUnsubscribeFooter(buildBroadcastEmail({ ...params, unsubscribeUrl: params.unsubscribe?.preferencesUrl }), params.unsubscribe);

  if (!transporter) {
    console.log("[EMAIL MOCK] event broadcast queued");
    return;
  }

  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject, text, html, ...(params.unsubscribe ? { headers: params.unsubscribe.headers } : {}) });
}

export type GroupBookingEmailPass = {
  name: string;
  /** Site-relative /pass/{viewToken}; made absolute here. */
  passPath: string;
  events: Array<{ title: string; when: string; status: RsvpStatus }>;
};

function groupBookingStatusLabel(status: RsvpStatus): string {
  if (status === "CONFIRMED") return "Confirmed";
  if (status === "WAITLISTED") return "Waitlisted";
  if (status === "PENDING_APPROVAL") return "Waiting for approval";
  return "Not confirmed";
}

/**
 * Event-group booking email (docs/EVENT_GROUPS.md): every pass with its own
 * link and events, and the booking's manage link. The manage link is a bearer
 * capability shown only in this email; never log it. Each pass link opens one
 * pass read-only.
 */
export async function sendGroupBookingEmail(params: {
  to: string;
  groupTitle: string;
  contactName?: string;
  reason: "booked" | "existing" | "lost";
  managePath: string;
  /** Site-relative /pass/print/{viewTokens} for a booking with several passes. */
  printPath?: string;
  passes: GroupBookingEmailPass[];
  messageId?: string;
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const baseUrl = getBaseUrl();
  const manageUrl = `${baseUrl}${params.managePath}`;
  const salutation = greeting(params.contactName);
  const safeGroup = escapeHtml(params.groupTitle);
  const subject = params.reason === "booked"
    ? `You're registered: ${headerText(params.groupTitle)}`
    : params.reason === "existing"
      ? `Your registration for ${headerText(params.groupTitle)}`
      : `Your passes for ${headerText(params.groupTitle)}`;
  const intro = params.reason === "booked"
    ? { html: `You're registered for <strong>${safeGroup}</strong>. Each person has their own pass with one QR code that works at every event below.`, text: `You're registered for "${params.groupTitle}". Each person has their own pass with one QR code that works at every event below.` }
    : params.reason === "existing"
      ? { html: `Someone tried to register this email for <strong>${safeGroup}</strong> again. It's already registered, so here are your passes and a new link to manage the booking.`, text: `Someone tried to register this email for "${params.groupTitle}" again. It's already registered, so here are your passes and a new link to manage the booking.` }
      : { html: `Here are your passes for <strong>${safeGroup}</strong> and a new link to manage the booking.`, text: `Here are your passes for "${params.groupTitle}" and a new link to manage the booking.` };
  // Pass names are typed by whoever booked, for an address nobody verified:
  // print them only when they read like names (lib/email/personName.ts).
  const passes = params.passes.map((pass, index) => ({ ...pass, name: emailSafePersonName(pass.name) ?? `Person ${index + 1}` }));
  const passHtml = passes
    .map((pass) => {
      const url = `${baseUrl}${pass.passPath}`;
      const events = pass.events.length
        ? `<ul style="margin:8px 0 0; padding-left:20px;">${pass.events.map((event) => `<li>${escapeHtml(event.title)} · ${escapeHtml(event.when)} · <strong>${groupBookingStatusLabel(event.status)}</strong></li>`).join("")}</ul>`
        : `<p style="margin:8px 0 0;">No events yet.</p>`;
      return `<div style="margin:16px 0; padding:16px; border:1px solid #e0e0e0; border-radius:12px;">
            <p style="margin:0; font-weight:600; color:#18181B;">${escapeHtml(pass.name)}</p>
            ${events}
            <p style="margin:12px 0 0;"><a href="${escapeHtml(url)}" style="color:#18181B; font-weight:600;">Open ${escapeHtml(pass.name)}'s pass and QR code</a></p>
          </div>`;
    })
    .join("");
  const passText = passes
    .map((pass) => `${pass.name}\n${pass.events.map((event) => `- ${event.title} · ${event.when} · ${groupBookingStatusLabel(event.status)}`).join("\n") || "- No events yet"}\nPass and QR code: ${baseUrl}${pass.passPath}`)
    .join("\n\n");
  const printUrl = params.printPath ? `${baseUrl}${params.printPath}` : null;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">${safeGroup}</h2>
          <p>${salutation.html}<br><br>${intro.html}</p>
          ${passHtml}
          ${printUrl ? `<p style="margin:0 0 16px;"><a href="${escapeHtml(printUrl)}" style="color:#18181B; font-weight:600;">Print all passes</a> (each on its own page)</p>` : ""}
          <h3 style="margin:24px 0 8px; color:#18181B; font-size:16px;">Change your booking</h3>
          <p>Use this private link to add or cancel events for anyone in your booking. Keep it to yourself: anyone with it can change the booking.${params.reason === "booked" ? "" : " Your earlier manage link keeps working until you add or cancel something with this one; after that, only this link works. This link stops working if nothing is changed with it within 30 days."}</p>
          ${teamButton(manageUrl, "Manage your booking")}`);
  const text = `${subject}\n\n${salutation.text}\n\n${intro.text}\n\n${passText}${printUrl ? `\n\nPrint all passes: ${printUrl}` : ""}\n\nManage your booking (keep this link private):\n${manageUrl}${params.reason === "booked" ? "" : `\n\nYour earlier manage link keeps working until you add or cancel something with this one; after that, only this link works. This link stops working if nothing is changed with it within 30 days.`}\n\nBest regards,\n${emailSenderName()}`;

  const designed = await organisationEmail(params.organisationId, "group-booking", {
    ...greetingValues(params.contactName),
    group: params.groupTitle,
    passes: passesBlock(passes.map((pass) => ({
      name: pass.name,
      url: `${baseUrl}${pass.passPath}`,
      events: pass.events.map((event) => ({ title: event.title, when: event.when, status: groupBookingStatusLabel(event.status) })),
    }))),
    printUrl: printUrl ?? "",
    manageUrl,
    isNewBooking: params.reason === "booked",
    isRepeatBooking: params.reason === "existing",
    isLostPasses: params.reason === "lost",
  });

  if (!transporter) {
    // Pass and manage links are bearer capabilities; never log them.
    console.log("[EMAIL MOCK] group booking email queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}

/**
 * An organiser's test of an email template (docs/EMAIL_TEMPLATES.md), already
 * rendered with sample values and sanitised when it was queued; sent only to
 * the organiser's own verified address.
 */
export async function sendEmailTemplateTest(params: { to: string; subject: string; html: string; text: string; messageId?: string }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  if (!transporter) {
    console.log("[EMAIL MOCK] email template test queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject: headerText(`[Test] ${params.subject}`), text: params.text, html: params.html });
}
