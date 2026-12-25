import { describe, expect, it } from "vitest";
import {
  NO_PROGRESS,
  RETENTION_NOTICE_MS,
  addMonths,
  dueStages,
  earlyOptions,
  effectivePeriods,
  guestOptions,
  needsNotice,
  organisationGuestMonths,
  pendingStages,
  retentionSchedule,
  validateEventRetention,
  validateOrganisationRetention,
  type RetentionSettings,
} from "@/lib/retention/policy";

const DAY = 86_400_000;
const settings = (organisation: Partial<RetentionSettings["organisation"]>, instanceMaxGuestMonths: number | null = null): RetentionSettings => ({
  instanceMaxGuestMonths,
  organisation: { guestMonths: null, answerMonths: null, feedbackTextMonths: null, ...organisation },
});

describe("addMonths", () => {
  it("adds calendar months in UTC and clamps to the end of a shorter month", () => {
    expect(addMonths(new Date("2027-01-31T10:00:00Z"), 1).toISOString()).toBe("2027-02-28T10:00:00.000Z");
    expect(addMonths(new Date("2028-01-31T10:00:00Z"), 1).toISOString()).toBe("2028-02-29T10:00:00.000Z");
    expect(addMonths(new Date("2027-03-15T00:00:00Z"), 12).toISOString()).toBe("2028-03-15T00:00:00.000Z");
    expect(addMonths(new Date("2027-03-31T00:00:00Z"), -1).toISOString()).toBe("2027-02-28T00:00:00.000Z");
  });
});

describe("effective periods", () => {
  it("is off everywhere by default", () => {
    for (const kind of ["event", "eventGroup", "occurrence"] as const) {
      expect(effectivePeriods(settings({}), kind)).toEqual({ answers: null, feedbackText: null, guests: null });
    }
  });

  it("caps the organisation with the instance limit, which also applies when the organisation is off", () => {
    expect(organisationGuestMonths(settings({ guestMonths: 24 }, 12))).toBe(12);
    expect(organisationGuestMonths(settings({ guestMonths: 6 }, 12))).toBe(6);
    expect(organisationGuestMonths(settings({}, 12))).toBe(12);
  });

  it("lets answers go sooner, never later, and an event only shorten", () => {
    const org = settings({ guestMonths: 12, answerMonths: 3, feedbackTextMonths: 6 });
    expect(effectivePeriods(org, "event")).toEqual({ answers: 3, feedbackText: 6, guests: 12 });
    expect(effectivePeriods(org, "event", 1)).toEqual({ answers: 1, feedbackText: 1, guests: 1 });
    expect(effectivePeriods(settings({ guestMonths: 3, answerMonths: 6 }), "event").answers).toBe(3);
    // An event's own period turns retention on for that event even when the organisation is off.
    expect(effectivePeriods(settings({}), "event", 6)).toEqual({ answers: 6, feedbackText: null, guests: 6 });
  });

  it("ignores an event's own period for groups and series dates; series dates have only guests", () => {
    const org = settings({ guestMonths: 12, answerMonths: 3, feedbackTextMonths: 6 });
    expect(effectivePeriods(org, "eventGroup", 1)).toEqual({ answers: 3, feedbackText: null, guests: 12 });
    expect(effectivePeriods(org, "occurrence", 1)).toEqual({ answers: null, feedbackText: null, guests: 12 });
  });
});

