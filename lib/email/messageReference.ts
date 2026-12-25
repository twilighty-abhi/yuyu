import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { EmailEventProvider } from "@prisma/client";
import { emailKey, emailKeysConfigured, emailSubkey } from "@/lib/email/emailKey";
import { MESSAGE_REFERENCE_HEADER, MESSAGE_REFERENCE_MAX_LENGTH, POSTMARK_REFERENCE_FIELDS, POSTMARK_VALUE_LIMIT, PROVIDER_REFERENCE_NAME, SES_EMPTY_PART, SES_REFERENCE_TAGS, SES_TAG_VALUE_SHAPE } from "@/lib/email/messageReferenceShape";

/*
 * The message reference (docs/EMAIL_BOUNCES.md, "Provider webhooks"). A
 * bounce or complaint reported later, by an email provider's webhook or a
 * bounce mailbox, has to be matched to the organisation and broadcast of the
 * message it is about, but delivered outbox rows are deleted. So every
 * message the outbox sends carries the reference in a header:
 *
 *   X-Yuyu-Ref: <outboxMessageId>.<organisationId>.<broadcastId>.<mac>
 *
 * (an empty part for no organisation or broadcast). The MAC is an
 * HMAC-SHA256 under its own HKDF subkey of MFA_ENCRYPTION_KEY over the three
 * ids and the recipient's email key, truncated to 22 base64url characters
 * (132 bits). It binds the reference to its recipient: a report about some
 * other address with a copied reference does not verify, and nobody without
 * the key can make a reference that points at an organisation or broadcast.
 * The ids are not secrets (the outbox id is already in the Message-ID, the
 * broadcast id in its tracked links); the header carries no address.
 *
 * Providers echo our values back in their own fields, so for each provider
 * a super-admin turned on, the reference is also put where that provider
 * returns it (`providerReferenceHeaders`).
 */

const REFERENCE_LABEL = "yuyu-email-message-reference-v1";
const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const MAC_LENGTH = 22;
const MAC_SHAPE = /^[A-Za-z0-9_-]{22}$/;

export type MessageReference = {
  outboxMessageId: string;
  organisationId: string | null;
  broadcastId: string | null;
};

/** The Message-ID the outbox gives a message: stable across its retries. */
export function outboxMessageIdHeader(outboxMessageId: string): string {
  return `<yuyu-${outboxMessageId}@outbox.invalid>`;
}

function mac(reference: MessageReference, recipientKey: string): string {
  return crypto
    .createHmac("sha256", emailSubkey(REFERENCE_LABEL))
    .update(["v1", reference.outboxMessageId, reference.organisationId ?? "", reference.broadcastId ?? "", recipientKey].join("\n"), "utf8")
    .digest("base64url")
    .slice(0, MAC_LENGTH);
}

function validIds(reference: MessageReference): boolean {
  return ID_SHAPE.test(reference.outboxMessageId)
    && (reference.organisationId === null || ID_SHAPE.test(reference.organisationId))
    && (reference.broadcastId === null || ID_SHAPE.test(reference.broadcastId));
}

/** The signed reference for one message to one recipient, or null when email keys are not configured here. */
export function signMessageReference(reference: MessageReference, recipient: string): string | null {
  if (!emailKeysConfigured() || !validIds(reference)) return null;
  return [reference.outboxMessageId, reference.organisationId ?? "", reference.broadcastId ?? "", mac(reference, emailKey(recipient))].join(".");
}

/**
 * The reference a report carried, when it verifies for the reported
 * recipient. Null for anything else: missing, malformed, made for another
 * address, or signed with another key.
 */
export function verifyMessageReference(value: unknown, recipient: string): MessageReference | null {
  if (typeof value !== "string" || value.length > MESSAGE_REFERENCE_MAX_LENGTH || !emailKeysConfigured()) return null;
  const parts = value.trim().split(".");
  if (parts.length !== 4) return null;
  const [outboxMessageId, organisationId, broadcastId, signature] = parts as [string, string, string, string];
  const reference: MessageReference = { outboxMessageId, organisationId: organisationId || null, broadcastId: broadcastId || null };
  if (!validIds(reference) || !MAC_SHAPE.test(signature)) return null;
  const expected = Buffer.from(mac(reference, emailKey(recipient)));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? reference : null;
}

/**
 * The SES `X-SES-MESSAGE-TAGS` value for a signed reference: one tag per
 * part, since SES tag values may not contain `.` (messageReferenceShape.ts).
 * Null if any part would not be a valid tag value, so SES never refuses a
 * message over its tags.
 */
export function sesReferenceTags(reference: string): string | null {
  const parts = reference.split(".");
  if (parts.length !== SES_REFERENCE_TAGS.length) return null;
  const values = parts.map((part) => part || SES_EMPTY_PART);
  if (!values.every((value) => SES_TAG_VALUE_SHAPE.test(value))) return null;
  return SES_REFERENCE_TAGS.map((name, index) => `${name}=${values[index]}`).join(", ");
}

