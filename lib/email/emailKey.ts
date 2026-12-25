import "server-only";

import crypto from "crypto";

/*
 * The key an email address is stored under wherever Yuyu must remember
 * something about an address without keeping a mailing list: email
 * preferences (EmailPreference.emailKey) and, later, bounce suppressions
 * (roadmap 1.3). It is an HMAC-SHA256 of the normalised address under its own
 * HKDF subkey of MFA_ENCRYPTION_KEY (the pattern of lib/mfa.ts), so it is
 * useless for any other purpose and cannot be reversed or guessed from a
 * dictionary without the key. Equal addresses give equal keys on every
 * replica, so a lookup needs no scan.
 *
 * Rotating MFA_ENCRYPTION_KEY changes every key: stored opt-outs would stop
 * matching and unsubscribe links already sent would stop working. Never
 * rotate it without a re-keying plan (docs/SECURITY.md).
 */

const EMAIL_KEY_LABEL = "yuyu-email-key-v1";

/** 32 bytes as unpadded base64url. */
const EMAIL_KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/;

function rootKey(): Buffer {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  return key;
}

/**
 * A domain-separated subkey of MFA_ENCRYPTION_KEY. Exported for the other
 * email-preference helpers (the unsubscribe token has its own label); each
 * label must be used for one purpose only.
 */
export function emailSubkey(label: string): Buffer {
  // Derived once per label and key value: a broadcast-sized run needs one per message.
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const cached = subkeys.get(label);
  if (cached && cached.raw === raw) return cached.key;
  const key = Buffer.from(crypto.hkdfSync("sha256", rootKey(), Buffer.alloc(0), label, 32));
  subkeys.set(label, { raw, key });
  return key;
}

const subkeys = new Map<string, { raw: string; key: Buffer }>();

/**
 * Whether email keys can be made here. Production always has
 * MFA_ENCRYPTION_KEY (lib/env.ts refuses to start without it); a development
 * setup without it sends mail without unsubscribe links and records no
 * preferences. A key that is set but malformed is an error, not "off".
 */
export function emailKeysConfigured(): boolean {
  return Boolean(process.env.MFA_ENCRYPTION_KEY?.trim());
}

/**
 * The form an address is keyed in: trimmed, Unicode NFC and lower case. Plus
 * tags and dots are kept: `name+news@` may be a separate mailbox, and one
 * person's opt-out must never silence another address.
 */
export function normaliseEmailAddress(address: string): string {
  return address.trim().normalize("NFC").toLowerCase();
}

/** The email key of an address (43 base64url characters). Throws when MFA_ENCRYPTION_KEY is missing or malformed. */
export function emailKey(address: string): string {
  return crypto.createHmac("sha256", emailSubkey(EMAIL_KEY_LABEL)).update(normaliseEmailAddress(address), "utf8").digest("base64url");
}

/** The email key, or null when keys cannot be made on this instance (see `emailKeysConfigured`). */
export function emailKeyOrNull(address: string): string | null {
  return emailKeysConfigured() ? emailKey(address) : null;
}

export function isEmailKeyShape(value: unknown): value is string {
  return typeof value === "string" && EMAIL_KEY_SHAPE.test(value);
}
