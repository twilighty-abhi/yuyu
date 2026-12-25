/*
 * Retention policies (docs/RETENTION.md, roadmap item 2.3): the pure rules.
 * Which periods can be chosen, which period applies to an event, an event
 * group or a series date, and when each part of its guests' personal details
 * is removed. No database or server imports, so the settings forms, the
 * dashboard and the daily job share one copy of the rules.
 *
 * Three parts are removed, each at its own time after the event ends:
 * - `answers`: answers to registration (or event-group) questions;
 * - `feedbackText`: free-text, email and phone answers to feedback questions;
 * - `guests`: everything else that names a guest. Registrations and bookings
 *   are anonymised through the personal data registry (their answers go with
 *   them), private-event guest lists are deleted, and certificates stop
 *   working. Counts, check-ins, status history and analytics stay.
 *
 * Nothing is removed until the organisation's owners' notice was delivered at
 * least RETENTION_NOTICE_DAYS days before (docs/DECISIONS.md, 2026-12-25).
 */

/** Periods an owner can choose for guests' personal details; null is off. */
export const GUEST_RETENTION_MONTHS = [3, 6, 12, 24, 36] as const;
/** Periods for answers and feedback text, which may go sooner, and for one event's shorter period. */
export const EARLY_RETENTION_MONTHS = [1, 3, 6, 12, 24, 36] as const;
/** The instance limit a super-admin can set (the same periods as an organisation's). */
export const INSTANCE_RETENTION_MONTHS = GUEST_RETENTION_MONTHS;
/** Audit log retention: at least a year. */
export const AUDIT_RETENTION_MONTHS = [12, 24, 36, 60, 84] as const;
/** Owners are told this many days before anything is removed. */
export const RETENTION_NOTICE_DAYS = 14;

const DAY_MS = 86_400_000;
export const RETENTION_NOTICE_MS = RETENTION_NOTICE_DAYS * DAY_MS;

export const RETENTION_STAGES = ["answers", "feedbackText", "guests"] as const;
export type RetentionStage = (typeof RETENTION_STAGES)[number];

/** What a retention policy applies to. Grouped events follow their group's end. */
export type RetentionTargetKind = "event" | "eventGroup" | "occurrence";

export type OrganisationRetention = {
  guestMonths: number | null;
  answerMonths: number | null;
  feedbackTextMonths: number | null;
};

export type RetentionSettings = {
  /** Super-admin limit; null for none. */
  instanceMaxGuestMonths: number | null;
  organisation: OrganisationRetention;
};

export type RetentionPeriods = Record<RetentionStage, number | null>;

export function isOffered(list: readonly number[], value: unknown): value is number {
  return typeof value === "number" && list.includes(value);
}

function minOf(...values: Array<number | null | undefined>): number | null {
  const set = values.filter((value): value is number => typeof value === "number");
  return set.length > 0 ? Math.min(...set) : null;
}

/**
 * The longest an organisation may keep guests' personal details: its own
 * setting capped by the instance limit. With the organisation's setting off
 * and an instance limit set, the limit applies: it is a maximum for every
 * organisation (docs/DECISIONS.md, 2026-12-25).
 */
export function organisationGuestMonths(settings: RetentionSettings): number | null {
  return minOf(settings.instanceMaxGuestMonths, settings.organisation.guestMonths);
}

/**
 * The period of each part for one target. `eventMonths` is an event's own
 * shorter period (ignored for groups, series dates and grouped events).
 * Answers never outlast the rest; feedback text is removed only when the
 * organisation chose a period for it, since anonymised feedback no longer
 * names anyone. Series dates have no registration questions or feedback.
 */
export function effectivePeriods(settings: RetentionSettings, kind: RetentionTargetKind, eventMonths: number | null = null): RetentionPeriods {
  const own = kind === "event" ? eventMonths : null;
  const guests = minOf(organisationGuestMonths(settings), own);
  const answers = kind === "occurrence" ? null : minOf(guests, settings.organisation.answerMonths);
  const feedbackText = kind === "event" && settings.organisation.feedbackTextMonths != null ? minOf(settings.organisation.feedbackTextMonths, own) : null;
  return { answers, feedbackText, guests };
}

export function hasAnyPeriod(periods: RetentionPeriods) {
  return RETENTION_STAGES.some((stage) => periods[stage] != null);
}

/**
 * `months` calendar months after `date`, in UTC. The day is clamped to the
 * end of a shorter month (31 January + 1 month is 28 or 29 February).
 */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

export type RetentionProgress = {
  /** When the owners' notice was queued; null when none stands. */
  noticeAt: Date | null;
  /** When that notice reached an owner. The 14 days run from here. */
  noticeDeliveredAt: Date | null;
  answersRemovedAt: Date | null;
  feedbackTextRemovedAt: Date | null;
  guestsRemovedAt: Date | null;
};

export const NO_PROGRESS: RetentionProgress = { noticeAt: null, noticeDeliveredAt: null, answersRemovedAt: null, feedbackTextRemovedAt: null, guestsRemovedAt: null };

export function removedAt(progress: RetentionProgress, stage: RetentionStage): Date | null {
  if (stage === "answers") return progress.answersRemovedAt ?? progress.guestsRemovedAt;
  if (stage === "feedbackText") return progress.feedbackTextRemovedAt;
  return progress.guestsRemovedAt;
}

export type StageSchedule = {
  stage: RetentionStage;
  months: number;
  /** When the policy makes it due: the anchor plus the period. */
  dueAt: Date;
  /** When it will actually be removed: never sooner than RETENTION_NOTICE_DAYS after the owners' notice. */
  removeOn: Date;
  removedAt: Date | null;
};

