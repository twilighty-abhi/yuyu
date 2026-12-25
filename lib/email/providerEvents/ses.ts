import crypto from "node:crypto";
import { MESSAGE_REFERENCE_HEADER, SES_EMPTY_PART, SES_REFERENCE_TAGS } from "@/lib/email/messageReferenceShape";
import { asRecord, bounceKind, headerValue, MAX_REPORTS_PER_REQUEST, pushReport, SIGNATURE_MAX_AGE_MS, SIGNATURE_MAX_SKEW_MS, type ProviderReport } from "./shared";

/*
 * Amazon SES notifications delivered by Amazon SNS to an HTTPS subscription
 * (docs/EMAIL_BOUNCES.md). SNS signs every message with an RSA key whose
 * certificate it serves from `SigningCertURL`; the check follows AWS's
 * documented procedure:
 *
 * - `TopicArn` must be the topic the super-admin saved.
 * - `SigningCertURL` must be https on `sns.<region>.amazonaws.com` (or the
 *   `.com.cn` partition) with the topic's own region, and a
 *   `/SimpleNotificationService-<hex>.pem` path. Nothing else is fetched,
 *   so the URL cannot point the server anywhere else.
 * - The certificate is fetched over verified TLS (no redirects, size and
 *   time capped), must be currently valid, and is cached for a day.
 * - The signature (SignatureVersion 1: SHA1withRSA, 2: SHA256withRSA) is
 *   checked over the canonical string of the message's fields.
 * - The message's `Timestamp` must be within a day.
 *
 * A verified SubscriptionConfirmation is confirmed by fetching its
 * `SubscribeURL`, which must be on the same SNS host. This module does the
 * checking and parsing; the fetches go through an injected function.
 */

export type SnsMessage = {
  Type: "Notification" | "SubscriptionConfirmation" | "UnsubscribeConfirmation";
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: "1" | "2";
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
};

const TOPIC_ARN = /^arn:aws(?:-cn|-us-gov)?:sns:([a-z0-9-]{1,32}):\d{12}:[A-Za-z0-9_-]{1,256}$/;
const SNS_HOST = /^sns\.([a-z0-9-]{1,32})\.amazonaws\.com(?:\.cn)?$/;
const CERT_PATH = /^\/SimpleNotificationService-[0-9a-f]{1,64}\.pem$/;

/** Whether a value is a standard SNS topic ARN (the setting's shape). */
export function isSnsTopicArn(value: string): boolean {
  return TOPIC_ARN.test(value);
}

function stringField(record: Record<string, unknown>, name: string, max: number): string | undefined {
  const value = record[name];
  return typeof value === "string" && value.length <= max ? value : undefined;
}

/** The SNS envelope of a request body, when it has the fields SNS always sends. */
export function parseSnsMessage(body: unknown): SnsMessage | null {
  const record = asRecord(body);
  if (!record) return null;
  const type = record.Type;
  if (type !== "Notification" && type !== "SubscriptionConfirmation" && type !== "UnsubscribeConfirmation") return null;
  const version = record.SignatureVersion;
  if (version !== "1" && version !== "2") return null;
  const message: SnsMessage = {
    Type: type,
    MessageId: stringField(record, "MessageId", 256) ?? "",
    TopicArn: stringField(record, "TopicArn", 512) ?? "",
    Message: stringField(record, "Message", 1_000_000) ?? "",
    Timestamp: stringField(record, "Timestamp", 64) ?? "",
    SignatureVersion: version,
    Signature: stringField(record, "Signature", 4096) ?? "",
    SigningCertURL: stringField(record, "SigningCertURL", 1024) ?? "",
    Subject: stringField(record, "Subject", 1024),
    SubscribeURL: stringField(record, "SubscribeURL", 2048),
    Token: stringField(record, "Token", 2048),
  };
  if (!message.MessageId || !message.TopicArn || !message.Timestamp || !message.Signature || !message.SigningCertURL) return null;
  if (type !== "Notification" && (!message.SubscribeURL || !message.Token)) return null;
  return message;
}

/** The SNS host for a URL when it is https on the topic's own regional SNS endpoint; null otherwise. */
function snsHostFor(url: string, topicArn: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = SNS_HOST.exec(parsed.hostname);
  const topic = TOPIC_ARN.exec(topicArn);
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password || !host || !topic || host[1] !== topic[1]) return null;
  return parsed;
}

/** The signing certificate URL, when it may be fetched. */
export function signingCertUrl(message: SnsMessage): string | null {
  const url = snsHostFor(message.SigningCertURL, message.TopicArn);
  return url && CERT_PATH.test(url.pathname) && !url.search && !url.hash ? url.toString() : null;
}

