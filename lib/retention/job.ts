import "server-only";

import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { enqueueRetentionNotice } from "@/lib/outbox";
import { formatDate } from "@/lib/format/datetime";
import { describeOperationalError } from "@/lib/redactSensitiveText";
import { logOpsError } from "@/lib/opsAlerts";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { RETENTION_HEARTBEAT_KEY } from "@/lib/operationalHeartbeat";
import { isAnonymisedEmail, ANONYMISED_EMAIL_DOMAIN } from "@/lib/personalData/placeholder";
import { runPolicyRetention } from "@/lib/personalData/run";
import type { PersonalDataClient } from "@/lib/personalData/types";
import { RETENTION_NOTICE_MAX_ITEMS, type RetentionNoticeItem } from "@/lib/email/retentionNotice";
import { loadInstanceRetention, ORGANISATION_RETENTION_SELECT, RETENTION_PROGRESS_SELECT, toRetentionSettings } from "@/lib/retention/settings";
import {
  NO_PROGRESS,
  RETENTION_NOTICE_MS,
  RETENTION_STAGES,
  noticeServed,
  STAGE_LABELS,
  addMonths,
  dueStages,
  effectivePeriods,
  hasAnyPeriod,
  needsNotice,
  pendingStages,
  removedAt,
  retentionSchedule,
  type RetentionPeriods,
  type RetentionProgress,
  type RetentionSettings,
  type RetentionStage,
  type RetentionTargetKind,
} from "@/lib/retention/policy";

/**
 * The daily retention job (docs/RETENTION.md, roadmap 2.3). It runs from the
 * one-minute scheduler pass (lib/outboxWorker.ts) but does work at most once
 * a day: a claim on its `OperationalHeartbeat` row lets one replica in, and
 * a pass that runs out of time hands over to the next minute's pass until
 * the day's work is done.
 *
 * Each day it:
 * 1. tells each organisation's owners, in one email, about every event,
 *    event group or series date that comes within 14 days of a removal, and
 *    records the notice (`RetentionState`, lib/retention/notices.ts); the
 *    outbox records when it reached an owner, and a notice not delivered
 *    within 14 days is sent again;
 * 2. removes what is due, never sooner than 14 days after that notice was
 *    delivered,
 *    through the personal data registry's `policy` handlers, in batches of
 *    RETENTION_BATCH rows, each batch in its own transaction under the
 *    target's row lock; counts, check-ins, status history and analytics
 *    stay;
 * 3. deletes audit log entries older than the instance's audit retention,
 *    when a super-admin set one.
 *
 * A pass that runs out of time records the last organisation it finished
 * (`OperationalHeartbeat.resumeAfter`), and the next pass resumes after it,
 * so a long day's work always moves forward.
 *
 * With no policy anywhere it finds nothing to do and only records its
 * heartbeat. It never throws into the scheduler and never fails email.
 */

export { RETENTION_HEARTBEAT_KEY };
const RUN_EVERY_MS = 24 * 60 * 60_000;
/** A claim older than this is taken over (a replica that died mid-pass); also the retry delay after a failed pass. */
const LEASE_MS = 10 * 60_000;
/** Rows one transaction changes. */
export const RETENTION_BATCH = 200;
/** How long one scheduler pass keeps working before handing over to the next minute's pass. */
export const RETENTION_PASS_BUDGET_MS = 15_000;
const AUDIT_BATCH = 5_000;
const placeholderSuffix = `@${ANONYMISED_EMAIL_DOMAIN}`;

export type RetentionRunResult = {
  /** Organisations whose owners were sent a notice. */
  notices: number;
  /** Targets something was removed from. */
  targets: number;
  /** Rows changed through the registry. */
  rows: number;
  auditEntriesDeleted: number;
  /** Targets that failed (logged; retried the next day). */
  failed: number;
  /** False when the pass ran out of time and the next pass carries on. */
  complete: boolean;
  /** The last organisation this pass finished (or the one it resumed after); the next pass resumes after it. */
  resumeAfter: string | null;
};

