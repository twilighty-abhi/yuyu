import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { feedbackResponseSchema } from "@/lib/api/v1/schemas";
import { isFeedbackChoiceType, summariseFeedbackQuestions } from "@/lib/api/v1/feedbackSummary";

/*
 * Feedback totals for the machine API (feedback:read). Every query is scoped
 * to the feedback form of an event already resolved inside the
 * organisation, and reads grouped counts and numbers only: never valueText
 * outside a GROUP BY on choice questions, never the response's RSVP or
 * certificate token, so responses stay anonymous and no written answer
 * leaves Yuyu.
 */

const EMPTY = { hasForm: false, isOpen: false, responseCount: 0, lastResponseAt: null, questions: [] };

/** null when the event is not this organisation's. */
export async function getApiFeedbackSummary(organisationId: string, eventId: string) {
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId },
    select: {
      feedbackForm: {
        select: {
          id: true,
          isOpen: true,
          fields: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, key: true, label: true, type: true, options: true } },
        },
      },
    },
  });
  if (!event) return null;
  const form = event.feedbackForm;
  if (!form) return feedbackResponseSchema.parse({ data: EMPTY });

  const fieldIds = form.fields.map((field) => field.id);
  const choiceIds = form.fields.filter((field) => isFeedbackChoiceType(field.type)).map((field) => field.id);
  const numberIds = form.fields.filter((field) => field.type === "NUMBER").map((field) => field.id);
  const scope = { response: { formId: form.id } };

  const [totals, answered, choiceGroups, numberGroups] = await Promise.all([
    prisma.eventFeedbackResponse.aggregate({ where: { formId: form.id }, _count: { _all: true }, _max: { submittedAt: true } }),
    fieldIds.length
      ? prisma.$queryRaw<Array<{ fieldId: string; count: number }>>`
          SELECT a."fieldId", COUNT(DISTINCT a."responseId")::int AS "count"
          FROM "EventFeedbackAnswer" a
          JOIN "EventFeedbackResponse" fr ON fr."id" = a."responseId"
          WHERE fr."formId" = ${form.id} AND a."fieldId" IN (${Prisma.join(fieldIds)})
            AND (a."valueBool" IS NOT NULL OR a."valueNumber" IS NOT NULL OR a."valueDate" IS NOT NULL
                 OR btrim(COALESCE(a."valueText", '')) <> '')
          GROUP BY a."fieldId"
        `
      : Promise.resolve([]),
    choiceIds.length
      ? prisma.eventFeedbackAnswer.groupBy({ by: ["fieldId", "valueText", "valueBool"], where: { ...scope, fieldId: { in: choiceIds } }, _count: { _all: true } })
      : Promise.resolve([]),
    numberIds.length
      ? prisma.eventFeedbackAnswer.groupBy({
          by: ["fieldId"],
          where: { ...scope, fieldId: { in: numberIds }, valueNumber: { not: null } },
          _avg: { valueNumber: true },
          _min: { valueNumber: true },
          _max: { valueNumber: true },
        })
      : Promise.resolve([]),
  ]);

  const questions = summariseFeedbackQuestions(
    form.fields,
    choiceGroups.map((row) => ({ fieldId: row.fieldId ?? "", valueText: row.valueText, valueBool: row.valueBool, count: row._count._all })),
    new Map(answered.map((row) => [row.fieldId, row.count])),
    numberGroups.map((row) => ({ fieldId: row.fieldId ?? "", average: row._avg.valueNumber, min: row._min.valueNumber, max: row._max.valueNumber })),
  );
  return feedbackResponseSchema.parse({
    data: {
      hasForm: true,
      isOpen: form.isOpen,
      responseCount: totals._count._all,
      lastResponseAt: totals._max.submittedAt?.toISOString() ?? null,
      questions,
    },
  });
}
