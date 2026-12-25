import "server-only";

import { emailKeysConfigured } from "@/lib/email/emailKey";
import { createUnsubscribeToken, type UnsubscribeScope } from "@/lib/email/unsubscribeToken";

/*
 * Unsubscribe links in non-essential email (docs/EMAIL_PREFERENCES.md):
 *
 * - `List-Unsubscribe: <https://…/api/email/unsubscribe?token=…>` and
 *   `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), so mail
 *   apps can offer one-click unsubscribe, which Gmail and Yahoo require of
 *   bulk senders. The app POSTs to that address; nothing else is needed.
 * - A footer link to the preferences page, `/email/preferences/:token`,
 *   where the person can stop this event's emails or all of the
 *   organisation's, and subscribe again. Organisation templates place it with
 *   `{{unsubscribeUrl}}`; when a template leaves it out, the sender appends
 *   the built-in footer line.
 *
 * Both need an absolute public address. Without NEXT_PUBLIC_BASE_URL (or
 * without MFA_ENCRYPTION_KEY to make the token), as in some development
 * setups, mail goes out without them rather than with localhost links.
 */

export const EMAIL_UNSUBSCRIBE_PATH = "/api/email/unsubscribe";

/** The page where a recipient manages what an unsubscribe token covers (part 2 of roadmap item 1.2). */
export function emailPreferencesPath(token: string): string {
  return `/email/preferences/${encodeURIComponent(token)}`;
}

export function oneClickUnsubscribePath(token: string): string {
  return `${EMAIL_UNSUBSCRIBE_PATH}?token=${encodeURIComponent(token)}`;
}

export type UnsubscribeHeaders = {
  "List-Unsubscribe": string;
  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click";
};

export type UnsubscribeLinks = {
  /** The preferences page for this email: the footer link and `{{unsubscribeUrl}}`. */
  preferencesUrl: string;
  /** The RFC 8058 one-click address (POST only). */
  oneClickUrl: string;
  headers: UnsubscribeHeaders;
};

/** The configured public address when links to it may be sent: https, or http outside production. */
function publicBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || (process.env.NODE_ENV !== "production" && url.protocol === "http:")) return raw;
  } catch {
    // An unusable value: send no links.
  }
  return null;
}

/** Links and headers for one recipient of one non-essential email, or null when they cannot be made here. */
export function unsubscribeLinksFor(scope: UnsubscribeScope, now: Date = new Date()): UnsubscribeLinks | null {
  const base = publicBaseUrl();
  if (!base || !emailKeysConfigured()) return null;
  const token = createUnsubscribeToken(scope, now);
  const oneClickUrl = `${base}${oneClickUnsubscribePath(token)}`;
  return {
    preferencesUrl: `${base}${emailPreferencesPath(token)}`,
    oneClickUrl,
    headers: { "List-Unsubscribe": `<${oneClickUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

export const UNSUBSCRIBE_LINK_LABEL = "Unsubscribe or change your email preferences";

/** The built-in footer line, for emails whose own design has no unsubscribe link. */
export function unsubscribeFooterHtml(preferencesUrl: string): string {
  return `<p style="max-width: 600px; margin: 16px auto 0; padding: 0 16px; text-align: center; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 12px; line-height: 1.6; color: #79747e;">Don't want these emails? <a href="${escapeHtml(preferencesUrl)}" style="color: #79747e; text-decoration: underline;">${UNSUBSCRIBE_LINK_LABEL}</a>.</p>`;
}

export function unsubscribeFooterText(preferencesUrl: string): string {
  return `Don't want these emails? ${UNSUBSCRIBE_LINK_LABEL}: ${preferencesUrl}`;
}

/** The token in a preferences or one-click URL (its last path segment or `token` parameter). */
function tokenOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get("token") ?? decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() ?? "");
  } catch {
    return null;
  }
}

/**
 * Makes sure a non-essential email links to its preferences page: when the
 * HTML (an organisation's design, say) does not carry this email's token,
 * the built-in footer line goes before `</body>`; the text part gets the
 * line when it lacks the address. Without links, the email is unchanged.
 */
export function withUnsubscribeFooter<T extends { html: string; text: string }>(email: T, links: UnsubscribeLinks | null | undefined): T {
  if (!links) return email;
  const token = tokenOf(links.preferencesUrl);
  let html = email.html;
  if (!token || !html.includes(token)) {
    const footer = unsubscribeFooterHtml(links.preferencesUrl);
    const close = html.toLowerCase().lastIndexOf("</body");
    html = close === -1 ? `${html}${footer}` : `${html.slice(0, close)}${footer}${html.slice(close)}`;
  }
  const text = email.text.includes(links.preferencesUrl) ? email.text : `${email.text.trimEnd()}\n\n${unsubscribeFooterText(links.preferencesUrl)}`;
  return { ...email, html, text };
}
