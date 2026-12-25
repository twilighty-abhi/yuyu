/*
 * Names and sizes of the signed message reference (lib/email/messageReference.ts),
 * shared with the pure provider parsers (lib/email/providerEvents/*).
 */

/** Three ids of at most 64 characters, a 22-character MAC and the separators. */
export const MESSAGE_REFERENCE_MAX_LENGTH = 64 * 3 + 22 + 3;

export const MESSAGE_REFERENCE_HEADER = "X-Yuyu-Ref";

/** Postmark limits a metadata value to 80 characters, so the reference goes in two fields. */
export const POSTMARK_REFERENCE_FIELDS = ["yuyu-ref-a", "yuyu-ref-b"] as const;
export const POSTMARK_VALUE_LIMIT = 80;

/** The name the reference has in SendGrid unique args, Mailgun variables and SES tags. */
export const PROVIDER_REFERENCE_NAME = "yuyu_ref";
