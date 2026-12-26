import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { emailCategoryOf, isOptOutCategory, ORGANISATION_WIDE_CATEGORIES, type OptOutCategory } from "@/lib/email/categories";
import { emailKey, emailKeysConfigured, normaliseEmailAddress } from "@/lib/email/emailKey";
import { isSuppressed } from "@/lib/email/suppressions";
import { unsubscribeLinksFor, type UnsubscribeLinks } from "@/lib/email/unsubscribeLinks";
import type { UnsubscribeScope } from "@/lib/email/unsubscribeToken";

/*
 * Reading email preferences (docs/EMAIL_PREFERENCES.md). Opt-outs are
 * enforced when a message is delivered, not when it is queued: the outbox
 * worker asks `deliveryPreference` just before sending, so an opt-out made
 * while a large broadcast drains still stops the rest of it. Changes go
 * through lib/core/emailPreferences.ts.
 */

type Client = Prisma.TransactionClient | typeof prisma;

/** Whether an opt-out covers this scope: the organisation-wide row, or this event's own row. */
export async function isOptedOut(client: Client, scope: UnsubscribeScope): Promise<boolean> {
  const row = await client.emailPreference.findFirst({
    where: {
      emailKey: scope.emailKey,
      organisationId: scope.organisationId,
      category: scope.category,
      OR: scope.eventId ? [{ eventId: null }, { eventId: scope.eventId }] : [{ eventId: null }],
    },
    select: { id: true },
  });
  return row !== null;
}

const LOOKUP_CHUNK = 1000;

/**
 * Which of these addresses have opted out of `category` for this event (or
 * the whole organisation): the normalised addresses. For organiser surfaces
 * that count or mark unsubscribed guests without ever seeing a token. Empty
 * when email keys cannot be made on this instance.
 */
export async function optedOutAddresses(
  client: Client,
  input: { organisationId: string; eventId: string | null; category: OptOutCategory; addresses: Iterable<string> },
): Promise<Set<string>> {
  const result = new Set<string>();
  if (!emailKeysConfigured()) return result;
  const byKey = new Map<string, string>();
  for (const address of input.addresses) {
    const normalised = normaliseEmailAddress(address);
    if (normalised) byKey.set(emailKey(normalised), normalised);
  }
  const keys = [...byKey.keys()];
  const eventId = ORGANISATION_WIDE_CATEGORIES.includes(input.category) ? null : input.eventId;
  for (let index = 0; index < keys.length; index += LOOKUP_CHUNK) {
    const rows = await client.emailPreference.findMany({
      where: {
        emailKey: { in: keys.slice(index, index + LOOKUP_CHUNK) },
        organisationId: input.organisationId,
        category: input.category,
        OR: eventId ? [{ eventId: null }, { eventId }] : [{ eventId: null }],
      },
      select: { emailKey: true },
    });
    for (const row of rows) {
      const address = byKey.get(row.emailKey);
      if (address) result.add(address);
    }
  }
  return result;
}

export type DeliveryPreference = {
  /** The recipient opted out, or the address is suppressed: drop the message instead of sending it. */
  optedOut: boolean;
  /** Set when the drop is a suppression (a bounce, a complaint or a super-admin's), not the recipient's opt-out. */
  suppressed?: true;
  /** Links and headers to send with the message; null for essential mail or when they cannot be made here. */
  unsubscribe: UnsubscribeLinks | null;
};

const SEND_WITHOUT_LINKS: DeliveryPreference = { optedOut: false, unsubscribe: null };

/**
 * What the outbox worker does with one message at delivery time. Essential
 * kinds are always sent, without unsubscribe links. Other kinds are dropped
 * when the address is suppressed (a hard bounce, a soft-bounce suppression,
 * a manual suppression, or a complaint about this organisation's email:
 * docs/EMAIL_BOUNCES.md) or the recipient opted out for the event or the
 * whole organisation, and otherwise carry their unsubscribe links. `eventId`
 * is the event the message is about (ignored for organisation-wide categories).
 */
export async function deliveryPreference(
  input: { kind: string; to: string; organisationId: string | null | undefined; eventId?: string | null },
  client: Client = prisma,
): Promise<DeliveryPreference> {
  const category = emailCategoryOf(input.kind);
  if (!isOptOutCategory(category) || !emailKeysConfigured()) return SEND_WITHOUT_LINKS;
  const key = emailKey(input.to);
  if (await isSuppressed(client, { emailKey: key, organisationId: input.organisationId ?? null })) return { optedOut: true, suppressed: true, unsubscribe: null };
  if (!input.organisationId) return SEND_WITHOUT_LINKS;
  const scope: UnsubscribeScope = {
    emailKey: key,
    organisationId: input.organisationId,
    eventId: ORGANISATION_WIDE_CATEGORIES.includes(category) ? null : (input.eventId ?? null),
    category,
  };
  if (await isOptedOut(client, scope)) return { optedOut: true, unsubscribe: null };
  return { optedOut: false, unsubscribe: unsubscribeLinksFor(scope) };
}
