import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { PersonalDataClient } from "@/lib/personalData/types";

/**
 * The owners' retention notices (docs/RETENTION.md). A notice is recorded on
 * each target's `RetentionState` row with a random `noticeBatch` that the
 * outbox email carries. The 14 days before a removal run from when the email
 * reached an owner (`noticeDeliveredAt`), not from when it was queued.
 */

/** No removal yet: such a row only records a notice, so withdrawing it deletes it. */
const NOTHING_REMOVED = { answersRemovedAt: null, feedbackTextRemovedAt: null, guestsRemovedAt: null } as const;

/**
 * Withdraw every notice that still has something left to remove, so the
 * daily job tells the owners again under the new policy and waits another
 * 14 days from that delivery. Rows that only record a notice are deleted;
 * rows where some part was already removed keep their removal times and lose
 * the notice. Returns how many notices were withdrawn.
 */
export async function withdrawRetentionNotices(tx: PersonalDataClient, where: Prisma.RetentionStateWhereInput): Promise<number> {
  const deleted = await tx.retentionState.deleteMany({ where: { AND: [where, NOTHING_REMOVED] } });
  const reset = await tx.retentionState.updateMany({
    where: {
      AND: [
        where,
        { OR: [{ noticeAt: { not: null } }, { noticeDeliveredAt: { not: null } }] },
        { OR: [{ guestsRemovedAt: null }, { feedbackTextRemovedAt: null }] },
      ],
    },
    data: { noticeAt: null, noticeBatch: null, noticeDeliveredAt: null },
  });
  return deleted.count + reset.count;
}

/** Whether a queued notice is still the current one (a policy change or a resend replaces it). */
export async function isRetentionNoticeCurrent(noticeBatch: string): Promise<boolean> {
  return (await prisma.retentionState.count({ where: { noticeBatch } })) > 0;
}

/** Record that a notice reached an owner. Only the first delivery counts. */
export async function markRetentionNoticeDelivered(noticeBatch: string, at: Date, client: PersonalDataClient = prisma): Promise<number> {
  const result = await client.retentionState.updateMany({ where: { noticeBatch, noticeDeliveredAt: null }, data: { noticeDeliveredAt: at } });
  return result.count;
}
