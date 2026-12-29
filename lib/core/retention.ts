import "server-only";

import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { loadInstanceRetention, ORGANISATION_RETENTION_SELECT, toRetentionSettings } from "@/lib/retention/settings";
import { withdrawRetentionNotices } from "@/lib/retention/notices";
import {
  AUDIT_RETENTION_MONTHS,
  INSTANCE_RETENTION_MONTHS,
  isOffered,
  validateEventRetention,
  validateOrganisationRetention,
  type OrganisationRetention,
  type RetentionSettingsError,
} from "@/lib/retention/policy";

/**
 * Changing retention policies (docs/RETENTION.md). Callers check access:
 * `org.retention` (owners) for the organisation's policy, `events.manage`
 * for one event's shorter period, the super-admin for the instance. Every
 * query here is scoped by the caller's organisation, so another tenant's
 * event is "not found".
 *
 * A change withdraws every notice that still has something left to remove,
 * including where an earlier part already went, so the daily job tells the
 * owners again under the new policy and waits another 14 days from that
 * delivery. Saving the same values again changes nothing and withdraws
 * nothing. Nothing is removed sooner than 14 days after the owners were told.
 */

export type RetentionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string; field?: RetentionSettingsError["field"]; reauthRequired?: boolean };

class Refusal extends Error {
  constructor(message: string, readonly field?: RetentionSettingsError["field"]) {
    super(message);
  }
}

function refuse(error: unknown): RetentionResult<never> {
  if (error instanceof Refusal) return { ok: false, error: error.message, field: error.field };
  throw error;
}

export type OrganisationRetentionContext = { organisationId: string; actorUserId: string };

/** Save the organisation's retention policy. Owners only (the caller checks `org.retention`). */
export async function updateOrganisationRetention(ctx: OrganisationRetentionContext, input: OrganisationRetention): Promise<RetentionResult<{ noticesWithdrawn: number }>> {
  let withdrawn = 0;
  try {
    await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ retentionGuestMonths: number | null; retentionAnswerMonths: number | null; retentionFeedbackTextMonths: number | null }>>`
        SELECT "retentionGuestMonths", "retentionAnswerMonths", "retentionFeedbackTextMonths" FROM "Organisation" WHERE "id" = ${ctx.organisationId} FOR UPDATE
      `;
      if (locked.length === 0) throw new Refusal("Organisation not found.");
      const before = locked[0]!;
      const instance = await loadInstanceRetention(tx);
      const invalid = validateOrganisationRetention(input, instance.retentionMaxGuestMonths);
      if (invalid) throw new Refusal(invalid.message, invalid.field);
      await tx.organisation.update({
        where: { id: ctx.organisationId },
        data: { retentionGuestMonths: input.guestMonths, retentionAnswerMonths: input.answerMonths, retentionFeedbackTextMonths: input.feedbackTextMonths },
      });
      const changed = before.retentionGuestMonths !== input.guestMonths
        || before.retentionAnswerMonths !== input.answerMonths
        || before.retentionFeedbackTextMonths !== input.feedbackTextMonths;
      if (changed) withdrawn = await withdrawRetentionNotices(tx, { organisationId: ctx.organisationId });
    });
  } catch (error) {
    return refuse(error);
  }
  await recordAuditEvent({
    action: "RETENTION_POLICY_UPDATED",
    actorUserId: ctx.actorUserId,
    organisationId: ctx.organisationId,
    targetType: "Organisation",
    targetId: ctx.organisationId,
    metadata: { guestMonths: input.guestMonths, answerMonths: input.answerMonths, feedbackTextMonths: input.feedbackTextMonths, noticesWithdrawn: withdrawn },
  });
  return { ok: true, data: { noticesWithdrawn: withdrawn } };
}

export const GROUPED_EVENT_RETENTION = "This event is part of an event group: it follows the organisation's retention policy and the group's end.";

/**
 * Give one event a shorter retention period, or clear it (null follows the
 * organisation). Never longer than the organisation's period; grouped
 * events always follow their group. Locks the event row.
 */
export async function updateEventRetention(ctx: OrganisationRetentionContext, eventId: string, months: number | null): Promise<RetentionResult> {
  try {
    await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ eventGroupId: string | null; retentionMonths: number | null }>>`
        SELECT "eventGroupId", "retentionMonths" FROM "Event" WHERE "id" = ${eventId} AND "organisationId" = ${ctx.organisationId} FOR UPDATE
      `;
      if (rows.length === 0) throw new Refusal("Event not found.");
      if (rows[0]!.eventGroupId && months != null) throw new Refusal(GROUPED_EVENT_RETENTION, "eventMonths");
      const [instance, organisation] = await Promise.all([
        loadInstanceRetention(tx),
        tx.organisation.findUniqueOrThrow({ where: { id: ctx.organisationId }, select: ORGANISATION_RETENTION_SELECT }),
      ]);
      const invalid = validateEventRetention(months, toRetentionSettings(instance.retentionMaxGuestMonths, organisation));
      if (invalid) throw new Refusal(invalid.message, invalid.field);
      await tx.event.update({ where: { id: eventId }, data: { retentionMonths: months } });
      if (rows[0]!.retentionMonths !== months) await withdrawRetentionNotices(tx, { eventId });
    });
  } catch (error) {
    return refuse(error);
  }
  await recordAuditEvent({
    action: "EVENT_RETENTION_UPDATED",
    actorUserId: ctx.actorUserId,
    organisationId: ctx.organisationId,
    targetType: "Event",
    targetId: eventId,
    metadata: { months },
  });
  return { ok: true, data: undefined };
}

export type InstanceRetentionInput = { retentionMaxGuestMonths: number | null; auditLogRetentionMonths: number | null };

/**
 * Super admin → Settings: the instance limit on guests' personal details
 * and the audit log retention. Changing the limit withdraws pending notices
 * in every organisation, so owners are told again before anything goes.
 */
export async function updateInstanceRetention(actorUserId: string, input: InstanceRetentionInput): Promise<RetentionResult<{ noticesWithdrawn: number }>> {
  if (input.retentionMaxGuestMonths != null && !isOffered(INSTANCE_RETENTION_MONTHS, input.retentionMaxGuestMonths)) {
    return { ok: false, error: "Choose one of the offered periods." };
  }
  if (input.auditLogRetentionMonths != null && !isOffered(AUDIT_RETENTION_MONTHS, input.auditLogRetentionMonths)) {
    return { ok: false, error: "Keep the audit log for at least 12 months." };
  }
  let withdrawn = 0;
  const previous = await prisma.$transaction(async (tx) => {
    const before = await loadInstanceRetention(tx);
    await tx.instanceSetting.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, ...input },
      update: input,
    });
    if (before.retentionMaxGuestMonths !== input.retentionMaxGuestMonths) {
      withdrawn = await withdrawRetentionNotices(tx, {});
    }
    return before;
  });
  await recordAuditEvent({
    action: "INSTANCE_RETENTION_UPDATED",
    actorUserId,
    targetType: "InstanceSetting",
    targetId: INSTANCE_SETTINGS_ID,
    metadata: {
      retentionMaxGuestMonths: input.retentionMaxGuestMonths,
      auditLogRetentionMonths: input.auditLogRetentionMonths,
      previousRetentionMaxGuestMonths: previous.retentionMaxGuestMonths,
      previousAuditLogRetentionMonths: previous.auditLogRetentionMonths,
      noticesWithdrawn: withdrawn,
    },
  });
  return { ok: true, data: { noticesWithdrawn: withdrawn } };
}
