import "server-only";

import { RsvpStatus, type Prisma, type RegistrationFieldType } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { dayIndexFromIso, signupTimelineFromDays, summariseChoiceCounts } from "@/components/event-dashboard/analytics/metrics";
import { isChoiceSummaryField, isRatingField, isTextField, RATING_DOTS, ratingDistribution, ratingScale, type FeedbackInsights } from "@/components/event-dashboard/feedback/helpers";
import { sqlTimeZone } from "@/lib/eventDashboard/timing";

/*
 * Aggregate feedback insights for the event dashboard. Every query is scoped to
 * one feedback form (whose event was already resolved inside the organisation)
 * and reads only answer values: never the RSVP, attendee identity or
 * certificate token, so responses stay anonymous. The response rate's
 * checked-in figure is a separate count of the event's guests, never joined
 * to the responses.
 */

export type InsightField = { id: string; label: string; type: RegistrationFieldType; options: string[] };

const RECENT_TEXT_ANSWERS = 3;

/** Responses per day are counted up to `now`, from the first to the latest one; `eventId` and `timeZone` come from the resolved event. */
export type InsightScope = { eventId: string; timeZone: string; now: Date };

export async function loadFeedbackInsights(formId: string, fields: InsightField[], scopeOf: InsightScope): Promise<FeedbackInsights> {
  const ratingFields = fields.filter(isRatingField);
  const textFields = fields.filter(isTextField);
  const choiceFields = fields.filter(isChoiceSummaryField);
  const choiceIds = choiceFields.map((field) => field.id);
  const scope = { response: { formId } };
  const zone = await sqlTimeZone(scopeOf.timeZone);

  const [responseCount, ratingGroups, textResults, choiceGroups, choiceAnswered, days, checkedIn] = await Promise.all([
    prisma.eventFeedbackResponse.count({ where: { formId } }),
    ratingFields.length
      ? prisma.eventFeedbackAnswer.groupBy({
          by: ["fieldId", "valueText"],
          where: { ...scope, fieldId: { in: ratingFields.map((field) => field.id) }, valueText: { not: null } },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    Promise.all(textFields.map(async (field) => {
      const where = { ...scope, fieldId: field.id, AND: [{ valueText: { not: null } }, { NOT: { valueText: "" } }] } satisfies Prisma.EventFeedbackAnswerWhereInput;
      const [total, recent] = await Promise.all([
        prisma.eventFeedbackAnswer.count({ where }),
        prisma.eventFeedbackAnswer.findMany({
          where,
          select: { valueText: true },
          orderBy: [{ response: { submittedAt: "desc" } }, { createdAt: "desc" }],
          take: RECENT_TEXT_ANSWERS,
        }),
      ]);
      return { field, total, recent: recent.map((answer) => answer.valueText?.trim() ?? "").filter(Boolean) };
    })),
    choiceIds.length
      ? prisma.eventFeedbackAnswer.groupBy({ by: ["fieldId", "valueText", "valueBool"], where: { ...scope, fieldId: { in: choiceIds } }, _count: { _all: true } })
      : Promise.resolve([]),
    choiceIds.length
      ? prisma.$queryRaw<Array<{ fieldId: string; count: number }>>`
          SELECT a."fieldId", COUNT(DISTINCT a."responseId")::int AS "count"
          FROM "EventFeedbackAnswer" a
          JOIN "EventFeedbackResponse" fr ON fr."id" = a."responseId"
          WHERE fr."formId" = ${formId} AND a."fieldId" = ANY(${choiceIds})
            AND (a."valueBool" IS NOT NULL OR btrim(COALESCE(a."valueText", '')) <> '')
          GROUP BY a."fieldId"
        `
      : Promise.resolve([]),
    prisma.$queryRaw<Array<{ day: string; count: number; first: number }>>`
      SELECT to_char(((fr."submittedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date, 'YYYY-MM-DD') AS "day",
        COUNT(*)::int AS "count",
        (EXTRACT(EPOCH FROM MIN(fr."submittedAt")) * 1000)::float8 AS "first"
      FROM "EventFeedbackResponse" fr
      WHERE fr."formId" = ${formId} AND fr."submittedAt" <= ${sqlUtcTimestamp(scopeOf.now)}
      GROUP BY 1
    `,
    prisma.rSVP.count({ where: { eventId: scopeOf.eventId, status: RsvpStatus.CONFIRMED, isCrew: false, checkedInAt: { not: null } } }),
  ]);

  const ratings = ratingFields.map((field) => {
    const counts: Record<string, number> = {};
    for (const group of ratingGroups) {
      if (group.fieldId !== field.id || group.valueText == null) continue;
      const key = group.valueText.trim();
      counts[key] = (counts[key] ?? 0) + group._count._all;
    }
    return { fieldId: field.id, label: field.label, ...ratingDistribution(field.options, counts, RATING_DOTS, ratingScale(field) ?? undefined) };
  });

  const texts = textResults.map(({ field, total, recent }) => ({ fieldId: field.id, label: field.label, total, recent }));
  const choices = summariseChoiceCounts(
    choiceFields,
    choiceGroups.map((row) => ({ fieldId: row.fieldId ?? "", valueText: row.valueText, valueBool: row.valueBool, count: row._count._all })),
    new Map(choiceAnswered.map((row) => [row.fieldId, row.count])),
  );
  // The chart runs from the first to the latest response (up to now), so a form closed long ago isn't squeezed.
  const dayCounts = days.map((row) => ({ day: dayIndexFromIso(row.day), count: row.count, first: Math.round(row.first) }));
  const latest = dayCounts.reduce((last, row) => Math.max(last, row.first), 0);
  const timeline = dayCounts.length ? signupTimelineFromDays(dayCounts, new Date(latest), zone) : null;
  return { responseCount, ratings, texts, choices, timeline, checkedIn };
}
