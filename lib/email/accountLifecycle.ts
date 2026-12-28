import { assertEmailAccepted, getEmailTransport } from "./transporter";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "./brand";
import { peekInstanceBranding } from "@/lib/instanceBranding";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";

/*
 * Account lifecycle emails (docs/ACCOUNT_DELETION.md): the "deletion
 * scheduled" email with its Keep my account link, the link that confirms a
 * new email address, the notice to the old address after a change, and the
 * notice to organisers that a crew member left because they deleted their
 * account, the notice to owners that what a member set up was stopped, and the one-hour link a guest without an account asks for at
 * /my-data. All essential mail (lib/email/categories.ts): no unsubscribe link.
 *
 * Builders are pure so tests can read the wording; senders never log a link.
 */

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

type BuiltEmail = { subject: string; text: string; html: string };

function layout(title: string, paragraphs: readonly string[], button?: { label: string; url: string }, smallPrint?: string): string {
  const body = paragraphs.map((line) => `<p style="font-size:16px;line-height:1.5;color:#49454f">${escapeHtml(line)}</p>`).join("");
  const action = button
    ? `<p style="text-align:center;margin:32px 0"><a href="${escapeHtml(button.url)}" style="background:#18181B;color:#fff;padding:14px 28px;border-radius:100px;text-decoration:none;font-weight:600;display:inline-block">${escapeHtml(button.label)}</a></p>`
    : "";
  const small = smallPrint ? `<p style="font-size:13px;color:#666;overflow-wrap:anywhere">${escapeHtml(smallPrint)}</p>` : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f8f9fa;margin:0;padding:20px;color:#1c1b1f"><div style="max-width:600px;margin:40px auto;background:#fff;border:1px solid #e0e0e0;border-radius:16px;overflow:hidden">${emailBrandHeader()}<div style="padding:32px"><h2 style="margin-top:0;color:#18181B;font-size:20px">${escapeHtml(title)}</h2>${body}${action}${small}</div><div style="background-color:#f4f4f2;padding:16px;text-align:center;font-size:12px;color:#79747e;border-top:1px solid #e0e0e0">${emailFooterHtml()}</div></div></body></html>`;
}

/** "Friday 8 January 2027": the scheduler runs in UTC, so the email says so. */
export function formatDeletionDate(value: Date): string {
  const date = cachedDateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(value);
  const time = cachedDateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }).format(value);
  return `${date} at ${time} UTC`;
}

/** "a•••@example.org": enough for the owner of the old address to recognise the new one. */
export function maskEmailAddress(address: string): string {
  const [local, domain] = address.split("@");
  if (!local || !domain) return "a new address";
  return `${local.slice(0, 1)}•••@${domain}`;
}

export function buildAccountDeletionScheduledEmail(params: { keepUrl: string; deleteAt: Date; startedBySupport: boolean }, accountName = peekInstanceBranding().name): BuiltEmail {
  const when = formatDeletionDate(params.deleteAt);
  const subject = `Your ${accountName} account will be deleted on ${when}`;
  const lines = [
    params.startedBySupport
      ? `The team that runs ${accountName} started deleting your account after a support request. You have been signed out everywhere.`
      : `You asked us to delete your ${accountName} account, and you have been signed out everywhere.`,
    `Your account will be deleted on ${when}. Until then nothing else changes: your registrations, tickets and organisations stay as they are, but you can't sign in.`,
    "On that date your upcoming registrations are cancelled, your past registrations are anonymised so event numbers stay correct, and your memberships, sign-in methods and security settings are deleted. This can't be undone.",
    "Changed your mind? Choose Keep my account below before that date, then sign in as usual.",
  ];
  const smallPrint = "If you did not ask for this, choose Keep my account, then change your password and check Recent security activity under Account settings → Security.";
  const text = `${subject}\n\n${lines.join("\n\n")}\n\nKeep my account:\n${params.keepUrl}\n\n${smallPrint}\n\n${emailSenderName()}`;
  return { subject, text, html: layout("Your account is scheduled for deletion", lines, { label: "Keep my account", url: params.keepUrl }, smallPrint) };
}