/**
 * Each scheduled part with its dates. `anchor` is when the event (or the
 * group, or the series date) ended. Until the owners' notice has been
 * delivered, the removal date assumes it is delivered now, so the date shown
 * is never sooner than the job could act.
 */
export function retentionSchedule(anchor: Date, periods: RetentionPeriods, progress: RetentionProgress, now: Date): StageSchedule[] {
  const schedule: StageSchedule[] = [];
  for (const stage of RETENTION_STAGES) {
    const months = periods[stage];
    if (months == null) continue;
    const dueAt = addMonths(anchor, months);
    const told = progress.noticeDeliveredAt ?? new Date(Math.max(now.getTime(), dueAt.getTime() - RETENTION_NOTICE_MS));
    const removeOn = new Date(Math.max(dueAt.getTime(), told.getTime() + RETENTION_NOTICE_MS));
    schedule.push({ stage, months, dueAt, removeOn, removedAt: removedAt(progress, stage) });
  }
  return schedule;
}

/** The parts still to remove, soonest first. */
export function pendingStages(schedule: StageSchedule[]) {
  return schedule.filter((item) => !item.removedAt).sort((a, b) => a.removeOn.getTime() - b.removeOn.getTime());
}

/**
 * Whether the owners should be told now: something becomes due within the
 * notice period and no notice stands. A notice that was queued but has not
 * been delivered within RETENTION_NOTICE_DAYS (the outbox gave up, or no
 * owner could receive it) is sent again.
 */
export function needsNotice(schedule: StageSchedule[], progress: RetentionProgress, now: Date) {
  if (progress.noticeDeliveredAt) return false;
  if (progress.noticeAt && progress.noticeAt.getTime() + RETENTION_NOTICE_MS > now.getTime()) return false;
  return pendingStages(schedule).some((item) => item.dueAt.getTime() - RETENTION_NOTICE_MS <= now.getTime());
}

/** Whether the owners' notice was delivered at least RETENTION_NOTICE_DAYS before `now`. */
export function noticeServed(progress: Pick<RetentionProgress, "noticeDeliveredAt">, now: Date) {
  return progress.noticeDeliveredAt != null && progress.noticeDeliveredAt.getTime() + RETENTION_NOTICE_MS <= now.getTime();
}

/** The parts the job may remove now: due, and the owners' notice was delivered long enough ago. */
export function dueStages(schedule: StageSchedule[], progress: RetentionProgress, now: Date): RetentionStage[] {
  if (!noticeServed(progress, now)) return [];
  return pendingStages(schedule).filter((item) => item.dueAt.getTime() <= now.getTime()).map((item) => item.stage);
}

/* ---------- Choosing periods ---------- */

/** The guest periods an owner may choose under the instance limit. */
export function guestOptions(instanceMaxGuestMonths: number | null): number[] {
  return GUEST_RETENTION_MONTHS.filter((months) => instanceMaxGuestMonths == null || months <= instanceMaxGuestMonths);
}

/** The periods for answers or feedback text, never longer than the guest period that applies. */
export function earlyOptions(limit: number | null): number[] {
  return EARLY_RETENTION_MONTHS.filter((months) => limit == null || months <= limit);
}

export type RetentionSettingsError = { field: "guestMonths" | "answerMonths" | "feedbackTextMonths" | "eventMonths"; message: string };

export function monthsLabel(months: number) {
  return months === 1 ? "1 month" : `${months} months`;
}

/** Checks an organisation's choice against the offered periods and the instance limit. */
export function validateOrganisationRetention(value: OrganisationRetention, instanceMaxGuestMonths: number | null): RetentionSettingsError | null {
  if (value.guestMonths != null && !isOffered(guestOptions(instanceMaxGuestMonths), value.guestMonths)) {
    return {
      field: "guestMonths",
      message: instanceMaxGuestMonths != null && isOffered(GUEST_RETENTION_MONTHS, value.guestMonths)
        ? `This instance keeps guests' personal details for at most ${monthsLabel(instanceMaxGuestMonths)}.`
        : "Choose one of the offered periods.",
    };
  }
  const limit = minOf(instanceMaxGuestMonths, value.guestMonths);
  if (value.answerMonths != null && !isOffered(earlyOptions(limit), value.answerMonths)) {
    return { field: "answerMonths", message: "Registration answers can go sooner than the rest of guests' details, never later." };
  }
  if (value.feedbackTextMonths != null && !isOffered(EARLY_RETENTION_MONTHS, value.feedbackTextMonths)) {
    return { field: "feedbackTextMonths", message: "Choose one of the offered periods." };
  }
  return null;
}

/** Checks one event's shorter period: offered, and never longer than the organisation's. */
export function validateEventRetention(eventMonths: number | null, settings: RetentionSettings): RetentionSettingsError | null {
  if (eventMonths == null) return null;
  const limit = organisationGuestMonths(settings);
  if (!isOffered(earlyOptions(limit), eventMonths)) {
    return {
      field: "eventMonths",
      message: limit != null && isOffered(EARLY_RETENTION_MONTHS, eventMonths)
        ? `An event can only be shorter than the organisation's ${monthsLabel(limit)}.`
        : "Choose one of the offered periods.",
    };
  }
  return null;
}

export const STAGE_LABELS: Record<RetentionStage, string> = {
  answers: "Registration answers",
  feedbackText: "Feedback free text",
  guests: "Guests' personal details",
};
