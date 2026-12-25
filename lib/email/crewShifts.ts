import { getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { greetingValues, organisationEmail } from "@/lib/emailTemplates/store";
import { crewShiftsBlock, type CrewShiftItem } from "@/lib/emailTemplates/blocks";
import { withUnsubscribeFooter, type UnsubscribeLinks } from "./unsubscribeLinks";

/*
 * Volunteer shift emails (docs/VOLUNTEER_SHIFTS.md). Both are sent only
 * because an organiser pressed a button: "Send shift schedule", or saving a
 * shift with "Email the crew on this shift" ticked. The crew ticket link is a
 * bearer capability read at delivery (never stored in the outbox payload);
 * it appears only as the button's href and as text. Both are event messages
 * (docs/EMAIL_PREFERENCES.md): they carry the recipient's unsubscribe headers
 * and footer whenever the worker could make them.
 */

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

function headerText(value: string) {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 240);
}

function baseUrl() {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

function shell(title: string, body: string) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px;font-size:16px;line-height:1.5;color:#49454f">${body}</div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
}

function ticketButton(url: string) {
  const safeUrl = escapeHtml(url);
  return `<p style="margin:28px 0"><a href="${safeUrl}" style="background:#18181B;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:600">Open my crew ticket</a></p><p style="font-size:13px;color:#666;overflow-wrap:anywhere">${safeUrl}</p>`;
}

function shiftText(shift: CrewShiftItem) {
  const details = [shift.role, shift.place].map((value) => value?.trim()).filter(Boolean).join(" · ");
  return `- ${shift.title}: ${shift.when}${details ? ` (${details})` : ""}`;
}

type Common = {
  to: string;
  eventTitle: string;
  recipientName?: string | null;
  /** Site-relative `/ticket/<token>` path of the recipient's crew ticket. */
  ticketPath: string;
  messageId?: string;
  organisationId?: string | null;
  /** Unsubscribe links for this recipient; null when they cannot be made here. */
  unsubscribe?: UnsubscribeLinks | null;
};

function mailWith(params: Common, email: { subject: string; text: string; html: string }) {
  return { ...withUnsubscribeFooter(email, params.unsubscribe), ...(params.unsubscribe ? { headers: params.unsubscribe.headers } : {}) };
}

export async function sendCrewShiftScheduleEmail(params: Common & { shifts: CrewShiftItem[] }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const ticketUrl = `${baseUrl()}${params.ticketPath}`;
  const hello = greetingValues(params.recipientName);
  const subject = `Your shifts for ${headerText(params.eventTitle)}`;
  const block = crewShiftsBlock(params.shifts);
  const html = shell(
    subject,
    `<h2 style="margin-top:0;color:#18181B;font-size:20px">Your shifts</h2><p>${escapeHtml(hello.greeting)}<br><br>Here are your volunteer shifts for <strong>${escapeHtml(params.eventTitle)}</strong>. Your crew ticket shows them too, and stays up to date if anything changes.</p>${block}${ticketButton(ticketUrl)}`,
  );
  const text = `${subject}\n\n${hello.greeting}\n\nHere are your volunteer shifts for "${params.eventTitle}". Your crew ticket shows them too, and stays up to date if anything changes.\n\n${params.shifts.map(shiftText).join("\n")}\n\nYour crew ticket: ${ticketUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "crew-shift-schedule", {
    ...hello,
    event: params.eventTitle,
    shifts: block,
    shiftCount: String(params.shifts.length),
    ticketUrl,
    unsubscribeUrl: params.unsubscribe?.preferencesUrl,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] crew shift schedule queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...mailWith(params, designed ?? { subject, text, html }) });
}

/** "time", "time and place", "title, time and place". */
export function describeShiftChanges(changes: readonly string[]): string {
  const words = changes.map((change) => (change === "description" ? "details" : change));
  if (words.length === 0) return "details";
  if (words.length === 1) return words[0]!;
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

export async function sendCrewShiftChangeEmail(params: Common & { shift: CrewShiftItem; changes: readonly string[] }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const ticketUrl = `${baseUrl()}${params.ticketPath}`;
  const hello = greetingValues(params.recipientName);
  const changes = describeShiftChanges(params.changes);
  const subject = `Shift changed: ${headerText(params.shift.title)} · ${headerText(params.eventTitle)}`;
  const block = crewShiftsBlock([params.shift], "Your shift now");
  const html = shell(
    subject,
    `<h2 style="margin-top:0;color:#18181B;font-size:20px">Your shift has changed</h2><p>${escapeHtml(hello.greeting)}<br><br>The organisers of <strong>${escapeHtml(params.eventTitle)}</strong> changed the ${escapeHtml(changes)} of a shift you are on. This is the shift as it is now:</p>${block}${ticketButton(ticketUrl)}`,
  );
  const text = `${subject}\n\n${hello.greeting}\n\nThe organisers of "${params.eventTitle}" changed the ${changes} of a shift you are on. This is the shift as it is now:\n\n${shiftText(params.shift)}\n\nYour crew ticket: ${ticketUrl}\n\nBest regards,\n${emailSenderName()}`;
  const designed = await organisationEmail(params.organisationId, "crew-shift-change", {
    ...hello,
    event: params.eventTitle,
    shiftTitle: params.shift.title,
    shift: block,
    changes,
    ticketUrl,
    unsubscribeUrl: params.unsubscribe?.preferencesUrl,
  });
  if (!transporter) {
    console.log("[EMAIL MOCK] crew shift change queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...mailWith(params, designed ?? { subject, text, html }) });
}
