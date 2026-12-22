import { assertEmailAccepted, getEmailTransport } from "./transporter";
import { emailBrandHeader } from "./brand";
import { peekInstanceBranding } from "@/lib/instanceBranding";

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}


export async function sendEmailVerificationEmail(params: {
  to: string;
  verificationUrl: string;
  messageId?: string;
}): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const safeUrl = escapeHtml(params.verificationUrl);
  const accountName = peekInstanceBranding().name;
  const text = `Verify your email address\n\nOpen this link to activate your ${accountName} account (it expires in 1 hour):\n\n${params.verificationUrl}\n\nIf you did not create an account, you can safely ignore this email.`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Verify your email</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px"><h2 style="margin-top:0;color:#18181B">Verify your email</h2><p>Thanks for creating a ${escapeHtml(accountName)} account. Verify that you control this email address to activate your account.</p><p style="text-align:center;margin:32px 0"><a href="${safeUrl}" style="background:#18181B;color:#fff;padding:14px 28px;border-radius:100px;text-decoration:none;font-weight:600;display:inline-block">Verify email</a></p><p style="font-size:13px;color:#666;overflow-wrap:anywhere">This link expires in 1 hour. If you did not create an account, you can safely ignore this email.</p></div></div></body></html>`;

  if (!transporter) {
    // Do not print the bearer link, even in development logs.
    console.log("[EMAIL MOCK] Verification email queued");
    return;
  }
  const result = await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject: `Verify your ${accountName} email`, text, html });
  assertEmailAccepted(result);
}
