import { getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { peekInstanceBranding } from "@/lib/instanceBranding";
import { organisationEmail } from "@/lib/emailTemplates/store";

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

function headerText(value: string) {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 240);
}

/**
 * Someone used the signed-out registration form with an address that belongs
 * to an account (lib/rsvpCore.ts). No registration was made: the account
 * holder is asked to sign in and register there, so one person never holds
 * an account registration and a guest registration for the same event. The
 * form answered exactly as for a new registration, so the form itself does
 * not reveal that the address has an account. Carries no capability.
 */
export async function sendRegistrationSignInEmail(params: {
  to: string;
  eventTitle: string;
  /** Site-relative path of the public event page. */
  eventPath: string;
  messageId?: string;
  /** The organisation running the event: its own email design is used when it has one. */
  organisationId?: string | null;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const baseUrl = (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
  const eventUrl = `${baseUrl}${params.eventPath}`;
  const accountName = peekInstanceBranding().name;
  const subject = `Sign in to register · ${headerText(params.eventTitle)}`;
  const safeUrl = escapeHtml(eventUrl);
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px;font-size:16px;line-height:1.5;color:#49454f"><h2 style="margin-top:0;color:#18181B;font-size:20px">Sign in to register</h2><p>Hello,<br><br>Someone used this email address to register for <strong>${escapeHtml(params.eventTitle)}</strong> without signing in. This address belongs to a ${escapeHtml(accountName)} account, so no registration was made.</p><p>If it was you, sign in with this address and register from the event page. Your ticket then appears in your account.</p><p style="margin:28px 0"><a href="${safeUrl}" style="background:#18181B;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:600">Open the event</a></p><p style="font-size:13px;color:#666;overflow-wrap:anywhere">${safeUrl}</p><p style="font-size:13px;color:#666">If it wasn't you, you can ignore this email.</p></div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
  const text = `${subject}\n\nHello,\n\nSomeone used this email address to register for "${params.eventTitle}" without signing in. This address belongs to a ${accountName} account, so no registration was made.\n\nIf it was you, sign in with this address and register from the event page. Your ticket then appears in your account:\n${eventUrl}\n\nIf it wasn't you, you can ignore this email.\n\nBest regards,\n${emailSenderName()}`;

  // No name is known here: the address belongs to an account, not to the form.
  const designed = await organisationEmail(params.organisationId, "registration-sign-in", { greeting: "Hello,", name: "", event: params.eventTitle, eventUrl });
  if (!transporter) {
    console.log("[EMAIL MOCK] registration sign-in notice queued");
    return;
  }
  await transporter.sendMail({ messageId: params.messageId, from, to: params.to, ...(designed ?? { subject, text, html }) });
}
