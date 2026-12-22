import { describe, expect, it } from "vitest";
import { GROUP_SETTING_DEFAULTS, groupIneligibility, isGroupCompatible, type GroupCandidate } from "@/lib/eventGroupRules";
import { eventGroupInputSchema } from "@/lib/validators";
import { resolveShowIfRule } from "@/lib/registrationFields";

const now = new Date("2030-01-01T00:00:00.000Z");
const eligible: GroupCandidate = {
  privacyType: "PUBLIC",
  registrationMode: "INDIVIDUAL",
  status: "PUBLISHED",
  endDateTime: new Date("2030-02-01T00:00:00.000Z"),
  eventGroupId: null,
  registrations: 0,
  questions: 0,
};

describe("isGroupCompatible", () => {
  it("allows only individual, public or link-only events", () => {
    expect(isGroupCompatible({ privacyType: "PUBLIC", registrationMode: "INDIVIDUAL" })).toBe(true);
    expect(isGroupCompatible({ privacyType: "HIDDEN_LINK", registrationMode: "INDIVIDUAL" })).toBe(true);
    expect(isGroupCompatible({ privacyType: "INVITE_ONLY", registrationMode: "INDIVIDUAL" })).toBe(false);
    expect(isGroupCompatible({ privacyType: "APPROVAL_REQUIRED", registrationMode: "INDIVIDUAL" })).toBe(false);
    expect(isGroupCompatible({ privacyType: "PUBLIC", registrationMode: "TEAM" })).toBe(false);
  });
});

describe("groupIneligibility", () => {
  it("accepts an eligible event, drafts and link-only events included", () => {
    expect(groupIneligibility(eligible, now)).toBeNull();
    expect(groupIneligibility({ ...eligible, status: "DRAFT", privacyType: "HIDDEN_LINK" }, now)).toBeNull();
  });

  it.each<[Partial<GroupCandidate>, RegExp]>([
    [{ eventGroupId: "group_1" }, /already in an event group/],
    [{ status: "CANCELLED" }, /cancelled/],
    [{ endDateTime: now }, /ended/],
    [{ endDateTime: new Date("2029-12-31T00:00:00.000Z") }, /ended/],
    [{ registrationMode: "TEAM" }, /team registration/],
    [{ privacyType: "INVITE_ONLY" }, /invite-only/],
    [{ privacyType: "APPROVAL_REQUIRED" }, /approval/],
    [{ registrations: 1 }, /registered/],
    [{ questions: 2 }, /own registration questions/],
  ])("refuses %o", (change, reason) => {
    expect(groupIneligibility({ ...eligible, ...change }, now)).toMatch(reason);
  });
});

describe("eventGroupInputSchema", () => {
  const base = { title: "Open day", startDateTime: "2035-01-01T09:00", endDateTime: "2035-01-01T17:00", timezone: "Asia/Kolkata" };

  it("reads wall-clock times in the group's time zone and fills off-by-default settings", () => {
    const parsed = eventGroupInputSchema.parse(base);
    expect(parsed.startDateTime.toISOString()).toBe("2035-01-01T03:30:00.000Z");
    expect(parsed.endDateTime.toISOString()).toBe("2035-01-01T11:30:00.000Z");
    expect(parsed).toMatchObject({ ...GROUP_SETTING_DEFAULTS, description: "", location: "" });
  });

  it("keeps instants that carry an offset", () => {
    const parsed = eventGroupInputSchema.parse({ ...base, startDateTime: "2035-01-01T09:00:00.000Z" });
    expect(parsed.startDateTime.toISOString()).toBe("2035-01-01T09:00:00.000Z");
  });

  it("coerces form values for settings", () => {
    const parsed = eventGroupInputSchema.parse({ ...base, maxPeoplePerBooking: "6", collectMinorDetails: "on", minorAgeLimit: "16", activitiesNeedMainEntry: "true" });
    expect(parsed).toMatchObject({ maxPeoplePerBooking: 6, collectMinorDetails: true, minorAgeLimit: 16, activitiesNeedMainEntry: true });
  });

  it.each([
    { maxPeoplePerBooking: 0 },
    { maxPeoplePerBooking: 21 },
    { maxPeoplePerBooking: 2.5 },
    { minorAgeLimit: 0 },
    { minorAgeLimit: 26 },
    { endDateTime: "2035-01-01T09:00" },
    { endDateTime: "2035-01-01T08:00" },
    { timezone: "Not/AZone" },
    { title: "" },
    { mapLinkUrl: "javascript:alert(1)" },
    { coverImageUrl: "https://elsewhere.example.test/x.png" },
    { isPublished: true },
  ])("refuses %o", (change) => {
    expect(eventGroupInputSchema.safeParse({ ...base, ...change }).success).toBe(false);
  });
});

describe("resolveShowIfRule", () => {
  const siblings = [
    { id: "f1", key: "minor", type: "CHECKBOX" as const, options: null, sortOrder: 1 },
    { id: "f2", key: "notes", type: "TEXT" as const, options: null, sortOrder: 2 },
    { id: "f3", key: "age", type: "RADIO" as const, options: ["Child", "Adult"], sortOrder: 3 },
    { id: "f4", key: "guardian", type: "TEXT" as const, options: null, sortOrder: 4 },
  ];

  it("keeps only answers the trigger offers", () => {
    expect(resolveShowIfRule({ fieldKey: "age", values: ["Child", "Robot"] }, siblings, "f4")).toEqual({ ok: true, showIf: { fieldKey: "age", values: ["Child"] } });
    expect(resolveShowIfRule({ fieldKey: "minor", values: ["Yes"] }, siblings, undefined)).toEqual({ ok: true, showIf: { fieldKey: "minor", values: ["Yes"] } });
  });

  it("refuses a missing, later, self or non-trigger question, or no valid answer", () => {
    expect(resolveShowIfRule({ fieldKey: "gone", values: ["Yes"] }, siblings, "f4").ok).toBe(false);
    expect(resolveShowIfRule({ fieldKey: "age", values: ["Child"] }, siblings, "f2").ok).toBe(false);
    expect(resolveShowIfRule({ fieldKey: "age", values: ["Child"] }, siblings, "f3").ok).toBe(false);
    expect(resolveShowIfRule({ fieldKey: "notes", values: ["x"] }, siblings, "f4").ok).toBe(false);
    expect(resolveShowIfRule({ fieldKey: "minor", values: ["Maybe"] }, siblings, "f4")).toEqual({ ok: false, error: "Pick at least one answer that shows this question." });
  });
});
