import { assertEmailAccepted, getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { peekInstanceBranding } from "@/lib/instanceBranding";

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

/**
 * Tells an account owner that second-factor code entry was paused after
 * repeated wrong codes (lib/mfaLockout.ts). Those codes are only counted after
 * a correct password, so the most likely cause is someone else holding it.
 * Holds no link, code, address or device detail: the owner signs in as usual.
 */
export function buildMfaLockoutNoticeEmail(accountName = peekInstanceBranding().name) {
  const subject = `Repeated incorrect sign-in codes on your ${accountName} account`;
  const lines = [
    "Someone entered your correct password, followed by several incorrect two-step verification codes, so code entry for your account is paused for a while.",
    "If that was you, wait a few minutes and sign in with a new code from your authenticator app.",
    "If it was not you, someone else probably knows your password. Reset your password from the sign-in page, then check Recent security activity under Account settings → Security.",
  ];
  const text = `${subject}\n\n${lines.join("\n\n")}\n\n${emailSenderName()}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px"><h2 style="margin-top:0;color:#18181B;font-size:20px">Repeated incorrect sign-in codes</h2>${lines.map((line) => `<p style="font-size:16px;line-height:1.5;color:#49454f">${escapeHtml(line)}</p>`).join("")}</div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
  return { subject, text, html };
}

export async function sendMfaLockoutNoticeEmail(params: { to: string; messageId?: string }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const { subject, text, html } = buildMfaLockoutNoticeEmail();
  if (!transporter) {
    // No account identifiers in development and CI logs.
    console.log("[EMAIL MOCK] second-factor lockout notice queued");
    return;
  }
  const result = await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject, text, html });
  assertEmailAccepted(result);
}