/** The headers that carry a signed reference: our own, and where each turned-on provider echoes it back. */
export function providerReferenceHeaders(reference: string, providers: readonly EmailEventProvider[]): Record<string, string> {
  const headers: Record<string, string> = { [MESSAGE_REFERENCE_HEADER]: reference };
  for (const provider of new Set(providers)) {
    switch (provider) {
      case "SES": {
        // Returned as `mail.tags` by configuration-set event publishing;
        // identity notifications return the original headers instead.
        const tags = sesReferenceTags(reference);
        if (tags) headers["X-SES-MESSAGE-TAGS"] = tags;
        break;
      }
      case "POSTMARK":
        headers[`X-PM-Metadata-${POSTMARK_REFERENCE_FIELDS[0]}`] = reference.slice(0, POSTMARK_VALUE_LIMIT);
        if (reference.length > POSTMARK_VALUE_LIMIT) headers[`X-PM-Metadata-${POSTMARK_REFERENCE_FIELDS[1]}`] = reference.slice(POSTMARK_VALUE_LIMIT);
        break;
      case "SENDGRID":
        headers["X-SMTPAPI"] = JSON.stringify({ unique_args: { [PROVIDER_REFERENCE_NAME]: reference } });
        break;
      case "MAILGUN":
        headers["X-Mailgun-Variables"] = JSON.stringify({ [PROVIDER_REFERENCE_NAME]: reference });
        break;
      case "BREVO":
        headers["X-Mailin-custom"] = reference;
        break;
    }
  }
  return headers;
}

/*
 * The outbox worker sets the message it is sending; the mail transport's
 * compile step (lib/email/transporter.ts) adds the headers. One holder per
 * outbox batch, kept on globalThis so every Next.js bundle's copy of this
 * module shares it (AGENTS.md).
 */
type ReferenceScope = { providers: readonly EmailEventProvider[]; current: MessageReference | null };

const SCOPE_KEY = Symbol.for("yuyu.emailMessageReferenceScope");

function scopeStorage(): AsyncLocalStorage<ReferenceScope> {
  const store = globalThis as typeof globalThis & { [SCOPE_KEY]?: AsyncLocalStorage<ReferenceScope> };
  store[SCOPE_KEY] ??= new AsyncLocalStorage<ReferenceScope>();
  return store[SCOPE_KEY]!;
}

/** Runs one outbox batch with its own reference holder. */
export function withMessageReferences<T>(fn: () => Promise<T>): Promise<T> {
  return scopeStorage().run({ providers: [], current: null }, fn);
}

/** The providers whose webhooks are turned on, read once per batch. */
export function setReferenceProviders(providers: readonly EmailEventProvider[]): void {
  const scope = scopeStorage().getStore();
  if (scope) scope.providers = providers;
}

/** The message being sent now, or null between messages. */
export function setCurrentMessageReference(reference: MessageReference | null): void {
  const scope = scopeStorage().getStore();
  if (scope) scope.current = reference;
}

const PLAIN_ADDRESS = /^[^\s<>,;"]+@[^\s<>,;"]+$/;

/**
 * The reference headers for the message Nodemailer is compiling, or null.
 * Only when it is the outbox message being sent now (its Message-ID
 * matches) and it goes to one plain address, so nothing else is ever tagged.
 */
export function referenceHeadersFor(mail: { messageId?: unknown; to?: unknown }): Record<string, string> | null {
  const scope = scopeStorage().getStore();
  const current = scope?.current;
  if (!scope || !current) return null;
  if (mail.messageId !== outboxMessageIdHeader(current.outboxMessageId)) return null;
  if (typeof mail.to !== "string" || !PLAIN_ADDRESS.test(mail.to.trim())) return null;
  const reference = signMessageReference(current, mail.to.trim());
  return reference ? providerReferenceHeaders(reference, scope.providers) : null;
}

type HeaderList = Array<{ key: string; value: string }>;

/** Adds headers to Nodemailer's `headers` (an object or a list) without replacing any already set. */
export function mergeHeaders(existing: unknown, added: Record<string, string>): Record<string, unknown> | HeaderList {
  if (Array.isArray(existing)) {
    const present = new Set((existing as HeaderList).map((header) => String(header.key).toLowerCase()));
    return [...(existing as HeaderList), ...Object.entries(added).filter(([key]) => !present.has(key.toLowerCase())).map(([key, value]) => ({ key, value }))];
  }
  const current = existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {};
  const present = new Set(Object.keys(current).map((key) => key.toLowerCase()));
  return { ...current, ...Object.fromEntries(Object.entries(added).filter(([key]) => !present.has(key.toLowerCase()))) };
}
