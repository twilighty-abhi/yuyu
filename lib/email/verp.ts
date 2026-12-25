import "server-only";

import crypto from "crypto";
import { emailSubkey } from "@/lib/email/emailKey";

/*
 * VERP envelope senders for the bounce mailbox (docs/EMAIL_BOUNCES.md,
 * source 2). While the bounce mailbox is on, every outbox message is sent
 * with the envelope sender (SMTP MAIL FROM, which becomes Return-Path)
 *
 *   <local>+<outboxId>.<mac>@<domain>
 *
 * built from the super-admin's bounce address <local>@<domain>. Mail servers
 * send delivery status notifications to that address, and complaint reports
 * carry it in the reported message's Return-Path, so a report names the
 * message it is about. The mac is an HMAC-SHA256 of the outbox id under its
 * own HKDF subkey of MFA_ENCRYPTION_KEY, cut to 64 bits and written in
 * lower-case base32, so nobody can forge a report for a message they never
 * received: outbox ids are not secret, the mac is. Everything is lower case
 * because some mail systems fold the case of local parts.
 *
 * The local part of an address may be at most 64 characters (RFC 5321):
 * 24 for the base, "+", 25 for the outbox id (a cuid), "." and 13 for the
 * mac make 64.
 */

const VERP_LABEL = "yuyu-bounce-verp-v1";
const MAC_BYTES = 8;
const MAC_LENGTH = 13;
export const BOUNCE_ADDRESS_LOCAL_MAX = 24;
/** Outbox ids are cuids: lower-case letters and digits, 25 characters. */
const OUTBOX_ID = /^[a-z0-9]{1,25}$/;
const BASE_LOCAL = new RegExp(`^[a-z0-9](?:[a-z0-9._-]{0,${BOUNCE_ADDRESS_LOCAL_MAX - 2}}[a-z0-9])?$`);
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const VERP_LOCAL = /^([a-z0-9._-]+)\+([a-z0-9]{1,25})\.([a-z2-7]{13})$/;
const MESSAGE_ID = /^<yuyu-([a-z0-9]{1,25})@outbox\.invalid>$/;

export type BounceAddress = { local: string; domain: string };

/**
 * The super-admin's bounce address, normalised to lower case, or null when
 * it cannot carry a VERP tag: a plain local part of at most 24 characters
 * (letters, digits, dots, hyphens and underscores, no "+") and a host name.
 */
export function parseBounceAddress(value: string): BounceAddress | null {
  const trimmed = value.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!BASE_LOCAL.test(local) || local.includes("..") || !DOMAIN.test(domain)) return null;
  return { local, domain };
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function mac(outboxId: string): string {
  const digest = crypto.createHmac("sha256", emailSubkey(VERP_LABEL)).update(outboxId, "utf8").digest();
  return base32(digest.subarray(0, MAC_BYTES)).slice(0, MAC_LENGTH);
}

/** The outbox id inside a message's Message-ID (`<yuyu-<id>@outbox.invalid>`, lib/outbox.ts), or null. */
export function outboxIdFromMessageId(messageId: unknown): string | null {
  if (typeof messageId !== "string") return null;
  return MESSAGE_ID.exec(messageId.trim())?.[1] ?? null;
}

/** Whether an outbox id fits in a VERP address (the outbox's cuids always do). */
export function isVerpOutboxId(outboxId: string): boolean {
  return OUTBOX_ID.test(outboxId);
}

/** The VERP envelope sender for one outbox message, or null when the id cannot be carried. */
export function verpAddress(base: BounceAddress, outboxId: string): string | null {
  if (!OUTBOX_ID.test(outboxId)) return null;
  return `${base.local}+${outboxId}.${mac(outboxId)}@${base.domain}`;
}

/** The bare address of a header value: `Name <a@b>`, `<a@b>` or `a@b`. */
function bareAddress(value: string): string {
  const angled = /<([^<>\s]+)>/.exec(value);
  return (angled ? angled[1]! : value).trim().toLowerCase();
}

/**
 * The outbox id a VERP address names, when it is built from this bounce
 * address and its mac is right; null for anything else. The mac is compared
 * in constant time.
 */
export function outboxIdFromVerpAddress(base: BounceAddress, value: string): string | null {
  const address = bareAddress(value);
  const at = address.lastIndexOf("@");
  if (at <= 0 || address.slice(at + 1) !== base.domain) return null;
  const match = VERP_LOCAL.exec(address.slice(0, at));
  if (!match || match[1] !== base.local) return null;
  const outboxId = match[2]!;
  const expected = Buffer.from(mac(outboxId), "utf8");
  const given = Buffer.from(match[3]!, "utf8");
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? outboxId : null;
}
