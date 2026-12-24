import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { emptyFormCounts } from "@/lib/formAnalytics/normalize";
import { DROP_OFF_MIN, FORM_CHART_DAYS, MAX_FORM_CHART_DAYS, chartDays, fillFormDays, funnelFromTotals, rankDropOff } from "@/lib/formAnalytics/read";

describe("the registration form funnel", () => {
  it("measures each step against the one before and the completion rate against starts", () => {
    const funnel = funnelFromTotals({ ...emptyFormCounts(), opened: 50, started: 40, submitted: 30, registered: 25, mobileRegistered: 10, abandoned: 12, blocked: 6, refusedClosed: 1, refusedInvalid: 2, refusedLimited: 1, refusedOther: 1, existing: 3 }, 200);
    expect(funnel.steps.map((step) => [step.key, step.value, step.percentOfPrevious, step.overflow])).toEqual([
      ["views", 200, null, false],
      ["opened", 50, 25, false],
      ["started", 40, 80, false],
      ["submitted", 30, 75, false],
      ["registered", 25, 83, false],
    ]);
    expect(funnel.completionRate).toBe(63);
    expect(funnel.mobileShare).toBe(40);
    expect(funnel.refused).toEqual({ closed: 1, invalid: 2, limited: 1, other: 1, total: 5 });
  });

  it("flags a step larger than the one before instead of showing more than 100%", () => {
    const funnel = funnelFromTotals({ ...emptyFormCounts(), opened: 3, started: 2, submitted: 5, registered: 4 }, 0);
    expect(funnel.steps.find((step) => step.key === "opened")).toMatchObject({ overflow: true, percentOfPrevious: null });
    expect(funnel.steps.find((step) => step.key === "submitted")).toMatchObject({ overflow: true, percentOfPrevious: null });
    expect(funnel.completionRate).toBe(100);
    expect(funnelFromTotals(emptyFormCounts(), 0).completionRate).toBeNull();
  });

  it("charts the last 30 days by default, a range's days, and at most the last 92 of a long range", () => {
    const now = new Date("2027-01-31T12:00:00Z");
    const fallback = chartDays(undefined, now);
    expect(fallback).toHaveLength(FORM_CHART_DAYS);
    expect(fallback.at(-1)).toBe("2027-01-31");
    expect(chartDays({ from: new Date("2027-01-01T00:00:00Z"), to: new Date("2027-01-07T00:00:00Z") }, now)).toEqual(["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07"]);
    const long = chartDays({ from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-12-31T00:00:00Z") }, now);
    expect(long).toHaveLength(MAX_FORM_CHART_DAYS);
    expect(long.at(-1)).toBe("2026-12-31");
    const filled = fillFormDays([{ day: new Date("2027-01-02T00:00:00Z"), opened: 4, started: 3, registered: 2, abandoned: 1 }], ["2027-01-01", "2027-01-02"]);
    expect(filled).toEqual([
      { day: "2027-01-01", opened: 0, started: 0, registered: 0, abandoned: 0 },
      { day: "2027-01-02", opened: 4, started: 3, registered: 2, abandoned: 1 },
    ]);
  });
});

describe("where people stop", () => {
  const questions = [
    { key: "dietary", label: "Dietary needs" },
    { key: "company", label: "Company" },
    { key: "quiet", label: "Rarely reached" },
  ];

  it("lists built-ins first, then questions in current order, then removed questions, then everything small", () => {
    const rows = rankDropOff(
      [
        { fieldKey: "company", lastTouched: 6, furthest: 4, blocked: 0 },
        { fieldKey: "dietary", lastTouched: 2, furthest: 1, blocked: 5 },
        { fieldKey: "@email", lastTouched: 3, furthest: 2, blocked: 9 },
        { fieldKey: "quiet", lastTouched: 1, furthest: 1, blocked: 0 },
        { fieldKey: "old_question", lastTouched: 4, furthest: 0, blocked: 0 },
        { fieldKey: "@other", lastTouched: 1, furthest: 0, blocked: 0 },
        { fieldKey: "@legacy", lastTouched: 0, furthest: 0, blocked: 1 },
      ],
      questions,
      20,
    );
    expect(rows.map((row) => [row.label, row.kind, row.lastTouched, row.furthest, row.blocked, row.shareOfAbandoned])).toEqual([
      ["Email", "builtin", 3, 2, 9, 15],
      ["Dietary needs", "question", 2, 1, 5, 10],
      ["Company", "question", 6, 4, 0, 30],
      ["Questions since removed", "removed", 4, 0, 0, 20],
      ["Other questions", "other", 2, 1, 1, 10],
    ]);
  });

  it("never names a question fewer than three people stopped at or needed to fix", () => {
    const rows = rankDropOff([{ fieldKey: "dietary", lastTouched: DROP_OFF_MIN - 1, furthest: DROP_OFF_MIN - 1, blocked: DROP_OFF_MIN - 1 }], questions, 2);
    expect(rows.map((row) => row.label)).toEqual(["Other questions"]);
    expect(rankDropOff([], questions, 0)).toEqual([]);
  });
});
