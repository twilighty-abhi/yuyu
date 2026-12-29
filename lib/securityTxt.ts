import { CONTRIBUTING_URL, GITHUB_URL } from "@/lib/openSource";

/**
 * `/.well-known/security.txt` (RFC 9116). By default, vulnerabilities go
 * privately to Yuyu's maintainers through GitHub's private vulnerability
 * reporting on the repository, the channel CONTRIBUTING.md ("Security
 * issues"), README and docs/SECURITY.md name. An operator can publish their
 * own contact instead with `SECURITY_CONTACT` (docs/CONFIGURATION.md), so
 * reports about their deployment reach them.
 */
export const SECURITY_CONTACT_URL = `${GITHUB_URL}/security/advisories/new`;
export const SECURITY_POLICY_URL = `${CONTRIBUTING_URL}#security-issues`;

/** RFC 9116 recommends an Expires less than a year ahead; the file is generated per request. */
const EXPIRES_AFTER_DAYS = 360;

export function securityTxt(baseUrl: string | undefined, now: Date = new Date(), rawContact: string | undefined = undefined): string {
  const expires = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + EXPIRES_AFTER_DAYS));
  const contact = parseSecurityContact(rawContact);
  const lines = [
    `Contact: ${contact ?? SECURITY_CONTACT_URL}`,
    `Expires: ${expires.toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    "Preferred-Languages: en",
    // The upstream policy describes the upstream channel only.
    ...(contact ? [] : [`Policy: ${SECURITY_POLICY_URL}`]),
  ];
  const canonical = canonicalAddress(baseUrl);
  if (canonical) lines.push(`Canonical: ${canonical}`);
  return `${lines.join("\n")}\n`;
}

/**
 * A `SECURITY_CONTACT` value as an RFC 9116 Contact: an absolute `https://`
 * URL without credentials, or `mailto:` one plain address. Anything else
 * (and unset) is null, and the upstream contact is used.
 */
export function parseSecurityContact(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (/^mailto:[^@\s/?#]+@[^@\s/?#]+\.[^@\s/?#]+$/i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** The file's own address on the configured public origin; none unless it is https (RFC 9116 §2.3, §3). */
function canonicalAddress(baseUrl: string | undefined): string | null {
  try {
    const url = new URL(baseUrl?.trim() ?? "");
    if (url.protocol !== "https:") return null;
    return `${url.origin}/.well-known/security.txt`;
  } catch {
    return null;
  }
}
