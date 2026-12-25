import { POSTMARK_REFERENCE_FIELDS } from "@/lib/email/messageReferenceShape";
import { asRecord, pushReport, safeEqual, type ProviderReport } from "./shared";

/*
 * Postmark bounce and spam-complaint webhooks (docs/EMAIL_BOUNCES.md).
 * Postmark does not sign its webhooks; it sends the HTTP Basic credentials
 * put in the webhook URL (https://user:password@host/api/email-events/postmark).
 * The password must equal the secret the super-admin saved; the user name is
 * not checked. Pure: no I/O.
 */

/** Whether the request carries the saved password in HTTP Basic credentials. */
export function verifyPostmark(authorization: string | null, secret: string): boolean {
  const password = basicPassword(authorization);
  return password !== null && safeEqual(password, secret);
}

/** The password of an `Authorization: Basic` header, or null. */
export function basicPassword(authorization: string | null): string | null {
  const match = /^Basic\s+([A-Za-z0-9+/=]{1,1024})$/i.exec(authorization?.trim() ?? "");
  if (!match) return null;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon < 0 ? null : decoded.slice(colon + 1);
}

const HARD_TYPES = new Set(["HardBounce", "BadEmailAddress"]);

/**
 * Reports in one Postmark webhook body (one record). `Bounce` records of
 * type HardBounce or BadEmailAddress are hard, SoftBounce soft, and
 * SpamComplaint (as a bounce type or its own record type) a complaint.
 * Postmark gives no status code, so its types decide. The reference comes
 * back in `Metadata`, split over two fields.
 */
export function parsePostmark(body: unknown): ProviderReport[] {
  const record = asRecord(body);
  if (!record) return [];
  const metadata = asRecord(record.Metadata);
  const first = metadata?.[POSTMARK_REFERENCE_FIELDS[0]];
  const second = metadata?.[POSTMARK_REFERENCE_FIELDS[1]];
  const reference = typeof first === "string" ? first + (typeof second === "string" ? second : "") : null;
  const reports: ProviderReport[] = [];
  if (record.RecordType === "SpamComplaint" || (record.RecordType === "Bounce" && record.Type === "SpamComplaint")) {
    pushReport(reports, "complaint", record.Email, reference);
  } else if (record.RecordType === "Bounce" && typeof record.Type === "string") {
    pushReport(reports, HARD_TYPES.has(record.Type) ? "hard" : record.Type === "SoftBounce" ? "soft" : null, record.Email, reference);
  }
  return reports;
}
