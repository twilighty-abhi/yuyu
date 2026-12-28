import PostalMime from "postal-mime";
import { canonicalEnhancedStatus, classifyEnhancedStatus, type BounceKind } from "@/lib/email/bounceClassification";

/*
 * Reading one message from the bounce mailbox (docs/EMAIL_BOUNCES.md,
 * source 2). Pure: no I/O and no server-only imports, so it can be tested
 * against sample reports. The message is untrusted input from anyone who can
 * send mail to the mailbox, so parsing is bounded and nothing in it is
 * stored, logged or shown: the caller gets the facts it needs and the message
 * is dropped.
 *
 * - A delivery status notification (RFC 3464, `multipart/report;
 *   report-type=delivery-status`) gives, per recipient, the Action, the
 *   Status (an RFC 3463 enhanced code) and the Final-Recipient and
 *   Original-Recipient addresses. Only `Action: failed` with a mailbox code
 *   counts, by the same rules as an SMTP refusal
 *   (lib/email/bounceClassification.ts): `delayed` is a warning, the server
 *   is still trying.
 * - A complaint report (ARF, RFC 5965, `report-type=feedback-report`) counts
 *   only with `Feedback-Type: abuse`.
 * - Both also give the addresses that can carry the VERP envelope sender
 *   (lib/email/verp.ts): the report's own recipients (To, Delivered-To,
 *   X-Original-To, Envelope-To, X-Envelope-To), the ARF Original-Mail-From
 *   field and the Return-Path of the returned message or headers. The caller
 *   checks each against the bounce address and its mac; nothing here trusts
 *   them.
 */

const REPORT_PARSE_LIMITS = {
  maxNestingDepth: 16,
  maxHeadersSize: 256 * 1024,
  maxPartCount: 64,
  maxRfc822NestingDepth: 1,
} as const;

/** At most this many recipients of one DSN and addresses of one report are read. */
const MAX_RECIPIENTS = 20;
const MAX_ADDRESSES = 40;
const MAX_FIELD_LENGTH = 512;

const ENVELOPE_HEADERS = new Set(["to", "delivered-to", "x-original-to", "envelope-to", "x-envelope-to"]);
const DELIVERY_STATUS_TYPES = new Set(["message/delivery-status", "message/global-delivery-status"]);
const FEEDBACK_REPORT_TYPES = new Set(["message/feedback-report"]);
const RETURNED_MESSAGE_TYPES = new Set(["message/rfc822", "text/rfc822-headers", "message/global", "message/global-headers"]);

export type DsnRecipient = {
  /** Lower case: failed, delayed, delivered, relayed or expanded. */
  action: string;
  /** The canonical enhanced status code, or null when missing or malformed. */
  status: string | null;
  /** Lower-case addresses with the address type removed, or null. */
  finalRecipient: string | null;
  originalRecipient: string | null;
  /** Whether the group had a Final-Recipient field at all (even one that is not an email address). */
  hasFinalRecipient: boolean;
};

export type BounceReport =
  | { kind: "dsn"; recipients: DsnRecipient[]; envelopeAddresses: string[] }
  | { kind: "arf"; feedbackType: string; envelopeAddresses: string[] }
  | { kind: "other"; envelopeAddresses: string[] };

type FieldGroup = Map<string, string>;

/**
 * Header-style field groups separated by blank lines (the body of a
 * message/delivery-status or message/feedback-report part, RFC 3464 section
 * 2.1). Folded lines are joined; the first value of each field wins.
 */
export function parseFieldGroups(text: string): FieldGroup[] {
  const groups: FieldGroup[] = [];
  let current: FieldGroup = new Map();
  let lastName: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.trim() === "") {
      if (current.size > 0) groups.push(current);
      current = new Map();
      lastName = null;
      continue;
    }
    if (/^[ \t]/.test(rawLine)) {
      if (lastName && current.has(lastName)) current.set(lastName, `${current.get(lastName)} ${rawLine.trim()}`.slice(0, MAX_FIELD_LENGTH));
      continue;
    }
    const colon = rawLine.indexOf(":");
    if (colon <= 0) {
      lastName = null;
      continue;
    }
    const name = rawLine.slice(0, colon).trim().toLowerCase();
    lastName = name;
    if (!current.has(name)) current.set(name, rawLine.slice(colon + 1).trim().slice(0, MAX_FIELD_LENGTH));
  }
  if (current.size > 0) groups.push(current);
  return groups;
}