type Target = {
  kind: RetentionTargetKind;
  id: string;
  organisationId: string;
  title: string;
  timezone: string;
  anchor: Date;
  /** Only for events outside a group: its own shorter period. */
  eventMonths: number | null;
  periods: RetentionPeriods;
  progress: RetentionProgress;
  /** Rows were added after the guests were removed, so the guests stage runs again. */
  reopened: boolean;
};

type WorkItem = { target: Target; stages: RetentionStage[] };
type OrganisationPlan = { organisationId: string; notices: Target[]; work: WorkItem[] };

const ORGANISATION_SELECT = { id: true, ...ORGANISATION_RETENTION_SELECT } as const;

function targetWhere(target: Pick<Target, "kind" | "id">) {
  if (target.kind === "event") return { eventId: target.id };
  if (target.kind === "eventGroup") return { eventGroupId: target.id };
  return { eventInstanceId: target.id };
}

function minPeriod(periods: RetentionPeriods): number | null {
  const set = RETENTION_STAGES.map((stage) => periods[stage]).filter((months): months is number => months != null);
  return set.length > 0 ? Math.min(...set) : null;
}

/** Ended on or before this date, a target with this period could need a notice or a removal (a day's margin for month ends). */
function endedBy(now: Date, months: number) {
  return new Date(addMonths(new Date(now.getTime() + RETENTION_NOTICE_MS), -months).getTime() + 86_400_000);
}

function toProgress(row: RetentionProgress | null, reopened: boolean): RetentionProgress {
  if (!row) return NO_PROGRESS;
  return reopened ? { ...row, guestsRemovedAt: null } : row;
}

