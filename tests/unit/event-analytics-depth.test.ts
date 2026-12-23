import { describe, expect, it } from "vitest";
import {
  arrivalWindows,
  attendanceOutcomeSentence,
  foldCheckInSources,
  occurrenceTurnout,
  summariseChoiceCounts,
  type AttendanceOutcome,
} from "@/components/event-dashboard/analytics/metrics";
import { arrivalWindows as reportArrivalWindows } from "@/lib/eventReportPdf";

describe("arrivalWindows", () => {
  it("is shared with the PDF report", () => {
    expect(reportArrivalWindows).toBe(arrivalWindows);
  });

  it("widens the window for a long day so there are at most 16 columns", () => {
    const start = Date.UTC(2026, 2, 6, 8, 0);
    const times = Array.from({ length: 40 }, (_, index) => new Date(start + index * 20 * 60_000));
    const windows = arrivalWindows(times, "UTC")!;
    expect(windows.columns.length).toBeLessThanOrEqual(16);
    expect(windows.minutes).toBe(60);
    expect(windows.columns.reduce((sum, column) => sum + column.count, 0)).toBe(40);
  });
});

describe("foldCheckInSources", () => {
  it("folds history sources into desk, station and offline, with unknown or missing as the desk", () => {
    expect(
      foldCheckInSources([
        { source: "online", count: 3 },
        { source: "mobile-scan", count: 2 },
        { source: "mobile-manual", count: 1 },
        { source: null, count: 4 },
        { source: "venue-station", count: 5 },
        { source: "offline-sync", count: 6 },
      ]),
    ).toEqual({ organiser: 10, station: 5, offline: 6 });
  });
});

describe("summariseChoiceCounts", () => {
  const fields = [
    { id: "size", label: "T-shirt", type: "RADIO", options: ["S", "M", "L"] },
    { id: "diet", label: "Diet", type: "MULTI_SELECT", options: ["Vegan", "Halal", ""] },
    { id: "photos", label: "Photos OK", type: "CHECKBOX", options: null },
    { id: "bio", label: "About you", type: "TEXTAREA", options: null },
    { id: "empty", label: "Nobody answered", type: "SELECT", options: ["A"] },
  ];
  const answered = new Map([
    ["size", 5],
    ["diet", 3],
    ["photos", 4],
    ["bio", 5],
  ]);

  it("keeps the form's option order, folds typed-in answers into Other and drops free text and unanswered questions", () => {
    const summary = summariseChoiceCounts(
      fields,
      [
        { fieldId: "size", valueText: "L", valueBool: null, count: 2 },
        { fieldId: "size", valueText: "S", valueBool: null, count: 1 },
        { fieldId: "size", valueText: "a typed answer", valueBool: null, count: 1 },
        { fieldId: "size", valueText: "another one", valueBool: null, count: 1 },
        { fieldId: "size", valueText: "  ", valueBool: null, count: 9 },
        { fieldId: "diet", valueText: "Vegan", valueBool: null, count: 3 },
        { fieldId: "diet", valueText: "Halal", valueBool: null, count: 2 },
        { fieldId: "photos", valueText: null, valueBool: true, count: 3 },
        { fieldId: "photos", valueText: null, valueBool: false, count: 1 },
        { fieldId: "bio", valueText: "secret", valueBool: null, count: 5 },
      ],
      answered,
    );
    expect(summary.map((question) => question.id)).toEqual(["size", "diet", "photos"]);
    expect(summary[0]!.choices).toEqual([
      { label: "S", count: 1 },
      { label: "M", count: 0 },
      { label: "L", count: 2 },
      { label: "Other", count: 2 },
    ]);
    expect(JSON.stringify(summary)).not.toMatch(/typed answer|another one|secret/);
    // One-answer questions measure against all picks; several-answer ones against the people who answered.
    expect(summary[0]!.whole).toBe(5);
    expect(summary[1]).toMatchObject({ whole: 3, choices: [{ label: "Vegan", count: 3 }, { label: "Halal", count: 2 }] });
    expect(summary[2]).toMatchObject({ whole: 4, choices: [{ label: "Yes", count: 3 }, { label: "No", count: 1 }] });
  });
});

describe("attendanceOutcomeSentence", () => {
  const outcome: AttendanceOutcome = { coming: 40, notComing: 3, noReply: 7, comingCheckedIn: 38, noReplyCheckedIn: 2, notComingCheckedIn: 1, medianReplyMinutes: 95 };

  it("stays quiet until check-in starts or when nobody said yes", () => {
    expect(attendanceOutcomeSentence(outcome, false)).toBeNull();
    expect(attendanceOutcomeSentence({ ...outcome, coming: 0, comingCheckedIn: 0 }, true)).toBeNull();
  });

  it("compares the yes replies with the door", () => {
    expect(attendanceOutcomeSentence(outcome, true)).toBe("38 of 40 who said yes were checked in (95%).");
    expect(attendanceOutcomeSentence({ ...outcome, coming: 1, comingCheckedIn: 1 }, true)).toBe("1 of 1 who said yes was checked in (100%).");
  });
});

describe("occurrenceTurnout", () => {
  it("shows a dash before check-in, a share after, and a count when overrides push it past going", () => {
    expect(occurrenceTurnout({ going: 10, checkedIn: 0 }, false)).toBe("—");
    expect(occurrenceTurnout({ going: 10, checkedIn: 0 }, true)).toBe("0%");
    expect(occurrenceTurnout({ going: 8, checkedIn: 6 }, true)).toBe("75%");
    expect(occurrenceTurnout({ going: 2, checkedIn: 3 }, true)).toBe("3");
    expect(occurrenceTurnout({ going: 0, checkedIn: 0 }, true)).toBe("0");
  });
});
