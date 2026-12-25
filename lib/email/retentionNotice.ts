import { assertEmailAccepted, getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";

/**
 * The owners' notice before a retention policy removes guests' personal
 * details (docs/RETENTION.md). One email per owner per organisation per daily
 * run, listing every event, event group or series date that newly comes
 * within RETENTION_NOTICE_DAYS of a removal. Holds event titles, dates and
 * a link to the organisation's settings: no guest data, token or secret.
 */

export const RETENTION_NOTICE_OUTBOX_KIND = "retention-notice";
/** Most items one email lists; the rest are counted. */
export const RETENTION_NOTICE_MAX_ITEMS = 50;

export type RetentionNoticeItem = {
  /** The event, group or series title (organiser content). */
  title: string;
  /** The date shown, already formatted in the event's time zone ("3 Jun 2027"). */
  date: string;
  /** What goes first, e.g. "Registration answers". */
  what: string;
};

export type RetentionNoticePayload = {
  to: string;
  userId: string;
  organisationId: string;
  /** The notice this email announces (`RetentionState.noticeBatch`): it counts as delivered, and is sent only while current. */
  noticeBatch: string;
  items: RetentionNoticeItem[];
  /** Items beyond RETENTION_NOTICE_MAX_ITEMS. */
  more: number;
};

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

function baseUrl() {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

export function asRetentionNoticePayload(value: unknown): RetentionNoticePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isText(payload.to, 320) || !isText(payload.userId, 64) || !isText(payload.organisationId, 64) || !isText(payload.noticeBatch, 64)) return null;
  if (!Array.isArray(payload.items) || payload.items.length === 0 || payload.items.length > RETENTION_NOTICE_MAX_ITEMS) return null;
  const items: RetentionNoticeItem[] = [];
  for (const item of payload.items) {
    if (!item || typeof item !== "object") return null;
    const { title, date, what } = item as Record<string, unknown>;
    if (!isText(title, 300) || !isText(date, 40) || !isText(what, 80)) return null;
    items.push({ title, date, what });
  }
  const more = typeof payload.more === "number" && Number.isInteger(payload.more) && payload.more >= 0 ? payload.more : 0;
  return { to: payload.to, userId: payload.userId, organisationId: payload.organisationId, noticeBatch: payload.noticeBatch, items, more };
}

export function buildRetentionNoticeEmail(params: { organisationName: string; organisationSlug: string; items: RetentionNoticeItem[]; more: number }) {
  const settingsUrl = `${baseUrl()}/dashboard/${encodeURIComponent(params.organisationSlug)}/settings#retention`;
  const subject = `Guests' personal details will be removed from ${params.organisationName} events`;
  const intro = `${params.organisationName} has a retention policy, so Yuyu will remove guests' personal details from these events. Names and email addresses are replaced, answers are deleted and certificates stop working; counts, check-ins and analytics stay.`;
  const after = "Download anything you still need before then. To keep the details longer, change the retention policy in your organisation's settings before that date; a change starts a new 14-day notice.";
  const lines = params.items.map((item) => `${item.title}: ${item.what.toLowerCase()} from ${item.date}`);
  const moreLine = params.more > 0 ? `And ${params.more} more.` : null;
  const text = [subject, "", intro, "", ...lines.map((line) => `- ${line}`), ...(moreLine ? [moreLine] : []), "", after, "", `Retention settings: ${settingsUrl}`, "", emailSenderName()].join("\n");
  const list = params.items
    .map((item) => `<li style="margin:0 0 8px"><strong>${escapeHtml(item.title)}</strong>: ${escapeHtml(item.what.toLowerCase())} from ${escapeHtml(item.date)}</li>`)
    .join("");
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px"><h2 style="margin-top:0;color:#18181B;font-size:20px">Guests' personal details will be removed</h2><p style="font-size:16px;line-height:1.5;color:#49454f">${escapeHtml(intro)}</p><ul style="font-size:16px;line-height:1.5;color:#49454f;padding-left:20px">${list}</ul>${moreLine ? `<p style="font-size:16px;line-height:1.5;color:#49454f">${escapeHtml(moreLine)}</p>` : ""}<p style="font-size:16px;line-height:1.5;color:#49454f">${escapeHtml(after)}</p><p style="margin:24px 0 0"><a href="${escapeHtml(settingsUrl)}" style="display:inline-block;background:#18181B;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600">Open retention settings</a></p></div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
  return { subject, text, html };
}

export async function sendRetentionNoticeEmail(params: { to: string; organisationName: string; organisationSlug: string; items: RetentionNoticeItem[]; more: number; messageId?: string }): Promise<void> {
  const { transporter, from } = await getEmailTransport();
  const { subject, text, html } = buildRetentionNoticeEmail(params);
  if (!transporter) {
    // No addresses or titles in development and CI logs.
    console.log("[EMAIL MOCK] retention notice queued");
    return;
  }
  const result = await transporter.sendMail({ messageId: params.messageId, from, to: params.to, subject, text, html });
  assertEmailAccepted(result);
}