export function buildEmailChangeVerificationEmail(params: { confirmUrl: string }, accountName = peekInstanceBranding().name): BuiltEmail {
  const subject = `Confirm your new ${accountName} email address`;
  const lines = [
    `Someone signed in to an existing ${accountName} account asked to use this address as that account's email address, in place of its current one.`,
    "If that was you, confirm it to make this the address you sign in with and receive account email at. You need to be signed in to that account to confirm; if you are not, you are asked to sign in first.",
    "If that was not you, ignore this email and do not confirm. Nothing changes, and no account can use this address unless it is confirmed.",
  ];
  const smallPrint = "This link expires in 1 hour and works only for the account that asked for the change.";
  const text = `${subject}\n\n${lines.join("\n\n")}\n\nConfirm this address:\n${params.confirmUrl}\n\n${smallPrint}\n\n${emailSenderName()}`;
  return { subject, text, html: layout("Confirm your new email address", lines, { label: "Confirm this address", url: params.confirmUrl }, smallPrint) };
}

/** `maskedNewEmail` is already masked (maskEmailAddress) when the notice is queued: the full new address never reaches the old one. */
export function buildEmailChangedNoticeEmail(params: { maskedNewEmail: string }, accountName = peekInstanceBranding().name): BuiltEmail {
  const subject = `The email address on your ${accountName} account was changed`;
  const lines = [
    `Your ${accountName} account now uses ${params.maskedNewEmail} to sign in and for account email. This address no longer receives account email.`,
    "You were signed out everywhere and can sign in again with the new address.",
    `If you did not make this change, reply to this email or contact the people who run ${accountName} straight away.`,
  ];
  const text = `${subject}\n\n${lines.join("\n\n")}\n\n${emailSenderName()}`;
  return { subject, text, html: layout("Your email address was changed", lines) };
}

export function buildCrewRemovedNoticeEmail(params: { eventTitle: string; role: string; crewUrl: string }, accountName = peekInstanceBranding().name): BuiltEmail {
  const subject = `A crew member left ${params.eventTitle}`;
  const role = params.role.trim();
  const lines = [
    `A member of the crew for ${params.eventTitle}${role ? ` (role: ${role})` : ""} deleted their ${accountName} account, so they were removed from the crew and their crew ticket was cancelled.`,
    "Their name and contact details are no longer available. If you still need cover for their role, find someone else for it.",
  ];
  const text = `${subject}\n\n${lines.join("\n\n")}\n\nOpen the crew list:\n${params.crewUrl}\n\n${emailSenderName()}`;
  return { subject, text, html: layout("A crew member left", lines, { label: "Open the crew list", url: params.crewUrl }) };
}