/** The header section of a returned message or headers part (everything before the first blank line). */
function headerSection(text: string): FieldGroup {
  const end = text.search(/\r?\n\r?\n/);
  return parseFieldGroups(end === -1 ? text : text.slice(0, end))[0] ?? new Map();
}

/** `rfc822; user@example.com` → `user@example.com` (lower case); null when it is not an rfc822 address. */
function typedAddress(value: string | undefined): string | null {
  if (!value) return null;
  const semicolon = value.indexOf(";");
  const type = semicolon === -1 ? "rfc822" : value.slice(0, semicolon).trim().toLowerCase();
  if (type !== "rfc822" && type !== "utf-8") return null;
  const address = (semicolon === -1 ? value : value.slice(semicolon + 1)).trim().replace(/^<|>$/g, "").toLowerCase();
  return address.includes("@") && address.length <= 320 ? address : null;
}

/**
 * Only the start of a header value is searched for addresses, and only the
 * first few envelope headers of a message are read: a real report has one or
 * two, each far shorter. Together these bound the work for one message.
 */
const MAX_HEADER_ADDRESS_TEXT = 2 * MAX_FIELD_LENGTH;
const MAX_ENVELOPE_HEADERS = 8;

/** The bare addresses in a header value (`a <b@c>, d@e`), lower case; at most `limit` of them. */
function headerAddresses(value: string, limit: number = MAX_ADDRESSES): string[] {
  const found: string[] = [];
  if (limit <= 0) return found;
  for (const match of value.slice(0, MAX_HEADER_ADDRESS_TEXT).matchAll(/<([^<>\s]+@[^<>\s]+)>|([^\s<>,;"]+@[^\s<>,;"]+)/g)) {
    found.push((match[1] ?? match[2]!).toLowerCase());
    if (found.length >= limit) break;
  }
  return found;
}

function decodeText(content: ArrayBuffer | Uint8Array | string): string {
  if (typeof content === "string") return content;
  return new TextDecoder("utf-8", { fatal: false }).decode(content instanceof Uint8Array ? content : new Uint8Array(content));
}