/** The subscription confirmation URL, when it may be fetched (same regional SNS host, the ConfirmSubscription action). */
export function subscribeUrl(message: SnsMessage): string | null {
  if (!message.SubscribeURL) return null;
  const url = snsHostFor(message.SubscribeURL, message.TopicArn);
  return url && url.pathname === "/" && url.searchParams.get("Action") === "ConfirmSubscription" && url.searchParams.get("TopicArn") === message.TopicArn ? url.toString() : null;
}

/** The canonical string SNS signs, for this message type. */
export function snsStringToSign(message: SnsMessage): string {
  const fields: Array<keyof SnsMessage> = message.Type === "Notification"
    ? ["Message", "MessageId", ...(message.Subject !== undefined ? (["Subject"] as const) : []), "Timestamp", "TopicArn", "Type"]
    : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  return fields.map((field) => `${field}\n${message[field] ?? ""}\n`).join("");
}

/**
 * Checks everything but the fetch: topic, timestamp, certificate validity
 * and signature. `certificatePem` is what `signingCertUrl` served.
 */
export function verifySnsSignature(message: SnsMessage, topicArn: string, certificatePem: string, now: Date): boolean {
  if (message.TopicArn !== topicArn) return false;
  const sent = Date.parse(message.Timestamp);
  if (!Number.isFinite(sent) || now.getTime() - sent > SIGNATURE_MAX_AGE_MS || sent - now.getTime() > SIGNATURE_MAX_SKEW_MS) return false;
  try {
    const certificate = new crypto.X509Certificate(certificatePem);
    if (Date.parse(certificate.validFrom) > now.getTime() || Date.parse(certificate.validTo) < now.getTime()) return false;
    const verifier = crypto.createVerify(message.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1");
    verifier.update(snsStringToSign(message), "utf8");
    return verifier.verify(certificate.publicKey, message.Signature, "base64");
  } catch {
    return false;
  }
}

/**
 * The dotted reference put back together from its SES tags (one per part,
 * `-` for an empty part; messageReferenceShape.ts), or undefined when any
 * part is missing. SES returns each tag as a list of strings.
 */
export function sesTagReference(tags: Record<string, unknown> | null): string | undefined {
  if (!tags) return undefined;
  const parts: string[] = [];
  for (const name of SES_REFERENCE_TAGS) {
    const raw = tags[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string" || value === "" || value.length > 256) return undefined;
    parts.push(value === SES_EMPTY_PART ? "" : value);
  }
  return parts.join(".");
}

const PERMANENT_MAILBOX_SUBTYPES = new Set(["General", "NoEmail", "Suppressed", "OnAccountSuppressionList"]);

/**
 * Reports in one SES notification (the SNS `Message`, parsed): identity
 * notifications (`notificationType`) and configuration-set event publishing
 * (`eventType`) alike. A bounce recipient's `status` code decides when
 * present; otherwise a Permanent bounce of a mailbox subtype is hard and a
 * Transient MailboxFull soft. A complaint counts unless its feedback type
 * is `not-spam`. The reference comes back in `mail.tags`, one tag per part
 * (event publishing), or the original headers (when "include original
 * headers" is on).
 */
export function parseSesNotification(notification: unknown): ProviderReport[] {
  const record = asRecord(notification);
  if (!record) return [];
  const type = record.notificationType ?? record.eventType;
  const mail = asRecord(record.mail);
  const tags = asRecord(mail?.tags);
  const reference = sesTagReference(tags) ?? headerValue(mail?.headers, MESSAGE_REFERENCE_HEADER);
  const reports: ProviderReport[] = [];
  if (type === "Bounce") {
    const bounce = asRecord(record.bounce);
    const recipients = Array.isArray(bounce?.bouncedRecipients) ? bounce.bouncedRecipients.slice(0, MAX_REPORTS_PER_REQUEST) : [];
    const fallback = bounce?.bounceType === "Permanent" && PERMANENT_MAILBOX_SUBTYPES.has(String(bounce.bounceSubType))
      ? "hard"
      : bounce?.bounceType === "Transient" && bounce.bounceSubType === "MailboxFull" ? "soft" : null;
    if (bounce?.bounceType !== "Permanent" && bounce?.bounceType !== "Transient") return [];
    for (const item of recipients) {
      const recipient = asRecord(item);
      pushReport(reports, bounceKind(recipient?.status, fallback), recipient?.emailAddress, reference);
    }
  } else if (type === "Complaint") {
    const complaint = asRecord(record.complaint);
    if (complaint?.complaintFeedbackType === "not-spam" || complaint?.complaintSubType === "OnAccountSuppressionList") return [];
    const recipients = Array.isArray(complaint?.complainedRecipients) ? complaint.complainedRecipients.slice(0, MAX_REPORTS_PER_REQUEST) : [];
    for (const item of recipients) pushReport(reports, "complaint", asRecord(item)?.emailAddress, reference);
  }
  return reports;
}
