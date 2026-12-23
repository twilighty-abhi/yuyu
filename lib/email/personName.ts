/*
 * A person's name as an email may show it.
 *
 * Attendee names are free text typed by whoever registered, and a guest
 * registration can be made for an address its author does not own (so can a
 * teammate added by a team leader). Escaping keeps such a name from becoming
 * markup, but mail clients turn bare web addresses, email addresses and phone
 * numbers in any text into links. An email therefore prints a name only when
 * it reads like a name; otherwise the template falls back to its neutral
 * wording ("Hello,"). Nothing is rewritten in the database, and organisers
 * still see the name exactly as it was entered.
 *
 * Pure and dependency-free: the broadcast preview in the browser uses it too.
 */

/** Longer text is a sentence, not a name. */
export const EMAIL_PERSON_NAME_MAX = 80;

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]+/g;
/** Zero-width and direction marks, removed only for the checks below. */
const INVISIBLE_CHARACTERS = /[\u00AD\u200B-\u200F\u2028-\u202F\u2060-\u2064\uFEFF]/g;
/**
 * Patronymic separators written with a slash between spaces ("Muthu a/l
 * Rajan", "Siti a/p Ahmad", "Ravi s/o Kumar"): part of a name, never a path.
 */
const NAME_SEPARATOR = /(?<=\s)[a-z]\/[a-z](?=\s)/gu;
/** A scheme, a `www.` host, an email address or a path. */
const ADDRESS_MARKERS = /:\/\/|www\.|[@/\\]/;
/**
 * `label.tld`: two or more letters, digits or hyphens, a dot, two or more
 * letters. Initials stay names ("K.Ramesh", "J.R.R. Tolkien", "Ph.D.").
 */
const DOMAIN_LIKE = /[\p{L}\p{N}-]{2,}[.\u3002][\p{L}]{2,}/u;
/** Enough digits for a phone number. */
const PHONE_LIKE = /(?:\p{Nd}[^\p{Nd}]*){7,}/u;

/**
 * The cleaned name, or null when there is none or it does not read like a
 * name (too long, or carrying something a mail client would turn into a
 * link). Callers fall back to their neutral wording on null.
 */
export function emailSafePersonName(value: string | null | undefined): string | null {
  const name = value?.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  if (!name || name.length > EMAIL_PERSON_NAME_MAX) return null;
  // Compatibility forms fold to ASCII first, so "ｗｗｗ．" and "․" cannot stand in for "www." and ".".
  const probe = name.normalize("NFKC").replace(INVISIBLE_CHARACTERS, "").toLowerCase();
  if (ADDRESS_MARKERS.test(probe.replace(NAME_SEPARATOR, " ")) || DOMAIN_LIKE.test(probe) || PHONE_LIKE.test(probe)) return null;
  return name;
}
