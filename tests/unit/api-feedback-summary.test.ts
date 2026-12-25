import { describe, expect, it } from "vitest";
import { summariseFeedbackQuestions, type FeedbackSummaryField } from "@/lib/api/v1/feedbackSummary";

const fields: FeedbackSummaryField[] = [
  { id: "f_rating", key: "overall", label: "Overall", type: "RADIO", options: ["1", "2", "3", "4", "5"] },
  { id: "f_words", key: "venue", label: "Venue", type: "SELECT", options: ["Excellent", "Good", "Poor"] },
  { id: "f_multi", key: "topics", label: "Topics", type: "MULTI_SELECT", options: ["Electronics", "Woodwork"] },
  { id: "f_check", key: "again", label: "Again?", type: "CHECKBOX", options: null },
  { id: "f_number", key: "hours", label: "Hours", type: "NUMBER", options: null },
  { id: "f_text", key: "comments", label: "Comments", type: "TEXTAREA", options: null },
  { id: "f_email", key: "contact", label: "Contact", type: "EMAIL", options: null },
  { id: "f_date", key: "when", label: "When", type: "DATE", options: null },
];

describe("machine API feedback summary", () => {
  const questions = summariseFeedbackQuestions(
    fields,
    [
      { fieldId: "f_rating", valueText: "5", valueBool: null, count: 3 },
      { fieldId: "f_rating", valueText: "2", valueBool: null, count: 1 },
      { fieldId: "f_words", valueText: "Good", valueBool: null, count: 2 },
      { fieldId: "f_multi", valueText: "Electronics", valueBool: null, count: 4 },
      { fieldId: "f_multi", valueText: "A private typed answer", valueBool: null, count: 1 },
      { fieldId: "f_multi", valueText: "  ", valueBool: null, count: 2 },
      { fieldId: "f_check", valueText: null, valueBool: true, count: 5 },
      { fieldId: "f_check", valueText: null, valueBool: false, count: 1 },
    ],
    new Map([["f_rating", 4], ["f_words", 2], ["f_multi", 4], ["f_check", 6], ["f_number", 2], ["f_text", 3], ["f_email", 1]]),
    [{ fieldId: "f_number", average: 2.5, min: 1, max: 4 }],
  );
  const byKey = new Map(questions.map((question) => [question.key, question]));

  it("lists every question in form order, answered or not", () => {
    expect(questions.map((question) => question.key)).toEqual(fields.map((field) => field.key));
    expect(byKey.get("when")).toEqual({ key: "when", label: "When", type: "DATE", answered: 0, choices: null, numeric: null });
  });

  it("counts every option, and averages a numeric scale", () => {
    expect(byKey.get("overall")?.choices).toEqual([
      { label: "1", count: 0 }, { label: "2", count: 1 }, { label: "3", count: 0 }, { label: "4", count: 0 }, { label: "5", count: 3 },
    ]);
    expect(byKey.get("overall")?.numeric).toEqual({ average: 4.25, min: 2, max: 5 });
    expect(byKey.get("venue")?.numeric).toBeNull();
  });

  it("folds a typed-in answer into Other without copying it", () => {
    expect(byKey.get("topics")?.choices).toEqual([{ label: "Electronics", count: 4 }, { label: "Woodwork", count: 0 }, { label: "Other", count: 1 }]);
    expect(JSON.stringify(questions)).not.toContain("private typed answer");
  });

  it("reports yes and no for a checkbox and numbers for a number question", () => {
    expect(byKey.get("again")?.choices).toEqual([{ label: "Yes", count: 5 }, { label: "No", count: 1 }]);
    expect(byKey.get("hours")?.numeric).toEqual({ average: 2.5, min: 1, max: 4 });
  });

  it("gives text, email and date questions a count only", () => {
    for (const key of ["comments", "contact", "when"]) {
      expect(byKey.get(key)?.choices).toBeNull();
      expect(byKey.get(key)?.numeric).toBeNull();
    }
    expect(byKey.get("comments")?.answered).toBe(3);
  });

  it("merges unmatched answers into an option literally named Other", () => {
    const [question] = summariseFeedbackQuestions(
      [{ id: "f", key: "k", label: "L", type: "RADIO", options: ["Yes", "Other"] }],
      [{ fieldId: "f", valueText: "Other", valueBool: null, count: 1 }, { fieldId: "f", valueText: "Removed option", valueBool: null, count: 2 }],
      new Map([["f", 3]]),
      [],
    );
    expect(question?.choices).toEqual([{ label: "Yes", count: 0 }, { label: "Other", count: 3 }]);
  });
});
