import { basicPassword } from "./postmark";
import { asRecord, MAX_REPORTS_PER_REQUEST, pushReport, safeEqual, type ProviderReport } from "./shared";

/*
 * Brevo transactional email webhooks (docs/EMAIL_BOUNCES.md). Brevo does not
 * sign its webhooks; it sends the authentication configured on the webhook:
 * a bearer token (`Authorization: Bearer <secret>`) or HTTP Basic
 * credentials whose password is the secret. Pure: no I/O.
 */

export function verifyBrevo(authorization: string | null, secret: string): boolean {
  const bearer = /^Bearer\s+(\S{1,1024})$/i.exec(authorization?.trim() ?? "");
  const given = bearer ? bearer[1]! : basicPassword(authorization);
  return given !== null && safeEqual(given, secret);
}

const KINDS: Record<string, ProviderReport["kind"]> = { hard_bounce: "hard", soft_bounce: "soft", spam: "complaint", complaint: "complaint" };

/**
 * Reports in one Brevo webhook body: one event, or a list when batching is
 * on. `hard_bounce` is hard, `soft_bounce` soft, `spam` a complaint. The
 * reference comes back in `X-Mailin-custom`.
 */
export function parseBrevo(body: unknown): ProviderReport[] {
  const events = Array.isArray(body) ? body.slice(0, MAX_REPORTS_PER_REQUEST) : [body];
  const reports: ProviderReport[] = [];
  for (const event of events) {
    const record = asRecord(event);
    if (!record || typeof record.event !== "string") continue;
    pushReport(reports, Object.hasOwn(KINDS, record.event) ? KINDS[record.event]! : null, record.email, record["X-Mailin-custom"]);
  }
  return reports;
}
