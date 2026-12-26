/*
 * Classifying an SMTP rejection at send time (docs/EMAIL_BOUNCES.md, roadmap
 * 1.3 source 1). Pure: no I/O, no server-only imports, so the rules can be
 * unit-tested against the error shapes Nodemailer produces.
 *
 * Only a rejection that is about this recipient's mailbox counts. The
 * decision rests on the RFC 3463 enhanced status code at the start of the
 * server's reply (`550 5.1.1 ...`), never on the reply's wording, and only on
 * a reply to the envelope recipient (`RCPT TO`) or to the message itself
 * (`DATA`; Yuyu sends one recipient per message, so a per-message rejection
 * is that recipient's). Anything else (policy and spam refusals such as
 * 5.7.x, relay or sender problems, a reply without an enhanced code, a
 * connection or login failure) is not a bounce: the outbox handles it as
 * before.
 *
 * - Hard: the mailbox does not exist or is disabled (5.1.1, 5.1.2, 5.1.3,
 *   5.1.6, 5.1.10, 5.2.1). Permanent; the address is suppressed.
 * - Soft: the mailbox is full (4.2.2 or 5.2.2) or is temporarily not taking
 *   mail (4.2.1). Temporary; three in seven days suppress the address for
 *   seven days.
 */

export type BounceKind = "hard" | "soft";

export type SmtpBounce = {
  kind: BounceKind;
  /** The enhanced status code, for example "5.1.1". Never the reply text (it may name the address). */
  status: string;
};

/** Mailbox-specific permanent codes: subject.detail under class 5. */
const HARD_DETAILS = new Set(["1.1", "1.2", "1.3", "1.6", "1.10", "2.1"]);
/** Mailbox-specific temporary codes: class.subject.detail. */
const SOFT_STATUSES = new Set(["4.2.1", "4.2.2", "5.2.2"]);
/** Replies that are about one recipient (Nodemailer's `command` on the error). */
const RECIPIENT_COMMANDS = new Set(["RCPT TO", "DATA"]);
/** Basic code, separator, enhanced code (class.subject.detail, RFC 3463 sizes). */
const REPLY_STATUS = /^([245])\d\d[ -]([245])\.(\d{1,3})\.(\d{1,3})(?![\d.])/;

function statusOf(response: unknown): { basicClass: string; status: string; detail: string } | null {
  if (typeof response !== "string") return null;
  const match = REPLY_STATUS.exec(response.trimStart());
  if (!match) return null;
  const [, basicClass, enhancedClass, subject, detail] = match;
  // The enhanced class must agree with the basic reply (RFC 3463 section 2).
  if (basicClass !== enhancedClass) return null;
  const subjectNumber = String(Number(subject));
  const detailNumber = String(Number(detail));
  return { basicClass: basicClass!, status: `${enhancedClass}.${subjectNumber}.${detailNumber}`, detail: `${subjectNumber}.${detailNumber}` };
}

/** The reply to the single recipient: the error's own reply, else its first recorded recipient rejection. */
function recipientReply(error: Record<string, unknown>): { response: unknown; command: unknown } {
  const rejected = Array.isArray(error.rejectedErrors) ? error.rejectedErrors[0] : undefined;
  if (rejected && typeof rejected === "object") {
    const first = rejected as Record<string, unknown>;
    if (typeof first.response === "string") return { response: first.response, command: first.command ?? error.command };
  }
  return { response: error.response, command: error.command };
}

/** An RFC 3463 enhanced status code on its own ("5.1.1"; class.subject.detail, RFC 3463 sizes), as a DSN's Status field or a provider report carries it. */
const ENHANCED_STATUS = /^([245])\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Classifies an enhanced status code by the same rules as an SMTP refusal:
 * hard for a missing or disabled mailbox (class 5 only), soft for a full or
 * temporarily unavailable one, null for everything else (policy, spam,
 * routing, success). Used for the Status field of a delivery status
 * notification (RFC 3464), lib/email/bounceReports.ts.
 */
export function classifyEnhancedStatus(value: string): BounceKind | null {
  return classifyEnhancedStatusCode(value)?.kind ?? null;
}

/** The canonical form of an enhanced status code ("5.01.001" becomes "5.1.1"), or null when it is not one. */
export function canonicalEnhancedStatus(value: string): string | null {
  const match = ENHANCED_STATUS.exec(value.trim());
  if (!match) return null;
  return `${match[1]}.${Number(match[2])}.${Number(match[3])}`;
}

/**
 * Whether an error thrown while sending one message is a bounce for its
 * recipient, and which kind. Null for everything else.
 */
export function classifySmtpRejection(error: unknown): SmtpBounce | null {
  if (!error || typeof error !== "object") return null;
  const { response, command } = recipientReply(error as Record<string, unknown>);
  if (typeof command !== "string" || !RECIPIENT_COMMANDS.has(command)) return null;
  const parsed = statusOf(response);
  if (!parsed) return null;
  if (SOFT_STATUSES.has(parsed.status)) return { kind: "soft", status: parsed.status };
  if (parsed.basicClass === "5" && HARD_DETAILS.has(parsed.detail)) return { kind: "hard", status: parsed.status };
  return null;
}

/** The outbox's `lastError` for a hard bounce: the status only, never the reply text. */
export const HARD_BOUNCE_LAST_ERROR_PREFIX = "Hard bounce";

export function hardBounceLastError(status: string): string {
  return `${HARD_BOUNCE_LAST_ERROR_PREFIX} (${status})`;
}

/**
 * Classifies an RFC 3463 enhanced status code reported on its own, as email
 * providers report bounces (docs/EMAIL_BOUNCES.md, "Provider webhooks"), by
 * the same table as a refusal at send time: hard for the mailbox-specific
 * permanent codes, soft for mailbox full or temporarily not taking mail,
 * null for everything else (policy, spam, or a malformed value).
 */
export function classifyEnhancedStatusCode(value: unknown): SmtpBounce | null {
  if (typeof value !== "string") return null;
  const match = ENHANCED_STATUS.exec(value.trim());
  if (!match) return null;
  const [, statusClass, subject, detail] = match;
  const detailKey = `${Number(subject)}.${Number(detail)}`;
  const status = `${statusClass}.${detailKey}`;
  if (SOFT_STATUSES.has(status)) return { kind: "soft", status };
  if (statusClass === "5" && HARD_DETAILS.has(detailKey)) return { kind: "hard", status };
  return null;
}
