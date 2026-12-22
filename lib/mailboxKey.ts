/*
 * The mailbox an address delivers to, for rate limits only (never stored and
 * never used to send). Most providers deliver `name+anything@domain` to
 * `name@domain`, and Gmail also ignores dots in the local part, so limits
 * keyed on the address as typed let one client mail one inbox under many
 * spellings (docs/SECURITY.md, "Rate limits").
 */

/** Domains whose mailboxes ignore dots in the local part. */
const DOTLESS_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * `First.Last+news@GoogleMail.com` → `firstlast@gmail.com`. A value without
 * exactly one `@` (a token, a user id) is only trimmed and lowercased.
 */
export function mailboxKey(value: string): string {
  const address = value.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at <= 0 || at !== address.indexOf("@") || at === address.length - 1) return address;
  let local = address.slice(0, at);
  let domain = address.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (DOTLESS_DOMAINS.has(domain)) {
    local = local.replaceAll(".", "") || local;
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** Whether a rate-limit subject is an email address (guest forms send one; signed-in forms do not). */
export function looksLikeEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+$/.test(value.trim());
}
