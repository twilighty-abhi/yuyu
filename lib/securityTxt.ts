import { CONTRIBUTING_URL, GITHUB_URL } from "@/lib/openSource";

/**
 * `/.well-known/security.txt` (RFC 9116). Vulnerabilities go privately to
 * Yuyu's maintainers through GitHub's private vulnerability reporting on the
 * repository, the channel CONTRIBUTING.md ("Security issues") and
 * docs/SECURITY.md describe; never an email address. The file is the same
 * for every instance, except its Canonical address.
 */
export const SECURITY_CONTACT_URL = `${GITHUB_URL}/security/advisories/new`;
export const SECURITY_POLICY_URL = `${CONTRIBUTING_URL}#security-issues`;

/** RFC 9116 recommends an Expires less than a year ahead; the file is generated per request. */
const EXPIRES_AFTER_DAYS = 360;

export function securityTxt(baseUrl: string | undefined, now: Date = new Date()): string {
  const expires = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + EXPIRES_AFTER_DAYS));
  const lines = [
    `Contact: ${SECURITY_CONTACT_URL}`,
    `Expires: ${expires.toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    "Preferred-Languages: en",
    `Policy: ${SECURITY_POLICY_URL}`,
  ];
  const canonical = canonicalAddress(baseUrl);
  if (canonical) lines.push(`Canonical: ${canonical}`);
  return `${lines.join("\n")}\n`;
}

/** The file's own address on the configured public origin; none without a valid http(s) one. */
function canonicalAddress(baseUrl: string | undefined): string | null {
  try {
    const url = new URL(baseUrl?.trim() ?? "");
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.origin}/.well-known/security.txt`;
  } catch {
    return null;
  }
}