/** Targets whose guests were removed but that have gained rows since (an organiser added someone afterwards). */
async function reopenedTargets(organisationId: string): Promise<Set<string>> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT s."eventId" AS "id" FROM "RetentionState" s
    WHERE s."organisationId" = ${organisationId} AND s."eventId" IS NOT NULL AND s."guestsRemovedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "RSVP" r WHERE r."eventId" = s."eventId" AND r."createdAt" > s."guestsRemovedAt"
        AND (r."guestEmail" IS NULL OR r."guestEmail" <> 'removed+' || r."id" || ${placeholderSuffix}))
    UNION
    SELECT s."eventInstanceId" FROM "RetentionState" s
    WHERE s."organisationId" = ${organisationId} AND s."eventInstanceId" IS NOT NULL AND s."guestsRemovedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "RSVP" r WHERE r."eventInstanceId" = s."eventInstanceId" AND r."createdAt" > s."guestsRemovedAt"
        AND (r."guestEmail" IS NULL OR r."guestEmail" <> 'removed+' || r."id" || ${placeholderSuffix}))
    UNION
    SELECT s."eventGroupId" FROM "RetentionState" s
    WHERE s."organisationId" = ${organisationId} AND s."eventGroupId" IS NOT NULL AND s."guestsRemovedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "PassBooking" b WHERE b."eventGroupId" = s."eventGroupId" AND b."createdAt" > s."guestsRemovedAt"
        AND b."contactEmail" <> 'removed+' || b."id" || ${placeholderSuffix})
  `;
  return new Set(rows.map((row) => row.id));
}

/** Every target of one organisation that may need a notice or a removal now. */
async function loadTargets(organisationId: string, settings: RetentionSettings, now: Date): Promise<Target[]> {
  const eventPeriods = effectivePeriods(settings, "event");
  const groupPeriods = effectivePeriods(settings, "eventGroup");
  const occurrencePeriods = effectivePeriods(settings, "occurrence");
  const reopened = await reopenedTargets(organisationId);
  const targets: Target[] = [];

  // Events: those the organisation's periods reach, and those with their own shorter period.
  const eventMin = minPeriod(eventPeriods);
  const eventWhere = [
    ...(eventMin != null ? [{ endDateTime: { lte: endedBy(now, eventMin) } }] : []),
    { retentionMonths: { not: null }, eventGroupId: null, endDateTime: { lte: endedBy(now, 1) } },
  ];
  const events = await prisma.event.findMany({
    where: { organisationId, OR: eventWhere },
    select: { id: true, title: true, timezone: true, endDateTime: true, retentionMonths: true, eventGroupId: true, retentionState: { select: RETENTION_PROGRESS_SELECT } },
    orderBy: { endDateTime: "asc" },
  });

  // Groups: their own bookings and answers, and the end their events follow.
  const groupMin = minPeriod(groupPeriods);
  const groupIds = new Set(events.flatMap((event) => (event.eventGroupId ? [event.eventGroupId] : [])));
  const groups = await prisma.eventGroup.findMany({
    where: { organisationId, OR: [{ id: { in: [...groupIds] } }, ...(groupMin != null ? [{ endDateTime: { lte: endedBy(now, groupMin) } }] : [])] },
    select: { id: true, title: true, timezone: true, endDateTime: true, retentionState: { select: RETENTION_PROGRESS_SELECT } },
  });
  const lastEventEnds = groups.length > 0
    ? await prisma.event.groupBy({ by: ["eventGroupId"], where: { eventGroupId: { in: groups.map((group) => group.id) } }, _max: { endDateTime: true } })
    : [];
  const groupAnchors = new Map(groups.map((group) => {
    const last = lastEventEnds.find((row) => row.eventGroupId === group.id)?._max.endDateTime;
    return [group.id, last && last > group.endDateTime ? last : group.endDateTime];
  }));

  for (const event of events) {
    const anchor = event.eventGroupId ? groupAnchors.get(event.eventGroupId) : event.endDateTime;
    if (!anchor) continue;
    const eventMonths = event.eventGroupId ? null : event.retentionMonths;
    targets.push({
      kind: "event",
      id: event.id,
      organisationId,
      title: event.title,
      timezone: event.timezone,
      anchor,
      eventMonths,
      periods: effectivePeriods(settings, "event", eventMonths),
      progress: toProgress(event.retentionState, reopened.has(event.id)),
      reopened: reopened.has(event.id),
    });
  }
  if (hasAnyPeriod(groupPeriods)) {
    for (const group of groups) {
      targets.push({
        kind: "eventGroup",
        id: group.id,
        organisationId,
        title: group.title,
        timezone: group.timezone,
        anchor: groupAnchors.get(group.id) ?? group.endDateTime,
        eventMonths: null,
        periods: groupPeriods,
        progress: toProgress(group.retentionState, reopened.has(group.id)),
        reopened: reopened.has(group.id),
      });
    }
  }

  // Series dates: registrations only.
  if (occurrencePeriods.guests != null) {
    const occurrences = await prisma.eventInstance.findMany({
      where: { series: { organisationId }, endDateTime: { lte: endedBy(now, occurrencePeriods.guests) } },
      select: { id: true, startDateTime: true, endDateTime: true, series: { select: { title: true, timezone: true } }, retentionState: { select: RETENTION_PROGRESS_SELECT } },
      orderBy: { endDateTime: "asc" },
    });
    for (const occurrence of occurrences) {
      targets.push({
        kind: "occurrence",
        id: occurrence.id,
        organisationId,
        title: `${occurrence.series.title} (${formatDate(occurrence.startDateTime, occurrence.series.timezone)})`,
        timezone: occurrence.series.timezone,
        anchor: occurrence.endDateTime,
        eventMonths: null,
        periods: occurrencePeriods,
        progress: toProgress(occurrence.retentionState, reopened.has(occurrence.id)),
        reopened: reopened.has(occurrence.id),
      });
    }
  }
  return targets;
}

/** What one organisation needs today: notices to send and parts to remove. */
async function planOrganisation(organisation: { id: string; retentionGuestMonths: number | null; retentionAnswerMonths: number | null; retentionFeedbackTextMonths: number | null }, instanceMax: number | null, now: Date): Promise<OrganisationPlan> {
  const settings = toRetentionSettings(instanceMax, organisation);
  const plan: OrganisationPlan = { organisationId: organisation.id, notices: [], work: [] };
  for (const target of await loadTargets(organisation.id, settings, now)) {
    const schedule = retentionSchedule(target.anchor, target.periods, target.progress, now);
    if (pendingStages(schedule).length === 0) continue;
    if (needsNotice(schedule, target.progress, now)) {
      plan.notices.push(target);
      continue;
    }
    const stages = dueStages(schedule, target.progress, now);
    if (stages.length > 0) plan.work.push({ target, stages: RETENTION_STAGES.filter((stage) => stages.includes(stage)) });
  }
  return plan;
}

function idsOf(targets: Target[], kind: RetentionTargetKind) {
  return targets.filter((target) => target.kind === kind).map((target) => target.id);
}

/**
 * Record the notice for each target under a new batch id and queue one email
 * per owner carrying it. One transaction per organisation. Targets with a
 * row (a withdrawn notice, an undelivered one, or a part already removed)
 * get the new notice in place; the others get a new row.
 */
async function sendNotices(organisationId: string, targets: Target[], now: Date) {
  const items: RetentionNoticeItem[] = targets.map((target) => {
    const next = pendingStages(retentionSchedule(target.anchor, target.periods, { ...target.progress, noticeDeliveredAt: now }, now))[0]!;
    return { title: target.title.slice(0, 300) || "Untitled", date: formatDate(next.removeOn, target.timezone), what: STAGE_LABELS[next.stage] };
  });
  const noticeBatch = randomUUID();
  return prisma.$transaction(async (tx) => {
    const notice = { noticeAt: now, noticeBatch, noticeDeliveredAt: null };
    // Only rows with no standing notice: withdrawn, or queued RETENTION_NOTICE_DAYS ago and never delivered
    // (the same rule as needsNotice). A delivered or freshly queued notice is never replaced, so two passes
    // that race queue one email.
    const noStandingNotice = { noticeDeliveredAt: null, OR: [{ noticeAt: null }, { noticeAt: { lte: new Date(now.getTime() - RETENTION_NOTICE_MS) } }] };
    let recorded = 0;
    for (const [kind, field] of [["event", "eventId"], ["eventGroup", "eventGroupId"], ["occurrence", "eventInstanceId"]] as const) {
      const ids = idsOf(targets, kind);
      if (ids.length === 0) continue;
      recorded += (await tx.retentionState.updateMany({ where: { organisationId, [field]: { in: ids }, ...noStandingNotice }, data: notice })).count;
    }
    recorded += (await tx.retentionState.createMany({
      data: targets.map((target) => ({ organisationId, ...notice, ...targetWhere(target) })),
      skipDuplicates: true,
    })).count;
    if (recorded === 0) return 0;
    const owners = await tx.membership.findMany({
      where: { organisationId, role: "OWNER" },
      select: { userId: true, user: { select: { email: true } } },
      orderBy: { createdAt: "asc" },
    });
    let recipients = 0;
    for (const owner of owners) {
      const to = owner.user.email?.trim();
      if (!to || isAnonymisedEmail(to)) continue;
      await enqueueRetentionNotice(tx, {
        to,
        userId: owner.userId,
        organisationId,
        noticeBatch,
        items: items.slice(0, RETENTION_NOTICE_MAX_ITEMS),
        more: Math.max(0, items.length - RETENTION_NOTICE_MAX_ITEMS),
      });
      recipients += 1;
    }
    // No owner can receive email (every owner account was deleted or has no
    // address): nobody can be told, so the policy runs from today rather than
    // never (docs/RETENTION.md).
    if (recipients === 0) await tx.retentionState.updateMany({ where: { noticeBatch }, data: { noticeDeliveredAt: now } });
    // Counts only: never titles, names or addresses.
    await recordAuditEvent({
      client: tx,
      action: "RETENTION_NOTICE_QUEUED",
      organisationId,
      targetType: "Organisation",
      targetId: organisationId,
      metadata: { targets: recorded, recipients },
    });
    return recorded;
  }, { timeout: 30_000 });
}

/** Lock the target's row (and a group's events, FOR SHARE, in id order). False when it is gone or not the organisation's. */
async function lockTarget(tx: PersonalDataClient, target: Target) {
  if (target.kind === "event") {
    const rows = await tx.$queryRaw<unknown[]>`SELECT "id" FROM "Event" WHERE "id" = ${target.id} AND "organisationId" = ${target.organisationId} FOR UPDATE`;
    return rows.length > 0;
  }
  if (target.kind === "eventGroup") {
    const rows = await tx.$queryRaw<unknown[]>`SELECT "id" FROM "EventGroup" WHERE "id" = ${target.id} AND "organisationId" = ${target.organisationId} FOR UPDATE`;
    if (rows.length === 0) return false;
    // Group first, then its events in id order (docs/EVENT_GROUPS.md, "Locking").
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "eventGroupId" = ${target.id} ORDER BY "id" FOR SHARE`;
    return true;
  }
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT i."id" FROM "EventInstance" i JOIN "EventSeries" s ON s."id" = i."eventSeriesId"
    WHERE i."id" = ${target.id} AND s."organisationId" = ${target.organisationId}
    FOR UPDATE OF i
  `;
  return rows.length > 0;
}

/**
 * The stages still due for a target, re-read just before removing: the
 * policy may have changed since the plan (a change resets notices).
 */
async function stagesStillDue(item: WorkItem, now: Date): Promise<RetentionStage[]> {
  const [instance, organisation, event, state] = await Promise.all([
    loadInstanceRetention(),
    prisma.organisation.findUnique({ where: { id: item.target.organisationId }, select: ORGANISATION_RETENTION_SELECT }),
    item.target.kind === "event" ? prisma.event.findUnique({ where: { id: item.target.id }, select: { retentionMonths: true, eventGroupId: true } }) : null,
    prisma.retentionState.findUnique({ where: targetWhere(item.target), select: RETENTION_PROGRESS_SELECT }),
  ]);
  if (!organisation || !state) return [];
  const eventMonths = event && !event.eventGroupId ? event.retentionMonths : null;
  const periods = effectivePeriods(toRetentionSettings(instance.retentionMaxGuestMonths, organisation), item.target.kind, eventMonths);
  const progress = toProgress(state, item.target.reopened);
  const due = dueStages(retentionSchedule(item.target.anchor, periods, progress, now), progress, now);
  return item.stages.filter((stage) => due.includes(stage));
}

/** Remove the due parts of one target in batches. Returns rows changed and whether it finished in time. */
async function processTarget(item: WorkItem, now: Date, deadline: number): Promise<{ rows: number; complete: boolean }> {
  const { target } = item;
  let total = 0;
  for (const stage of await stagesStillDue(item, now)) {
    let rows = 0;
    let finished = false;
    while (!finished) {
      if (Date.now() >= deadline) {
        if (rows > 0) await auditRemoval(target, stage, rows, false);
        return { rows: total, complete: false };
      }
      const step = await prisma.$transaction(async (tx) => {
        if (!(await lockTarget(tx, target))) return null;
        const state = await tx.retentionState.findUnique({ where: targetWhere(target), select: RETENTION_PROGRESS_SELECT });
        // The notice must still stand (a policy change withdraws it) and have been delivered long enough ago.
        if (!state || !noticeServed(state, now)) return null;
        if (removedAt(toProgress(state, target.reopened), stage)) return { changed: 0, done: true };
        const result = await runPolicyRetention(tx, { target: target.kind, targetId: target.id, stage }, RETENTION_BATCH, now);
        if (result.done) {
          await tx.retentionState.update({
            where: targetWhere(target),
            data: stage === "guests"
              ? { guestsRemovedAt: now, answersRemovedAt: state.answersRemovedAt ?? now }
              : stage === "answers" ? { answersRemovedAt: now } : { feedbackTextRemovedAt: now },
          });
        }
        return result;
      }, { timeout: 30_000, maxWait: 10_000 });
      if (!step) return { rows: total, complete: true };
      rows += step.changed;
      total += step.changed;
      finished = step.done;
    }
    await auditRemoval(target, stage, rows, true);
  }
  return { rows: total, complete: true };
}

const AUDIT_TARGET_TYPE: Record<RetentionTargetKind, string> = { event: "Event", eventGroup: "EventGroup", occurrence: "EventInstance" };

/** Counts only: never names, addresses or answers. */
function auditRemoval(target: Target, stage: RetentionStage, rows: number, finished: boolean) {
  return recordAuditEvent({
    action: "RETENTION_PERSONAL_DATA_REMOVED",
    organisationId: target.organisationId,
    targetType: AUDIT_TARGET_TYPE[target.kind],
    targetId: target.id,
    metadata: { stage, rows, finished },
  });
}

/** Delete audit entries older than the instance's audit retention, in batches. */
async function purgeAuditLog(months: number, now: Date, deadline: number): Promise<{ deleted: number; complete: boolean }> {
  const cutoff = addMonths(now, -months);
  let deleted = 0;
  for (;;) {
    if (Date.now() >= deadline) return { deleted, complete: false };
    const count = await prisma.$executeRaw`
      DELETE FROM "AuditEvent" WHERE "id" IN (
        SELECT "id" FROM "AuditEvent" WHERE "createdAt" < ${sqlUtcTimestamp(cutoff)} LIMIT ${AUDIT_BATCH}
      )
    `;
    deleted += count;
    if (count < AUDIT_BATCH) return { deleted, complete: true };
  }
}

/**
 * One pass of the day's retention work. Exported for tests and for the
 * scheduler wrapper below; the caller holds the daily claim.
 */
export async function runRetentionWork(now: Date, deadline: number, resumeAfter: string | null = null): Promise<RetentionRunResult> {
  const result: RetentionRunResult = { notices: 0, targets: 0, rows: 0, auditEntriesDeleted: 0, failed: 0, complete: true, resumeAfter };
  const instance = await loadInstanceRetention();
  // With an instance limit every organisation is covered; otherwise only those with a period of their own or on an event.
  // A pass that handed over resumes after the last organisation it finished.
  const organisations = await prisma.organisation.findMany({
    where: {
      ...(resumeAfter ? { id: { gt: resumeAfter } } : {}),
      ...(instance.retentionMaxGuestMonths != null ? {} : {
        OR: [
          { retentionGuestMonths: { not: null } },
          { retentionAnswerMonths: { not: null } },
          { retentionFeedbackTextMonths: { not: null } },
          { events: { some: { retentionMonths: { not: null } } } },
        ],
      }),
    },
    select: ORGANISATION_SELECT,
    orderBy: { id: "asc" },
  });

  for (const organisation of organisations) {
    if (Date.now() >= deadline) {
      result.complete = false;
      break;
    }
    try {
      const plan = await planOrganisation(organisation, instance.retentionMaxGuestMonths, now);
      if (plan.notices.length > 0 && (await sendNotices(organisation.id, plan.notices, now)) > 0) result.notices += 1;
      for (const item of plan.work) {
        try {
          const done = await processTarget(item, now, deadline);
          result.rows += done.rows;
          if (done.rows > 0) result.targets += 1;
          if (!done.complete) {
            result.complete = false;
            break;
          }
        } catch (error) {
          result.failed += 1;
          logOpsError("[retention] removing personal details failed", { level: "error", source: "retention", title: "Retention policy removal failed", error, context: { kind: item.target.kind } });
        }
      }
      if (!result.complete) break;
    } catch (error) {
      result.failed += 1;
      logOpsError("[retention] planning an organisation failed", { level: "error", source: "retention", title: "Retention policy planning failed", error });
    }
    // Finished for today (a failure is retried the next day).
    result.resumeAfter = organisation.id;
  }

  if (result.complete && instance.auditLogRetentionMonths != null) {
    const purge = await purgeAuditLog(instance.auditLogRetentionMonths, now, deadline);
    result.auditEntriesDeleted = purge.deleted;
    if (!purge.complete) result.complete = false;
    if (purge.deleted > 0) {
      await recordAuditEvent({ action: "AUDIT_LOG_PURGED", metadata: { deleted: purge.deleted, olderThanMonths: instance.auditLogRetentionMonths } });
    }
  }
  return result;
}

/* ---------- The daily claim ---------- */

type HeartbeatDelegate = Pick<typeof prisma.operationalHeartbeat, "findUnique" | "update">;

function heartbeatDelegate(): HeartbeatDelegate | undefined {
  return (prisma as unknown as { operationalHeartbeat?: HeartbeatDelegate }).operationalHeartbeat;
}

/**
 * Take the day's run: only when the last complete run is a day old and no
 * other pass holds a fresh claim. Atomic, so one replica at a time.
 */
export async function claimRetentionRun(now: Date): Promise<boolean> {
  const staleClaim = sqlUtcTimestamp(new Date(now.getTime() - LEASE_MS));
  const lastDay = sqlUtcTimestamp(new Date(now.getTime() - RUN_EVERY_MS));
  const at = sqlUtcTimestamp(now);
  const rows = await prisma.$queryRaw<unknown[]>`
    INSERT INTO "OperationalHeartbeat" ("key", "lastStartedAt", "updatedAt")
    VALUES (${RETENTION_HEARTBEAT_KEY}, ${at}, ${at})
    ON CONFLICT ("key") DO UPDATE SET "lastStartedAt" = EXCLUDED."lastStartedAt", "updatedAt" = EXCLUDED."updatedAt"
    WHERE ("OperationalHeartbeat"."lastStartedAt" IS NULL OR "OperationalHeartbeat"."lastStartedAt" < ${staleClaim})
      AND ("OperationalHeartbeat"."lastSucceededAt" IS NULL OR "OperationalHeartbeat"."lastSucceededAt" < ${lastDay})
    RETURNING "key"
  `;
  return rows.length > 0;
}

/**
 * The scheduler entry point, called every minute. Cheap when the day's run
 * is done (one read); otherwise claims, works for up to
 * RETENTION_PASS_BUDGET_MS and records the heartbeat: success (the
 * `lastSent` column holds targets changed and `lastFailed` failed targets),
 * a hand-over to the next pass, or a failure retried after the claim
 * expires. Never throws.
 */
export async function runRetentionPolicies(options: { now?: Date; budgetMs?: number } = {}): Promise<RetentionRunResult | null> {
  const now = options.now ?? new Date();
  const heartbeat = heartbeatDelegate();
  if (!heartbeat) return null;
  try {
    const row = await heartbeat.findUnique({ where: { key: RETENTION_HEARTBEAT_KEY }, select: { lastSucceededAt: true } });
    if (row?.lastSucceededAt && row.lastSucceededAt.getTime() > now.getTime() - RUN_EVERY_MS) return null;
    if (!(await claimRetentionRun(now))) return null;
  } catch (error) {
    logOpsError("[retention] could not claim the daily run", { level: "warning", source: "retention", title: "Retention job could not start", error });
    return null;
  }
  try {
    // Read after the claim, so it is the cursor the previous pass left.
    const claimed = await heartbeat.findUnique({ where: { key: RETENTION_HEARTBEAT_KEY }, select: { resumeAfter: true } });
    const result = await runRetentionWork(now, Date.now() + (options.budgetMs ?? RETENTION_PASS_BUDGET_MS), claimed?.resumeAfter ?? null);
    await heartbeat.update({
      where: { key: RETENTION_HEARTBEAT_KEY },
      data: result.complete
        ? { lastSucceededAt: new Date(), lastSent: result.targets, lastFailed: result.failed, lastError: null, resumeAfter: null }
        // Hand over: release the claim so the next minute's pass resumes after the last organisation it finished.
        : { lastStartedAt: null, resumeAfter: result.resumeAfter },
    });
    return result;
  } catch (error) {
    // Keep the claim: the next attempt waits for it to expire (LEASE_MS).
    await heartbeat.update({ where: { key: RETENTION_HEARTBEAT_KEY }, data: { lastError: describeOperationalError(error) } }).catch(() => undefined);
    logOpsError("[retention] the daily retention job failed", { level: "error", source: "retention", title: "Retention job failed", error });
    return null;
  }
}
