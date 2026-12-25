import crypto from "node:crypto";
import { asRecord, bounceKind, MAX_REPORTS_PER_REQUEST, pushReport, timestampFresh, type ProviderReport } from "./shared";

/*
 * SendGrid signed event webhooks (docs/EMAIL_BOUNCES.md). SendGrid signs
 * timestamp + raw body with ECDSA P-256 / SHA-256; the signature (DER,
 * base64) and timestamp come in the X-Twilio-Email-Event-Webhook-Signature
 * and -Timestamp headers, and the verification key is the public key shown
 * when signing is turned on. The timestamp must be recent. Pure: no I/O.
 */

export const SENDGRID_SIGNATURE_HEADER = "x-twilio-email-event-webhook-signature";
export const SENDGRID_TIMESTAMP_HEADER = "x-twilio-email-event-webhook-timestamp";

/** The verification key as a public key object (SendGrid shows base64 DER; PEM is accepted too), or null. */
export function sendgridPublicKey(value: string): crypto.KeyObject | null {
  try {
    const trimmed = value.trim();
    const key = trimmed.startsWith("-----BEGIN")
      ? crypto.createPublicKey(trimmed)
      : crypto.createPublicKey({ key: Buffer.from(trimmed, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? key : null;
  } catch {
    return null;
  }
}

export function verifySendgrid(input: { signature: string | null; timestamp: string | null; rawBody: string }, publicKey: string, now: Date): boolean {
  const { signature, timestamp, rawBody } = input;
  if (!signature || !timestamp || !/^\d{1,12}$/.test(timestamp) || signature.length > 512) return false;
  if (!timestampFresh(Number(timestamp), now)) return false;
  const key = sendgridPublicKey(publicKey);
  if (!key) return false;
  try {
    return crypto.verify("sha256", Buffer.from(timestamp + rawBody, "utf8"), { key, dsaEncoding: "der" }, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

/**
 * Reports in one SendGrid body (a list of events). A `bounce` event of type
 * `bounce` is classified by its status code, else hard; SendGrid's own
 * "Invalid Address" classification is hard too. A `blocked` bounce or a
 * `deferred` event counts only with a soft code. `spamreport` is a
 * complaint. `dropped` is SendGrid's own suppression and is not a new
 * bounce. The reference comes back as the `yuyu_ref` unique argument.
 */
export function parseSendgrid(body: unknown): ProviderReport[] {
  if (!Array.isArray(body)) return [];
  const reports: ProviderReport[] = [];
  for (const item of body.slice(0, MAX_REPORTS_PER_REQUEST)) {
    const event = asRecord(item);
    if (!event) continue;
    if (event.event === "spamreport") {
      pushReport(reports, "complaint", event.email, event.yuyu_ref);
    } else if (event.event === "bounce" && event.type !== "blocked") {
      const kind = event.bounce_classification === "Invalid Address" ? "hard" : bounceKind(event.status, "hard");
      pushReport(reports, kind, event.email, event.yuyu_ref);
    } else if (event.event === "bounce" || event.event === "deferred") {
      const kind = bounceKind(event.status, null);
      pushReport(reports, kind === "soft" ? kind : null, event.email, event.yuyu_ref);
    }
  }
  return reports;
}