describe("schedule, notice and removal", () => {
  const anchor = new Date("2027-01-10T18:00:00Z");
  const periods = effectivePeriods(settings({ guestMonths: 3, answerMonths: 1 }), "event");

  it("dates each part from the end and never sooner than 14 days after the notice", () => {
    const now = new Date("2026-12-25T00:00:00Z");
    const schedule = retentionSchedule(anchor, periods, NO_PROGRESS, now);
    expect(schedule.map((item) => [item.stage, item.dueAt.toISOString(), item.removeOn.toISOString()])).toEqual([
      ["answers", "2027-02-10T18:00:00.000Z", "2027-02-10T18:00:00.000Z"],
      ["guests", "2027-04-10T18:00:00.000Z", "2027-04-10T18:00:00.000Z"],
    ]);
    // Long overdue (the policy was just turned on): removal is 14 days after today's notice.
    const late = new Date("2028-01-01T00:00:00Z");
    for (const item of retentionSchedule(anchor, periods, NO_PROGRESS, late)) expect(item.removeOn.getTime()).toBe(late.getTime() + RETENTION_NOTICE_MS);
  });

  it("asks for a notice once something is due within 14 days, and removes only 14 days after it was delivered", () => {
    const dueAt = new Date("2027-02-10T18:00:00Z");
    const early = new Date(dueAt.getTime() - 15 * DAY);
    expect(needsNotice(retentionSchedule(anchor, periods, NO_PROGRESS, early), NO_PROGRESS, early)).toBe(false);
    const inWindow = new Date(dueAt.getTime() - 13 * DAY);
    expect(needsNotice(retentionSchedule(anchor, periods, NO_PROGRESS, inWindow), NO_PROGRESS, inWindow)).toBe(true);

    // Queued but not delivered yet: no second notice, and nothing is ever due.
    const queued = { ...NO_PROGRESS, noticeAt: inWindow };
    expect(needsNotice(retentionSchedule(anchor, periods, queued, inWindow), queued, inWindow)).toBe(false);
    const muchLater = new Date(inWindow.getTime() + 30 * DAY);
    expect(dueStages(retentionSchedule(anchor, periods, queued, muchLater), queued, muchLater)).toEqual([]);
    // Still undelivered 14 days on: send it again.
    const resend = new Date(inWindow.getTime() + 14 * DAY);
    expect(needsNotice(retentionSchedule(anchor, periods, queued, resend), queued, resend)).toBe(true);

    // Delivered a day after it was queued: the 14 days run from the delivery.
    const delivered = { ...queued, noticeDeliveredAt: new Date(inWindow.getTime() + DAY) };
    expect(needsNotice(retentionSchedule(anchor, periods, delivered, resend), delivered, resend)).toBe(false);
    expect(dueStages(retentionSchedule(anchor, periods, delivered, resend), delivered, resend)).toEqual([]);
    expect(retentionSchedule(anchor, periods, delivered, resend)[0]!.removeOn).toEqual(new Date(inWindow.getTime() + 15 * DAY));
    const ready = new Date(inWindow.getTime() + 15 * DAY);
    expect(dueStages(retentionSchedule(anchor, periods, delivered, ready), delivered, ready)).toEqual(["answers"]);
    // Without a notice nothing is ever due.
    expect(dueStages(retentionSchedule(anchor, periods, NO_PROGRESS, ready), NO_PROGRESS, ready)).toEqual([]);
  });

  it("counts answers as removed once the guests are, and lists nothing pending when all is done", () => {
    const done = { ...NO_PROGRESS, noticeAt: new Date("2027-01-01T00:00:00Z"), noticeDeliveredAt: new Date("2027-01-01T00:05:00Z"), guestsRemovedAt: new Date("2027-05-01T00:00:00Z") };
    const later = new Date("2027-06-01T00:00:00Z");
    expect(pendingStages(retentionSchedule(anchor, periods, done, later))).toEqual([]);
    expect(dueStages(retentionSchedule(anchor, periods, done, later), done, later)).toEqual([]);
  });
});

describe("choosing periods", () => {
  it("offers only periods within the instance limit", () => {
    expect(guestOptions(null)).toEqual([3, 6, 12, 24, 36]);
    expect(guestOptions(12)).toEqual([3, 6, 12]);
    expect(earlyOptions(6)).toEqual([1, 3, 6]);
  });

  it("refuses an organisation period over the limit, or answers kept longer than the rest", () => {
    expect(validateOrganisationRetention({ guestMonths: 24, answerMonths: null, feedbackTextMonths: null }, 12)).toMatchObject({ field: "guestMonths" });
    expect(validateOrganisationRetention({ guestMonths: 5, answerMonths: null, feedbackTextMonths: null }, null)).toMatchObject({ field: "guestMonths" });
    expect(validateOrganisationRetention({ guestMonths: 6, answerMonths: 12, feedbackTextMonths: null }, null)).toMatchObject({ field: "answerMonths" });
    expect(validateOrganisationRetention({ guestMonths: null, answerMonths: 24, feedbackTextMonths: null }, 12)).toMatchObject({ field: "answerMonths" });
    expect(validateOrganisationRetention({ guestMonths: null, answerMonths: null, feedbackTextMonths: 2 }, null)).toMatchObject({ field: "feedbackTextMonths" });
    expect(validateOrganisationRetention({ guestMonths: 12, answerMonths: 1, feedbackTextMonths: 36 }, null)).toBeNull();
    expect(validateOrganisationRetention({ guestMonths: null, answerMonths: null, feedbackTextMonths: null }, null)).toBeNull();
  });

  it("lets an event shorten the period, never lengthen it", () => {
    expect(validateEventRetention(null, settings({ guestMonths: 6 }))).toBeNull();
    expect(validateEventRetention(3, settings({ guestMonths: 6 }))).toBeNull();
    expect(validateEventRetention(12, settings({ guestMonths: 6 }))).toMatchObject({ field: "eventMonths" });
    expect(validateEventRetention(12, settings({}, 6))).toMatchObject({ field: "eventMonths" });
    expect(validateEventRetention(36, settings({}))).toBeNull();
    expect(validateEventRetention(2, settings({}))).toMatchObject({ field: "eventMonths" });
  });
});
