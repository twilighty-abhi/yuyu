import type { RegistrationFieldType } from "@prisma/client";
import { ratingScale } from "@/components/event-dashboard/feedback/helpers";

/*
 * Pure aggregation for the machine API feedback summary (feedback:read).
 * Takes counts that were already grouped in the database and turns them
 * into one entry per question. It never receives a written answer: choice
 * values that match no option are folded into "Other" and text, email,
 * phone and date questions only report how many people answered.
 */

export type FeedbackSummaryField = { id: string; key: string; label: string; type: RegistrationFieldType; options: unknown };
/** One `GROUP BY fieldId, valueText, valueBool` row for a choice question. */
export type FeedbackChoiceRow = { fieldId: string; valueText: string | null; valueBool: boolean | null; count: number };
/** `AVG/MIN/MAX(valueNumber)` per number question. */
export type FeedbackNumberRow = { fieldId: string; average: number | null; min: number | null; max: number | null };

const CHOICE_TYPES: ReadonlySet<RegistrationFieldType> = new Set<RegistrationFieldType>(["SELECT", "RADIO", "MULTI_SELECT", "CHECKBOX"]);
export const OTHER_CHOICE_LABEL = "Other";

export function isFeedbackChoiceType(type: RegistrationFieldType) {
  return CHOICE_TYPES.has(type);
}

export function feedbackOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
}

function choiceCounts(field: FeedbackSummaryField, rows: FeedbackChoiceRow[]) {
  const own = rows.filter((row) => row.fieldId === field.id);
  if (field.type === "CHECKBOX") {
    const count = (value: boolean) => own.filter((row) => row.valueBool === value).reduce((sum, row) => sum + row.count, 0);
    return [{ label: "Yes", count: count(true) }, { label: "No", count: count(false) }];
  }
  const counts = new Map(feedbackOptions(field.options).map((option) => [option, 0]));
  let other = 0;
  for (const row of own) {
    const value = (row.valueText ?? "").trim();
    if (!value) continue;
    if (counts.has(value)) counts.set(value, counts.get(value)! + row.count);
    else other += row.count;
  }
  const choices = [...counts].map(([label, count]) => ({ label, count }));
  // An option literally named "Other" absorbs the unmatched answers rather than appearing twice.
  if (other > 0) {
    const existing = choices.find((choice) => choice.label === OTHER_CHOICE_LABEL);
    if (existing) existing.count += other;
    else choices.push({ label: OTHER_CHOICE_LABEL, count: other });
  }
  return choices;
}

/** Average, lowest and highest of the answers that match a numeric scale's options. */
function numericScaleStats(field: FeedbackSummaryField, choices: Array<{ label: string; count: number }>) {
  if (ratingScale({ type: field.type, options: feedbackOptions(field.options) })?.kind !== "numeric") return null;
  // Every option of a numeric scale is a number, so the folded "Other" row drops out here.
  const answered = choices
    .map((choice) => ({ value: Number(choice.label), count: choice.count }))
    .filter((choice) => Number.isFinite(choice.value) && choice.count > 0);
  const total = answered.reduce((sum, choice) => sum + choice.count, 0);
  if (total === 0) return null;
  return {
    average: answered.reduce((sum, choice) => sum + choice.value * choice.count, 0) / total,
    min: Math.min(...answered.map((choice) => choice.value)),
    max: Math.max(...answered.map((choice) => choice.value)),
  };
}

export function summariseFeedbackQuestions(
  fields: FeedbackSummaryField[],
  choiceRows: FeedbackChoiceRow[],
  answeredByField: ReadonlyMap<string, number>,
  numberRows: FeedbackNumberRow[],
) {
  return fields.map((field) => {
    const answered = answeredByField.get(field.id) ?? 0;
    const choices = isFeedbackChoiceType(field.type) ? choiceCounts(field, choiceRows) : null;
    let numeric: { average: number; min: number; max: number } | null = null;
    if (field.type === "NUMBER") {
      const row = numberRows.find((item) => item.fieldId === field.id);
      numeric = row && row.average !== null && row.min !== null && row.max !== null ? { average: row.average, min: row.min, max: row.max } : null;
    } else if (choices) {
      numeric = numericScaleStats(field, choices);
    }
    return { key: field.key, label: field.label, type: field.type, answered, choices, numeric };
  });
}
