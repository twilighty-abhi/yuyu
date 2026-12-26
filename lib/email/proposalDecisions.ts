import type { ProposalDecision } from "@prisma/client";
import { getEmailTransport } from "./transporter";
import { emailSenderName } from "./brand";
import { emailSafePersonName } from "./personName";
import { teamButton, teamEmailShell } from "./index";
import { greetingValues, organisationEmail } from "@/lib/emailTemplates/store";
import { DECISION_OUTBOX_KINDS } from "@/lib/proposalDecisions";

/*
 * Call-for-speakers decision emails (docs/SPEAKER_CALL.md, "Decisions"):
 * accepted, waitlisted and not selected. Sent only because an organiser
 * pressed **Send decisions**. Each is an organisation email template
 * (Settings → Email templates, group "Call for speakers") whose Standard
 * preset keeps this wording. The acceptance's `respondUrl` is the
 * speaker's private link when they sent the proposal without signing in
 * (a bearer capability: never log it), or the call page otherwise.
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
  const safeName = emailSafePersonName(name);
  return safeName ? { html: `Hello ${escapeHtml(safeName)},`, text: `Hello ${safeName},` } : { html: "Hello,", text: "Hello," };
}

export type ProposalDecisionEmailParams = {
  to: string;
  decision: ProposalDecision;
  eventTitle: string;
  proposalTitle: string;
  formatName: string;
  /** The public event page (site-relative). */
  eventPath: string;
  /** Acceptances only: the private proposal link, or the call page for a signed-in speaker (site-relative). */
  respondPath?: string;
  privateLink?: boolean;
  recipientName?: string;
  messageId?: string;
  organisationId?: string | null;
};

/** Yuyu's own wording for each decision (also the Standard presets'). */
export function buildProposalDecisionEmail(params: ProposalDecisionEmailParams): { subject: string; html: string; text: string } {
  const salutation = greeting(params.recipientName);
  const event = headerText(params.eventTitle);
  const title = escapeHtml(params.proposalTitle);
  const format = params.formatName ? ` (${escapeHtml(params.formatName)})` : "";
  const formatText = params.formatName ? ` (${params.formatName})` : "";
  const eventUrl = `${baseUrl()}${params.eventPath}`;
  const signOff = `\n\nBest regards,\n${emailSenderName()}`;
  if (params.decision === "ACCEPTED") {
    const respondUrl = `${baseUrl()}${params.respondPath ?? params.eventPath}`;
    const subject = `Your proposal was accepted · ${event}`;
    const linkLine = params.privateLink
      ? "Keep this link to yourself: anyone with it can answer for you."
      : "Sign in with this email address to answer on the call page.";
    const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Your proposal was accepted</h2>
          <p>${salutation.html}<br><br>Good news: the organisers of <strong>${escapeHtml(params.eventTitle)}</strong> accepted <strong>${title}</strong>${format}.</p>
          <p>Please let them know whether you can speak. ${escapeHtml(linkLine)}</p>
          ${teamButton(respondUrl, "Confirm or decline")}`);
    const text = `${subject}\n\n${salutation.text}\n\nGood news: the organisers of "${params.eventTitle}" accepted "${params.proposalTitle}"${formatText}.\nPlease let them know whether you can speak. ${linkLine}\n\n${respondUrl}${signOff}`;
    return { subject, html, text };
  }
  if (params.decision === "WAITLISTED") {
    const subject = `Your proposal is on the waiting list · ${event}`;
    const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">You're on the waiting list</h2>
          <p>${salutation.html}<br><br>Thank you for proposing <strong>${title}</strong>${format} for <strong>${escapeHtml(params.eventTitle)}</strong>. The organisers have put it on their waiting list and will email you if a place opens up.</p>
          ${teamButton(eventUrl, "See the event")}`);
    const text = `${subject}\n\n${salutation.text}\n\nThank you for proposing "${params.proposalTitle}"${formatText} for "${params.eventTitle}". The organisers have put it on their waiting list and will email you if a place opens up.\n\n${eventUrl}${signOff}`;
    return { subject, html, text };
  }
  const subject = `About your proposal · ${event}`;
  const html = teamEmailShell(subject, `
          <h2 style="margin-top:0; color:#18181B; font-size:20px;">Thank you for your proposal</h2>
          <p>${salutation.html}<br><br>Thank you for proposing <strong>${title}</strong>${format} for <strong>${escapeHtml(params.eventTitle)}</strong>. The organisers received more proposals than they have room for, and didn't select this one this time.</p>
          ${teamButton(eventUrl, "See the event")}`);
  const text = `${subject}\n\n${salutation.text}\n\nThank you for proposing "${params.proposalTitle}"${formatText} for "${params.eventTitle}". The organisers received more proposals than they have room for, and didn't select this one this time.\n\n${eventUrl}${signOff}`;
  return { subject, html, text };
}

export async function sendProposalDecisionEmail(params: ProposalDecisionEmailParams): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const fallback = buildProposalDecisionEmail(params);
  const eventUrl = `${baseUrl()}${params.eventPath}`;
  const values = {
    ...greetingValues(params.recipientName),
    event: params.eventTitle,
    proposalTitle: params.proposalTitle,
    formatName: params.formatName,
    eventUrl,
    ...(params.decision === "ACCEPTED" ? { respondUrl: `${baseUrl()}${params.respondPath ?? params.eventPath}`, privateLink: Boolean(params.privateLink) } : {}),
  };
  const designed = await organisationEmail(params.organisationId, DECISION_OUTBOX_KINDS[params.decision], values);
  if (!transporter) {
    console.log("[EMAIL MOCK] proposal decision queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? fallback) });
}
