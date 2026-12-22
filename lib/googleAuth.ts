/** Google supplies this OIDC claim only after it has verified the email. */
export function hasVerifiedGoogleEmail(profile: unknown) {
  return (
    typeof profile === "object" &&
    profile !== null &&
    (profile as { email_verified?: unknown }).email_verified === true
  );
}

// Consumer Google mailboxes. Both names belong to Google and deliver to the same account.
const GOOGLE_MAIL_DOMAINS: ReadonlySet<string> = new Set(["gmail.com", "googlemail.com"]);

/**
 * Whether Google hosts the mailbox named in its ID-token claims and is
 * therefore authoritative for who owns the address today: a Gmail address, or
 * a Google Workspace account whose hosted domain (`hd`) is the email's own
 * domain. For any other address `email_verified` only records a check made
 * when the Google account was set up; the mailbox may have changed hands
 * since. Used before a Google identity is linked to a password account.
 */
export function isGoogleAuthoritativeEmail(claims: { email?: unknown; email_verified?: unknown; hd?: unknown } | null | undefined) {
  if (!claims || claims.email_verified !== true || typeof claims.email !== "string") return false;
  const email = claims.email.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  const domain = at > 0 ? email.slice(at + 1) : "";
  if (!domain) return false;
  if (GOOGLE_MAIL_DOMAINS.has(domain)) return true;
  return typeof claims.hd === "string" && claims.hd.trim().toLowerCase() === domain;
}
