import "server-only";

import { EmailSuppressionReason, type EmailSuppressionSource, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { emailKey, emailKeysConfigured, normaliseEmailAddress } from "@/lib/email/emailKey";

/*
 * Reading email suppressions (docs/EMAIL_BOUNCES.md). A suppression stops
 * non-essential mail to an address: the outbox worker asks `isSuppressed`
 * at delivery (through deliveryPreference in lib/email/preferences.ts), the
 * guest list asks `bouncingAddresses` for the organiser's "Email bouncing"
 * marker, and the super-admin Email page looks one typed address up.
 * Changes go through lib/core/emailSuppressions.ts.
 *
 * Which rows are in force:
 * - HARD_BOUNCE and MANUAL: always, for the whole instance;
 * - SOFT_BOUNCE: until `expiresAt`, for the whole instance;
 * - COMPLAINT: always, for the organisation whose email was reported.
 */

type Client = Prisma.TransactionClient | typeof prisma;

/** The rows that stop non-essential mail to this key, for an email from `organisationId` (null: no organisation). */
export function activeSuppressionWhere(key: string, organisationId: string | null, now: Date): Prisma.EmailSuppressionWhereInput {
  const instanceWide: Prisma.EmailSuppressionWhereInput[] = [
    { organisationId: null, reason: { in: [EmailSuppressionReason.HARD_BOUNCE, EmailSuppressionReason.MANUAL] } },
    { organisationId: null, reason: EmailSuppressionReason.SOFT_BOUNCE, expiresAt: { gt: now } },
  ];
  return {
    emailKey: key,
    OR: organisationId ? [...instanceWide, { reason: EmailSuppressionReason.COMPLAINT, organisationId }] : instanceWide,
  };
}

/** Whether non-essential mail from this organisation to this email key is suppressed. */
export async function isSuppressed(client: Client, input: { emailKey: string; organisationId: string | null }, now = new Date()): Promise<boolean> {
  const row = await client.emailSuppression.findFirst({ where: activeSuppressionWhere(input.emailKey, input.organisationId, now), select: { id: true } });
  return row !== null;
}

const LOOKUP_CHUNK = 1000;

/**
 * Which of these addresses are bouncing: an active hard-bounce or soft-bounce
 * suppression (the normalised addresses). For the organiser's "Email
 * bouncing" marker, which says only that; complaints and manual suppressions
 * are not bounces and are never shown to organisers. Empty when email keys
 * cannot be made on this instance.
 */
export async function bouncingAddresses(client: Client, addresses: Iterable<string>, now = new Date()): Promise<Set<string>> {
  const result = new Set<string>();
  if (!emailKeysConfigured()) return result;
  const byKey = new Map<string, string>();
  for (const address of addresses) {
    const normalised = normaliseEmailAddress(address);
    if (normalised) byKey.set(emailKey(normalised), normalised);
  }
  const keys = [...byKey.keys()];
  for (let index = 0; index < keys.length; index += LOOKUP_CHUNK) {
    const rows = await client.emailSuppression.findMany({
      where: {
        emailKey: { in: keys.slice(index, index + LOOKUP_CHUNK) },
        organisationId: null,
        OR: [{ reason: EmailSuppressionReason.HARD_BOUNCE }, { reason: EmailSuppressionReason.SOFT_BOUNCE, expiresAt: { gt: now } }],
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

export type AddressSuppression = {
  id: string;
  reason: EmailSuppressionReason;
  source: EmailSuppressionSource;
  /** The organisation a complaint is about; null for instance-wide suppressions. */
  organisation: { id: string; name: string } | null;
  createdAt: Date;
  updatedAt: Date;
  /** Soft bounces: when the suppression ends. */
  expiresAt: Date | null;
  /** False for a soft-bounce suppression that has ended (it is deleted by the next clean-up). */
  active: boolean;
};

export type AddressLookup = {
  suppressions: AddressSuppression[];
  /** Soft bounces counted in the last seven days. */
  recentSoftBounces: number;
};

/** Most rows one lookup returns (one per reason, plus one complaint per organisation). */
const LOOKUP_LIMIT = 50;

/**
 * Everything recorded about one address, for the super-admin Email page's
 * lookup. The address is typed in by the super-admin; nothing here lists
 * addresses, and bounce message bodies are never stored.
 */
export async function lookupAddress(client: Client, address: string, now = new Date(), softWindowMs = 7 * 86_400_000): Promise<AddressLookup> {
  const key = emailKey(address);
  const [rows, recentSoftBounces] = await Promise.all([
    client.emailSuppression.findMany({
      where: { emailKey: key },
      orderBy: { createdAt: "desc" },
      take: LOOKUP_LIMIT,
      select: { id: true, reason: true, source: true, createdAt: true, updatedAt: true, expiresAt: true, organisation: { select: { id: true, name: true } } },
    }),
    client.emailSoftBounce.count({ where: { emailKey: key, occurredAt: { gt: new Date(now.getTime() - softWindowMs) } } }),
  ]);
  return {
    suppressions: rows.map((row) => ({ ...row, active: row.reason !== EmailSuppressionReason.SOFT_BOUNCE || (row.expiresAt !== null && row.expiresAt > now) })),
    recentSoftBounces,
  };
}
