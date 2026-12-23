import { describe, expect, it } from "vitest";
import { buildRecurrenceIcs, isSupportedRecurrenceRule, materializeInstances } from "@/lib/recurrence";
import { createSeriesSchema } from "@/lib/validators";
import { cpuMs } from "../helpers/cpuTime";

describe("recurrence safety", () => {
  it("bounds dense rules while preserving chronological windows", () => {
    const start = new Date("2030-01-01T00:00:00.000Z");
    const windows = materializeInstances(buildRecurrenceIcs(start, "FREQ=DAILY"), 1_000, {
      from: start,
      until: new Date("2031-01-01T00:00:00.000Z"),
    });
    expect(windows).toHaveLength(48);
    expect(windows[0]?.startDateTime).toEqual(start);
    expect(windows[47]?.startDateTime).toEqual(new Date("2030-02-17T00:00:00.000Z"));
  });

  it("clamps caller-provided expansion limits", () => {
    const start = new Date("2030-01-01T00:00:00.000Z");
    const windows = materializeInstances(buildRecurrenceIcs(start, "FREQ=DAILY"), 1_000, {
      maxInstances: 10_000,
      from: start,
      until: new Date("2033-01-01T00:00:00.000Z"),
    });
    expect(windows).toHaveLength(500);
  });

  it("does not expand sub-daily rules", () => {
    const start = new Date("2030-01-01T00:00:00.000Z");
    expect(materializeInstances(buildRecurrenceIcs(start, "FREQ=SECONDLY"), 1_000, { from: start })).toEqual([]);
    expect(materializeInstances(buildRecurrenceIcs(start, "FREQ=HOURLY"), 1_000, { from: start })).toEqual([]);
  });

  it("rejects multiline rule injection and durations Prisma Int cannot store", () => {
    const base = {
      organisationSlug: "org",
      title: "Series",
      description: "",
      anchorStartDateTime: new Date("2030-01-01T00:00:00.000Z"),
      anchorEndDateTime: new Date("2030-01-01T01:00:00.000Z"),
      rruleLine: "FREQ=DAILY",
      timezone: "UTC",
      status: "DRAFT",
      privacyType: "PUBLIC",
    };
    expect(createSeriesSchema.safeParse({ ...base, rruleLine: "FREQ=DAILY\nRDATE:20300102T000000Z" }).success).toBe(false);
    expect(createSeriesSchema.safeParse({ ...base, anchorEndDateTime: new Date("2030-02-01T00:00:00.000Z") }).success).toBe(false);
  });
});

describe("supported repeat rules", () => {
  const base = {
    organisationSlug: "org",
    title: "Series",
    description: "",
    anchorStartDateTime: "2030-01-01T18:00",
    anchorEndDateTime: "2030-01-01T19:00",
    timezone: "Europe/London",
    status: "DRAFT",
    privacyType: "PUBLIC",
  };

  it.each([
    "FREQ=WEEKLY;COUNT=12",
    "RRULE:FREQ=WEEKLY;INTERVAL=2",
    "FREQ=MONTHLY",
    "FREQ=DAILY;COUNT=5",
    "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20300601",
    "FREQ=MONTHLY;BYDAY=-1FR",
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
    "FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=17;WKST=SU",
  ])("accepts %s", (rule) => {
    expect(isSupportedRecurrenceRule(rule)).toBe(true);
    expect(createSeriesSchema.safeParse({ ...base, rruleLine: rule }).success).toBe(true);
  });

  it.each([
    "FREQ=SECONDLY",
    "FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=31",
    "FREQ=HOURLY;INTERVAL=1",
    "FREQ=YEARLY;BYYEARDAY=366",
    "FREQ=YEARLY;BYWEEKNO=53",
    "FREQ=DAILY;BYHOUR=9",
    "FREQ=DAILY;FREQ=WEEKLY",
    "FREQ=DAILY;COUNT=5000",
    "FREQ=DAILY;COUNT=5;UNTIL=20300601",
    "FREQ=MONTHLY;BYMONTHDAY=32",
    "FREQ=MONTHLY;BYDAY=99MO",
    "INTERVAL=2",
    "FREQ=DAILY;X-NAME=1",
    "",
  ])("refuses %s", (rule) => {
    expect(isSupportedRecurrenceRule(rule)).toBe(false);
    expect(createSeriesSchema.safeParse({ ...base, rruleLine: rule }).success).toBe(false);
  });
});

describe("a rule that never matches cannot stall the server", () => {
  // rrule checks UNTIL only on matching dates, so these walk every period to
  // the year 9999 without the period guard (about 10 s each, synchronously).
  const rules = [
    "FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=31",
    "FREQ=SECONDLY;BYYEARDAY=366;BYMONTH=1",
    "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=DAILY;BYMONTHDAY=31;BYMONTH=4,6,9,11",
    "FREQ=WEEKLY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=MONTHLY;BYDAY=1MO;BYMONTHDAY=20",
    "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30;BYSETPOS=1",
  ];
  for (const rule of rules) {
    it(`expands or rejects "${rule}" within 1 second`, () => {
      let windows: ReturnType<typeof materializeInstances> = [];
      // CPU time, so a busy machine's scheduling delay is not counted as expansion work.
      const ms = cpuMs(() => {
        windows = materializeInstances(buildRecurrenceIcs(new Date("2027-01-05T18:00:00Z"), rule), 60_000, {
          from: new Date("2027-01-01T00:00:00Z"),
          timeZone: "Europe/London",
        });
      });
      expect(ms).toBeLessThan(1_000);
      expect(windows).toEqual([]);
    }, 60_000);
  }

  it("still finds a rare rule that does match (29 February)", () => {
    const windows = materializeInstances(buildRecurrenceIcs(new Date("2027-01-05T18:00:00Z"), "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29"), 60_000, {
      from: new Date("2027-01-01T00:00:00Z"),
      until: new Date("2029-01-01T00:00:00Z"),
    });
    expect(windows.map((w) => w.startDateTime.toISOString())).toEqual(["2028-02-29T18:00:00.000Z"]);
  });
});