function dsnRecipients(text: string): DsnRecipient[] {
  // The first group is about the whole message; each later one is a recipient.
  const groups = parseFieldGroups(text).slice(1, 1 + MAX_RECIPIENTS);
  return groups
    .filter((group) => group.has("action"))
    .map((group) => {
      const statusToken = group.get("status")?.split(/[\s(]/)[0] ?? "";
      return {
        action: group.get("action")!.split(/[\s(;]/)[0]!.toLowerCase(),
        status: canonicalEnhancedStatus(statusToken),
        finalRecipient: typedAddress(group.get("final-recipient")),
        originalRecipient: typedAddress(group.get("original-recipient")),
        hasFinalRecipient: group.has("final-recipient"),
      };
    });
}

/**
 * Parses one message from the bounce mailbox. Never throws: a message that
 * cannot be parsed is `other` with no addresses.
 */
export async function parseBounceReport(raw: ArrayBuffer | Uint8Array | string): Promise<BounceReport> {
  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    email = await PostalMime.parse(raw, { ...REPORT_PARSE_LIMITS, attachmentEncoding: "arraybuffer" });
  } catch {
    return { kind: "other", envelopeAddresses: [] };
  }
  const addresses = new Set<string>();
  const addAll = (values: string[]) => {
    for (const value of values) if (addresses.size < MAX_ADDRESSES) addresses.add(value);
  };
  let envelopeHeaders = 0;
  for (const header of email.headers) {
    if (!ENVELOPE_HEADERS.has(header.key)) continue;
    if (addresses.size >= MAX_ADDRESSES || envelopeHeaders >= MAX_ENVELOPE_HEADERS) break;
    envelopeHeaders += 1;
    addAll(headerAddresses(header.value, MAX_ADDRESSES - addresses.size));
  }

  let recipients: DsnRecipient[] | null = null;
  let feedbackType: string | null = null;
  for (const part of email.attachments) {
    const type = part.mimeType.toLowerCase();
    if (DELIVERY_STATUS_TYPES.has(type) && recipients === null) {
      recipients = dsnRecipients(decodeText(part.content));
    } else if (FEEDBACK_REPORT_TYPES.has(type) && feedbackType === null) {
      const report = parseFieldGroups(decodeText(part.content))[0] ?? new Map<string, string>();
      feedbackType = (report.get("feedback-type") ?? "").split(/[\s;]/)[0]!.toLowerCase();
      const originalMailFrom = report.get("original-mail-from");
      if (originalMailFrom) addAll(headerAddresses(originalMailFrom.includes("@") && !originalMailFrom.includes("<") ? `<${originalMailFrom}>` : originalMailFrom));
    } else if (RETURNED_MESSAGE_TYPES.has(type)) {
      const returnPath = headerSection(decodeText(part.content)).get("return-path");
      if (returnPath) addAll(headerAddresses(returnPath));
    }
  }
  const envelopeAddresses = [...addresses];
  if (feedbackType !== null) return { kind: "arf", feedbackType, envelopeAddresses };
  if (recipients !== null) return { kind: "dsn", recipients, envelopeAddresses };
  return { kind: "other", envelopeAddresses };
}

/** One failed recipient group of a DSN. */
export type BounceFailure = {
  kind: BounceKind;
  status: string;
  /**
   * The mailbox this failure is about: the Final-Recipient, or the
   * Original-Recipient only when the group has no Final-Recipient field.
   * Null when neither is an email address. In an alias or forwarding
   * expansion the Final-Recipient is the mailbox that failed and the
   * Original-Recipient the address Yuyu sent to, so the failure is about the
   * former, never the latter.
   */
  address: string | null;
};

export type ReportOutcome =
  | { type: "bounce"; failures: BounceFailure[] }
  | { type: "complaint" }
  | null;

/**
 * What a report means for the message it is about: the DSN's failed
 * recipient groups (for the caller to match against the message's
 * recipient, see `bounceVerdictFor`), a complaint, or nothing. Yuyu sends one
 * recipient per message, so more than one group is a forwarding or alias
 * expansion.
 */
export function reportOutcome(report: BounceReport): ReportOutcome {
  if (report.kind === "arf") return report.feedbackType === "abuse" ? { type: "complaint" } : null;
  if (report.kind !== "dsn") return null;
  const failures: BounceFailure[] = [];
  for (const recipient of report.recipients) {
    if (recipient.action !== "failed" || !recipient.status) continue;
    const kind = classifyEnhancedStatus(recipient.status);
    if (!kind) continue;
    const address = recipient.hasFinalRecipient ? recipient.finalRecipient : recipient.originalRecipient;
    failures.push({ kind, status: recipient.status, address });
  }
  return failures.length > 0 ? { type: "bounce", failures } : null;
}

/**
 * The verdict for the message's recipient: the hardest of the failures
 * whose mailbox is the recipient (`isRecipient`), ignoring failures about
 * any other mailbox. Null when no failure is about the recipient.
 */
export function bounceVerdictFor(failures: BounceFailure[], isRecipient: (address: string) => boolean): { kind: BounceKind; status: string } | null {
  let verdict: { kind: BounceKind; status: string } | null = null;
  for (const failure of failures) {
    if (!failure.address || !isRecipient(failure.address)) continue;
    if (!verdict || (verdict.kind === "soft" && failure.kind === "hard")) verdict = { kind: failure.kind, status: failure.status };
  }
  return verdict;
}
