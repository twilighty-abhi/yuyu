import { assertEmailAccepted, getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { peekInstanceBranding } from "@/lib/instanceBranding";

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

/** Where the wrong codes were entered; the same values as `MfaChallengeSurface` in lib/mfaLockout.ts. */
const SURFACES = ["sign_in", "super_admin_step_up", "disable_mfa", "regenerate_recovery_codes", "delete_account", "connect_assistant", "change_email", "enable_mfa"] as const;
export type MfaLockoutSurface = (typeof SURFACES)[number];

export function isMfaLockoutSurface(value: unknown): value is MfaLockoutSurface {
  return typeof value === "string" && (SURFACES as readonly string[]).includes(value);
}

const SESSION_ACTIONS: Record<Exclude<MfaLockoutSurface, "sign_in">, string> = {
  super_admin_step_up: "opening the super-admin area",
  disable_mfa: "turning off two-step verification",
  regenerate_recovery_codes: "replacing your recovery codes",
  delete_account: "deleting your account",
  connect_assistant: "connecting an AI assistant",
  change_email: "changing your email address",
  enable_mfa: "turning on two-step verification",
};

/**
 * Tells an account owner that second-factor code entry was paused after
 * repeated wrong codes (lib/mfaLockout.ts). At sign-in those codes are only
 * counted after a correct password; elsewhere they come from a session that
 * is already signed in, so the advice differs. Holds no link, code, address
 * or device detail: the owner signs in as usual.
 */
export function buildMfaLockoutNoticeEmail(surface: MfaLockoutSurface = "sign_in", accountName = peekInstanceBranding().name) {
  const subject = `Repeated incorrect two-step verification codes on your ${accountName} account`;
  const lines = surface === "sign_in"
    ? [
        "Someone entered your correct password, followed by several incorrect two-step verification codes, so code entry for your account is paused for a while.",
        "If that was you, wait a few minutes and sign in with a new code from your authenticator app.",
        "If it was not you, someone else probably knows your password. Reset your password from the sign-in page, then check Recent security activity under Account settings → Security.",
      ]
    : [
        `Several incorrect two-step verification codes were entered while ${SESSION_ACTIONS[surface]}, in a session that was already signed in to your account, so code entry for your account is paused for a while.`,
        "If that was you, wait a few minutes and try again with a new code from your authenticator app.",
        "If it was not you, someone may be signed in as you. Change your password, choose Sign out everywhere under Account settings → Security, and check Recent security activity there.",
      ];
  const text = `${subject}\n\n${lines.join("\n\n")}\n\n${emailSenderName()}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px"><h2 style="margin-top:0;color:#18181B;font-size:20px">Repeated incorrect two-step verification codes</h2>${lines.map((line) => `<p style="font-size:16px;line-height:1.5;color:#49454f">${escapeHtml(line)}</p>`).join("")}</div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
  return { subject, text, html };
}

export async function sendMfaLockoutNoticeEmail(params: { to: string; surface: MfaLockoutSurface; messageId?: string }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const { subject, text, html } = buildMfaLockoutNoticeEmail(params.surface);
  if (!transporter) {
    // No account identifiers in development and CI logs.
    console.log("[EMAIL MOCK] second-factor lockout notice queued");
    return;
  }
  const result = await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject, text, html });
  assertEmailAccepted(result);
}
