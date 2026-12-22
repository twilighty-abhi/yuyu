import { peekInstanceBranding, type InstanceBranding } from "@/lib/instanceBranding";

/**
 * Brand header, footer and sign-off for transactional email. With nothing
 * saved they are exactly Yuyu's. With an instance name or logo (Super admin →
 * Settings) they carry the instance's, and the footer keeps a small "Powered
 * by Yuyu" credit. Email clients get hosted PNGs (never inline SVG or WebP)
 * from the public base URL, with alt text so the header degrades to the name
 * when images are blocked. Templates read the branding synchronously: email
 * senders load it first (`getInstanceBranding()`, done once per outbox batch).
 */
export const EMAIL_INK = "#18181B";

function baseUrl(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

/** The configured public address, or null: a custom logo is never sent with a localhost link. */
function publicBaseUrl(): string | null {
  return process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") || null;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

export function emailBrandHeader(branding: InstanceBranding = peekInstanceBranding()): string {
  const wrap = (inner: string) => `<div style="background-color: #ffffff; padding: 24px; text-align: center; border-bottom: 1px solid #e7e6e2;">${inner}</div>`;
  if (!branding.custom) {
    return wrap(`<img src="${baseUrl()}/brand/email-lockup.png" width="122" height="36" alt="Yuyu" style="display: inline-block; width: 122px; height: 36px; border: 0; outline: none; text-decoration: none;">`);
  }
  const name = escapeHtml(branding.name);
  const base = publicBaseUrl();
  if (branding.logo && base) {
    return wrap(`<img src="${base}${branding.logo.pngPath}" height="36" alt="${name}" style="display: inline-block; height: 36px; width: auto; max-width: 240px; border: 0; outline: none; text-decoration: none;">`);
  }
  return wrap(`<span style="display: inline-block; font-size: 22px; font-weight: 700; color: ${EMAIL_INK}; letter-spacing: -0.02em;">${name}</span>`);
}

/** Who sent the email, for footers and plain-text sign-offs: "Yuyu Events" or the instance name. */
export function emailSenderName(branding: InstanceBranding = peekInstanceBranding()): string {
  return branding.customName ? branding.name : "Yuyu Events";
}

/** The two-line footer text (HTML) inside each template's footer box. */
export function emailFooterHtml(branding: InstanceBranding = peekInstanceBranding()): string {
  const year = new Date().getFullYear();
  if (!branding.custom) return `This email was sent by Yuyu Events.<br>\n            © ${year} Yuyu. All rights reserved.`;
  return `This email was sent by ${escapeHtml(emailSenderName(branding))}.<br>\n            Powered by Yuyu.`;
}