export type MemberAccessNoticeParams = {
  organisationName: string;
  reason: "removed" | "left" | "role_changed" | "account_deleted";
  integrationsDisconnected: number;
  webhooksPaused: number;
  coOrganiserGrantsToReview: number;
  apiClientsKept: number;
  dashboardUrl: string;
};

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * To the owners, after a membership or role change stopped something or
 * left something to check (docs/PERMISSIONS.md, "When a member loses
 * access"). Counts only: nobody is named here; the Members page and the
 * audit log say who. A role change leaves the people in the organisation,
 * and an edit or archive of a custom role can cover several of them, so that
 * wording names neither a "former" organiser nor one person.
 */
export function buildMemberAccessNoticeEmail(params: MemberAccessNoticeParams, accountName = peekInstanceBranding().name): BuiltEmail {
  const subject = `Check what was stopped in ${params.organisationName}`;
  const roleChange = params.reason === "role_changed";
  const what = {
    removed: `A member was removed from ${params.organisationName}.`,
    left: `A member left ${params.organisationName}.`,
    role_changed: `A role change in ${params.organisationName} took permissions away from one or more members. They are still members.`,
    account_deleted: `A member of ${params.organisationName} deleted their ${accountName} account.`,
  }[params.reason];
  const lines = [`${what} To keep guests' details from going on being sent outside the organisation, ${accountName} stopped some of what had been set up there. This is what was stopped, and what is left for you to check:`];
  if (params.integrationsDisconnected > 0) {
    const one = params.integrationsDisconnected === 1;
    lines.push(
      `${counted(params.integrationsDisconnected, "connected integration account was", "connected integration accounts were")} disconnected, and the syncs using ${one ? "it" : "them"} stopped. What was already copied stays in the outside service. To keep syncing, connect an account again under Settings → Integrations.`,
    );
  }
  if (params.webhooksPaused > 0) {
    const one = params.webhooksPaused === 1;
    lines.push(
      `${counted(params.webhooksPaused, "webhook was", "webhooks were")} paused. Check where ${one ? "it sends" : "they send"} under Settings → Webhooks, then turn ${one ? "it" : "them"} back on or delete ${one ? "it" : "them"}.`,
    );
  }
  if (params.coOrganiserGrantsToReview > 0) {
    const one = params.coOrganiserGrantsToReview === 1;
    lines.push(
      `${counted(params.coOrganiserGrantsToReview, "co-organiser invited by", "co-organisers invited by")} ${roleChange ? "those members" : "that member"} still ${one ? "has" : "have"} access to your events. Nothing was removed: review ${one ? "it" : "them"} on the Members page and keep or remove each one.`,
    );
  }
  if (params.apiClientsKept > 0) {
    const one = params.apiClientsKept === 1;
    lines.push(
      `${counted(params.apiClientsKept, "API client created by", "API clients created by")} ${roleChange ? "those members" : "that member"} ${one ? "is" : "are"} still active. API clients belong to the organisation and keep working; if a copy of a credential may be held elsewhere, rotate it under Settings → API.`,
    );
  }
  const text = `${subject}\n\n${lines.join("\n\n")}\n\nOpen ${params.organisationName}:\n${params.dashboardUrl}\n\n${emailSenderName()}`;
  return { subject, text, html: layout("Check what was stopped", lines, { label: "Open the dashboard", url: params.dashboardUrl }) };
}

/**
 * The link a guest asked for at /my-data (docs/ACCOUNT_DELETION.md#guests-without-an-account).
 * Anyone can type any address on that form, so the email says what the link
 * does and that ignoring it changes nothing.
 */
export function buildGuestDataLinkEmail(params: { linkUrl: string; expiresAt: Date }, accountName = peekInstanceBranding().name): BuiltEmail {
  const subject = `Your registrations on ${accountName}`;
  const lines = [
    `Someone asked to see the event registrations made with this email address on ${accountName} without an account. Open the link below to see them.`,
    "From that page you can cancel registrations for events that haven't happened yet, and remove your name, email address and answers from registrations for events that have ended.",
  ];
  const smallPrint = `This link works for one hour, until ${formatDeletionDate(params.expiresAt)}. Anyone with it can change these registrations, so don't forward it. If you didn't ask for this, ignore this email: nothing changes.`;
  const text = `${subject}\n\n${lines.join("\n\n")}\n\nSee your registrations:\n${params.linkUrl}\n\n${smallPrint}\n\n${emailSenderName()}`;
  return { subject, text, html: layout("Your registrations", lines, { label: "See your registrations", url: params.linkUrl }, smallPrint) };
}

async function send(to: string, built: BuiltEmail, messageId: string | undefined, mockLabel: string) {
  const { transporter, from } = await getEmailTransport();
  if (!transporter) {
    // Never print a link or an address, even in development logs.
    console.log(`[EMAIL MOCK] ${mockLabel} queued`);
    return;
  }
  const result = await transporter.sendMail({ messageId, from, to, subject: built.subject, text: built.text, html: built.html });
  assertEmailAccepted(result);
}

export function sendAccountDeletionScheduledEmail(params: { to: string; keepUrl: string; deleteAt: Date; startedBySupport: boolean; messageId?: string }) {
  return send(params.to, buildAccountDeletionScheduledEmail(params), params.messageId, "account deletion notice");
}

export function sendEmailChangeVerificationEmail(params: { to: string; confirmUrl: string; messageId?: string }) {
  return send(params.to, buildEmailChangeVerificationEmail(params), params.messageId, "email change confirmation");
}

export function sendEmailChangedNoticeEmail(params: { to: string; maskedNewEmail: string; messageId?: string }) {
  return send(params.to, buildEmailChangedNoticeEmail(params), params.messageId, "email changed notice");
}

export function sendCrewRemovedNoticeEmail(params: { to: string; eventTitle: string; role: string; crewUrl: string; messageId?: string }) {
  return send(params.to, buildCrewRemovedNoticeEmail(params), params.messageId, "crew removal notice");
}

export function sendMemberAccessNoticeEmail(params: MemberAccessNoticeParams & { to: string; messageId?: string }) {
  return send(params.to, buildMemberAccessNoticeEmail(params), params.messageId, "member access notice");
}

export function sendGuestDataLinkEmail(params: { to: string; linkUrl: string; expiresAt: Date; messageId?: string }) {
  return send(params.to, buildGuestDataLinkEmail(params), params.messageId, "guest data link");
}
