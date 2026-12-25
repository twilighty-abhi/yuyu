import crypto from "node:crypto";
import { asRecord, bounceKind, pushReport, SIGNATURE_MAX_AGE_MS, timestampFresh, type ProviderReport } from "./shared";

/*
 * Mailgun event webhooks (JSON, docs/EMAIL_BOUNCES.md). Each body carries
 * `signature: { timestamp, token, signature }`, where `signature` is the hex
 * HMAC-SHA256 of timestamp + token under the webhook signing key. The
 * timestamp must be recent. The HMAC does not cover `event-data`, so the
 * caller also claims the token once per payload (`mailgunReplayKey`,
 * lib/email/providerEvents/index.ts). Pure: no I/O.
 */

export function verifyMailgun(body: unknown, signingKey: string, now: Date): boolean {
  const signature = asRecord(asRecord(body)?.signature);
  const timestamp = signature?.timestamp;
  const token = signature?.token;
  const given = signature?.signature;
  if (typeof timestamp !== "string" && typeof timestamp !== "number") return false;
  if (typeof token !== "string" || token.length < 10 || token.length > 256 || typeof given !== "string" || !/^[0-9a-f]{64}$/i.test(given)) return false;
  if (!timestampFresh(Number(timestamp), now)) return false;
  const expected = crypto.createHmac("sha256", signingKey).update(`${timestamp}${token}`, "utf8").digest();
  return crypto.timingSafeEqual(expected, Buffer.from(given, "hex"));
}

/**
 * What a verified body's token is claimed with: the token, a digest of its
 * event (as parsed, so a retry that reformats the JSON is the same payload),
 * and when its signature stops being accepted. Null if the body has none.
 */
export function mailgunReplayKey(body: unknown): { token: string; payloadDigest: string; expires: Date } | null {
  const record = asRecord(body);
  const signature = asRecord(record?.signature);
  const token = signature?.token;
  const timestamp = Number(signature?.timestamp);
  if (typeof token !== "string" || !Number.isFinite(timestamp)) return null;
  const payloadDigest = crypto.createHash("sha256").update(JSON.stringify(record?.["event-data"] ?? null), "utf8").digest("hex");
  return { token, payloadDigest, expires: new Date(timestamp * 1000 + SIGNATURE_MAX_AGE_MS) };
}

/**
 * Reports in one Mailgun webhook body. A `failed` event is a bounce: its
 * `delivery-status.enhanced-code` decides when present; otherwise a
 * permanent failure whose reason is a bounce (or Mailgun's own bounce
 * suppression) is hard. A temporary failure counts only with a soft code.
 * `complained` is a complaint. The reference comes back in `user-variables`.
 */
export function parseMailgun(body: unknown): ProviderReport[] {
  const event = asRecord(asRecord(body)?.["event-data"]);
  if (!event) return [];
  const reference = asRecord(event["user-variables"])?.yuyu_ref;
  const reports: ProviderReport[] = [];
  if (event.event === "complained") {
    pushReport(reports, "complaint", event.recipient, reference);
  } else if (event.event === "failed") {
    const status = asRecord(event["delivery-status"])?.["enhanced-code"];
    const permanent = event.severity === "permanent";
    const kind = bounceKind(status, permanent && (event.reason === "bounce" || event.reason === "suppress-bounce") ? "hard" : null);
    pushReport(reports, permanent || kind === "soft" ? kind : null, event.recipient, reference);
  }
  return reports;
}
