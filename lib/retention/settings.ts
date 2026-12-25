import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import type { PersonalDataClient } from "@/lib/personalData/types";
import {
  NO_PROGRESS,
  effectivePeriods,
  hasAnyPeriod,
  pendingStages,
  retentionSchedule,
  type RetentionPeriods,
  type RetentionProgress,
  type RetentionSettings,
  type RetentionTargetKind,
  type StageSchedule,
} from "@/lib/retention/policy";

/**
 * Reading retention settings and schedules (docs/RETENTION.md). Every query
 * is scoped by the caller's organisation: callers check access first.
 */

export type InstanceRetention = { retentionMaxGuestMonths: number | null; auditLogRetentionMonths: number | null };

export async function loadInstanceRetention(client: PersonalDataClient = prisma): Promise<InstanceRetention> {
  const row = await client.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { retentionMaxGuestMonths: true, auditLogRetentionMonths: true },
  });
  return { retentionMaxGuestMonths: row?.retentionMaxGuestMonths ?? null, auditLogRetentionMonths: row?.auditLogRetentionMonths ?? null };
}

export const ORGANISATION_RETENTION_SELECT = { retentionGuestMonths: true, retentionAnswerMonths: true, retentionFeedbackTextMonths: true } as const;

export function toRetentionSettings(
  instanceMaxGuestMonths: number | null,
  organisation: { retentionGuestMonths: number | null; retentionAnswerMonths: number | null; retentionFeedbackTextMonths: number | null },
): RetentionSettings {
  return {
    instanceMaxGuestMonths,
    organisation: {
      guestMonths: organisation.retentionGuestMonths,
      answerMonths: organisation.retentionAnswerMonths,
      feedbackTextMonths: organisation.retentionFeedbackTextMonths,
    },
  };
}

export async function loadRetentionSettings(organisationId: string, client: PersonalDataClient = prisma): Promise<RetentionSettings | null> {
  const [instance, organisation] = await Promise.all([
    loadInstanceRetention(client),
    client.organisation.findUnique({ where: { id: organisationId }, select: ORGANISATION_RETENTION_SELECT }),
  ]);
  return organisation ? toRetentionSettings(instance.retentionMaxGuestMonths, organisation) : null;
}

export const RETENTION_PROGRESS_SELECT = { noticeAt: true, noticeDeliveredAt: true, answersRemovedAt: true, feedbackTextRemovedAt: true, guestsRemovedAt: true } as const;

/** When a group counts as over: its own end, or its last event's end if that is later. */
export async function groupAnchor(client: PersonalDataClient, groupId: string): Promise<Date | null> {
  const group = await client.eventGroup.findUnique({ where: { id: groupId }, select: { endDateTime: true } });
  if (!group) return null;
  const last = await client.event.aggregate({ where: { eventGroupId: groupId }, _max: { endDateTime: true } });
  const eventEnd = last._max.endDateTime;
  return eventEnd && eventEnd > group.endDateTime ? eventEnd : group.endDateTime;
}

export type TargetRetention = {
  kind: RetentionTargetKind;
  anchor: Date;
  periods: RetentionPeriods;
  progress: RetentionProgress;
  schedule: StageSchedule[];
  /** The soonest part still to remove, or null when nothing is scheduled. */
  next: StageSchedule | null;
};

function describe(kind: RetentionTargetKind, anchor: Date, periods: RetentionPeriods, progress: RetentionProgress | null, now: Date): TargetRetention {
  const known = progress ?? NO_PROGRESS;
  const schedule = retentionSchedule(anchor, periods, known, now);
  return { kind, anchor, periods, progress: known, schedule, next: pendingStages(schedule)[0] ?? null };
}

/**
 * The retention schedule of one event in the organisation, for its
 * dashboard: a grouped event follows its group's end and the organisation's
 * periods; any other event may have its own shorter period. Null when the
 * event is not in the organisation or nothing applies.
 */
export async function getEventRetention(organisationId: string, eventId: string, now: Date = new Date()): Promise<TargetRetention | null> {
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId },
    select: { endDateTime: true, retentionMonths: true, eventGroupId: true, retentionState: { select: RETENTION_PROGRESS_SELECT } },
  });
  if (!event) return null;
  const settings = await loadRetentionSettings(organisationId);
  if (!settings) return null;
  const anchor = event.eventGroupId ? await groupAnchor(prisma, event.eventGroupId) : event.endDateTime;
  const periods = effectivePeriods(settings, "event", event.eventGroupId ? null : event.retentionMonths);
  if (!anchor || (!hasAnyPeriod(periods) && !event.retentionState)) return null;
  return describe("event", anchor, periods, event.retentionState, now);
}

/** The retention schedule of one event group in the organisation (its bookings and answers). */
export async function getGroupRetention(organisationId: string, groupId: string, now: Date = new Date()): Promise<TargetRetention | null> {
  const group = await prisma.eventGroup.findFirst({ where: { id: groupId, organisationId }, select: { id: true, retentionState: { select: RETENTION_PROGRESS_SELECT } } });
  if (!group) return null;
  const settings = await loadRetentionSettings(organisationId);
  const anchor = await groupAnchor(prisma, groupId);
  if (!settings || !anchor) return null;
  const periods = effectivePeriods(settings, "eventGroup");
  if (!hasAnyPeriod(periods) && !group.retentionState) return null;
  return describe("eventGroup", anchor, periods, group.retentionState, now);
}
