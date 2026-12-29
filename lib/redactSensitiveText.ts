/**
 * Text longer than this is cut before redacting. Every caller shows far less
 * (operations and audit pages 500 characters, alerts 2,000), and a stored
 * error or metadata value has no length limit of its own.
 */
const MAX_REDACTION_INPUT = 20_000;

/**
 * Cut text longer than `limit` where no URL, address or token can be split:
 * at the last whitespace or quote (none of the redaction patterns, here or
 * in lib/opsAlerts.ts, crosses one). Without one, nothing is kept, rather
 * than half of a value the patterns would miss. Use it before redacting
 * shortened text.
 */
export function cutForRedaction(value: string, limit: number) {
  if (value.length <= limit) return value;
  for (let index = Math.min(limit, value.length) - 1; index >= 0; index -= 1) {
    if (/[\s"']/.test(value[index]!)) return `${value.slice(0, index + 1)}…`;
  }
  return "…";
}

/**
 * Remove values that must not be surfaced in operational or audit UIs.
 * Linear time: an address match only starts where a run of address
 * characters starts (the lookbehind), so a long run without an "@" is read
 * once rather than from every position in it.
 */
export function redactSensitiveText(value: string) {
  return cutForRedaction(value, MAX_REDACTION_INPUT)
    .replace(/https?:\/\/[^\s"']+/gi, "[redacted URL]")
    .replace(/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted email]");
}

/**
 * Preserve a small amount of actionable failure metadata without persisting an
 * exception message. SMTP/database clients routinely include recipients,
 * connection strings, and message URLs in those messages.
 */
export function describeOperationalError(error: unknown) {
  if (!error || typeof error !== "object") return "Operation failed";
  const candidateName = "name" in error && typeof error.name === "string" ? error.name : "Error";
  const name = /^[A-Za-z]{1,30}Error$/.test(candidateName) ? candidateName : "Error";
  const candidateCode = "code" in error && typeof error.code === "string" ? error.code : "";
  const code = /^[A-Z0-9_-]{1,40}$/.test(candidateCode) ? candidateCode : "";
  return code ? `${name} (${code})` : name;
}
