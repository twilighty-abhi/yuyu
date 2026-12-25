import crypto from "node:crypto";
import { classifyEnhancedStatusCode } from "@/lib/email/bounceClassification";
import { MESSAGE_REFERENCE_MAX_LENGTH } from "@/lib/email/messageReferenceShape";

/*
 * Shared pieces of the email-provider webhook parsers
 * (docs/EMAIL_BOUNCES.md, "Provider webhooks"). Pure: no I/O.
 *
 * Every parser turns a provider's payload into reports of three kinds and
 * ignores everything else (deliveries, opens, clicks, deferrals that are not
 * about the mailbox, the provider's own suppressions of unknown cause):
 *
 * - hard: the mailbox does not exist or is disabled;
 * - soft: the mailbox is full or temporarily not taking mail;
 * - complaint: the recipient reported the email as spam.
 *
 * Bounces are classified like a refusal at send time: when the provider
 * gives an RFC 3463 enhanced status code, the same table decides
 * (lib/email/bounceClassification.ts), so a policy or spam block (5.7.x) is
 * never a hard bounce. Only when there is no code does the provider's own
 * classification decide. Bounce message texts are never read or kept.
 */

export type ProviderReport = { kind: "hard" | "soft" | "complaint"; recipient: string; reference: string | null };

/** At most this many reports are read from one request. */
export const MAX_REPORTS_PER_REQUEST = 1000;

const RECIPIENT_SHAPE = /^[^\s<>,;"@]{1,64}@[^\s<>,;"@]{1,255}$/;

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** A reported recipient: one plain address, at most 320 characters; null otherwise. */
export function recipientOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim();
  return address.length <= 320 && RECIPIENT_SHAPE.test(address) ? address : null;
}

/** A reference as reported: a bounded string, checked later against its recipient. */
export function referenceOf(value: unknown): string | null {
  if (Array.isArray(value)) value = value[0];
  return typeof value === "string" && value.length > 0 && value.length <= MESSAGE_REFERENCE_MAX_LENGTH ? value.trim() : null;
}

/**
 * The kind of a bounce. `status` is the enhanced code when the provider gives
 * one; otherwise `fallback` (the provider's own verdict, already limited to
 * what it says about the mailbox) decides.
 */
export function bounceKind(status: unknown, fallback: "hard" | "soft" | null): "hard" | "soft" | null {
  if (typeof status === "string" && status.trim() !== "") return classifyEnhancedStatusCode(status)?.kind ?? null;
  return fallback;
}

/** Constant-time comparison of two strings of any length (compares their SHA-256 digests). */
export function safeEqual(given: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(given, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b) && given.length === expected.length;
}

/** How far a signed timestamp may be in the past (providers retry for up to a day) and in the future (clock skew). */
export const SIGNATURE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SIGNATURE_MAX_SKEW_MS = 10 * 60 * 1000;

export function timestampFresh(seconds: number, now: Date): boolean {
  if (!Number.isFinite(seconds)) return false;
  const age = now.getTime() - seconds * 1000;
  return age <= SIGNATURE_MAX_AGE_MS && age >= -SIGNATURE_MAX_SKEW_MS;
}

/** Adds a report when its recipient is valid, up to the per-request limit. */
export function pushReport(reports: ProviderReport[], kind: ProviderReport["kind"] | null, recipient: unknown, reference: unknown) {
  if (!kind || reports.length >= MAX_REPORTS_PER_REQUEST) return;
  const address = recipientOf(recipient);
  if (address) reports.push({ kind, recipient: address, reference: referenceOf(reference) });
}

/** A header from a list of `{ name, value }` pairs (SES's `mail.headers`), by name, ignoring case. */
export function headerValue(headers: unknown, name: string): unknown {
  if (!Array.isArray(headers)) return undefined;
  const wanted = name.toLowerCase();
  for (const header of headers) {
    const record = asRecord(header);
    if (record && typeof record.name === "string" && record.name.toLowerCase() === wanted) return record.value;
  }
  return undefined;
}
