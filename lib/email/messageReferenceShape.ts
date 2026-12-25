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

/** The name the reference has in SendGrid unique args and Mailgun variables. */
export const PROVIDER_REFERENCE_NAME = "yuyu_ref";

/**
 * Amazon SES message tags allow only ASCII letters, digits, `_` and `-` in
 * names and values (at most 256 characters), so the dotted reference cannot
 * be one tag. It goes as one tag per part, with `-` for an empty part (no
 * organisation or broadcast), and is put back together when SES returns
 * `mail.tags`. A real id is never `-`; if one were, its MAC would not verify.
 */
export const SES_REFERENCE_TAGS = ["yuyu_ref_m", "yuyu_ref_o", "yuyu_ref_b", "yuyu_ref_s"] as const;
export const SES_EMPTY_PART = "-";
export const SES_TAG_VALUE_SHAPE = /^[A-Za-z0-9_-]{1,256}$/;
