import { describe, expect, it } from "vitest";
import { attendeeViewSearchParams, groupAnswerParam, groupAnswerWhere, parseAttendeeViewSearchParams, parseGroupAnswerParam } from "@/lib/attendeeListQuery";
import { childGuardianDetails, consentText, isChildRegistration, passBookingDetails } from "@/lib/eventDashboard/attendees";

/* Guests · People answer filter for event groups (docs/EVENT_GROUPS.md). */

describe("group answer filter", () => {
  it("round-trips a question and option, including options with spaces and pipes", () => {
    expect(parseGroupAnswerParam(groupAnswerParam("cfield123", "Web and mobile"))).toEqual({ fieldId: "cfield123", option: "Web and mobile" });
    expect(parseGroupAnswerParam(groupAnswerParam("cfield123", "A | B"))).toEqual({ fieldId: "cfield123", option: "A | B" });
  });

  it("rejects malformed values", () => {
    for (const bad of ["", "nofield", "|Web", "field|", "bad id|Web", `f|${"x".repeat(301)}`, "f|line\nbreak"]) expect(parseGroupAnswerParam(bad)).toBeNull();
    expect(groupAnswerWhere("nofield")).toBeNull();
  });

  it("matches the pass's own answer or the booking's", () => {
    expect(groupAnswerWhere("f1|Web")).toEqual({
      pass: { is: { OR: [{ answers: { some: { fieldId: "f1", valueText: "Web" } } }, { booking: { is: { answers: { some: { fieldId: "f1", valueText: "Web", passId: null } } } } }] } },
    });
  });

  it("carries the filter through the export link", () => {
    const query = attendeeViewSearchParams({ query: "", status: "all", kind: "all", team: "all", answer: "f1|Web" });
    expect(query).toBe("answer=f1%7CWeb");
    expect(parseAttendeeViewSearchParams(new URLSearchParams(query))).toMatchObject({ answer: "f1|Web" });
    expect(parseAttendeeViewSearchParams(new URLSearchParams("answer=bad"))).toBeNull();
  });
});

describe("pass booking details after personal details were removed", () => {
  const base = {
    bookingId: "booking_1",
    isChild: false,
    sortOrder: 1,
    isMinor: false,
    guardianName: null,
    guardianPhone: null,
    age: null as number | null,
    answers: [],
    booking: { contactName: "Asha Rao", contactEmail: "asha@example.test", dataRemovedAt: null as Date | null, guardianConsentAt: null as Date | null, consentTextVersion: null as string | null, answers: [] },
  };

  it("shows minor and guardian details while they exist", () => {
    const details = passBookingDetails({ ...base, isMinor: true, guardianName: "Ravi Rao", guardianPhone: "+10000000000" });
    expect(details.map((d) => d.label)).toEqual(["Booked by", "Minor", "Parent or guardian", "Guardian phone"]);
  });

  it("shows a child's age when the group asked for it", () => {
    const details = passBookingDetails({ ...base, isMinor: true, age: 9, guardianName: "Asha Rao", guardianPhone: "+10000000000" });
    expect(details).toContainEqual({ label: "Age", value: "9" });
    expect(details.map((d) => d.label)).toEqual(["Booked by", "Minor", "Age", "Parent or guardian", "Guardian phone"]);
  });

  it("shows when the parent agreed to the guardian consent, for a child's pass", () => {
    const consentAt = new Date("2027-01-04T10:15:00Z");
    const details = passBookingDetails({ ...base, isChild: true, isMinor: true, guardianName: "Asha Rao", booking: { ...base.booking, guardianConsentAt: consentAt, consentTextVersion: "2026-12-1" } });
    expect(details).toContainEqual({ label: "Guardian consent", value: "2027-01-04 10:15 UTC (version 2026-12-1)" });
  });

  it("says the details were removed instead of showing blanks", () => {
    const details = passBookingDetails({ ...base, booking: { ...base.booking, dataRemovedAt: new Date("2027-03-01T10:00:00Z") } });
    expect(details).toEqual([
      { label: "Booked by", value: "Asha Rao (asha@example.test)" },
      { label: "Personal details", value: "Removed on 2027-03-01" },
    ]);
  });
});

describe("single-event children (docs/FEATURES.md, Registering children)", () => {
  it("recognises a child by its key or its pass", () => {
    expect(isChildRegistration({ attendeeKey: "child:rsvp_1:1" })).toBe(true);
    expect(isChildRegistration({ attendeeKey: "pass:p1", pass: { isChild: true } })).toBe(true);
    expect(isChildRegistration({ attendeeKey: "pass:p1", pass: { isChild: false } })).toBe(false);
    expect(isChildRegistration({ attendeeKey: "guest:a@example.test" })).toBe(false);
  });

  it("shows the parent and the consent from the child's own row", () => {
    expect(childGuardianDetails({ guardianName: "Priya Rao", guardianEmail: "priya@example.test", guardianConsentAt: new Date("2027-01-04T10:15:00Z"), guardianConsentVersion: "2026-12-1" })).toEqual([
      { label: "Parent or guardian", value: "Priya Rao (priya@example.test)" },
      { label: "Guardian consent", value: "2027-01-04 10:15 UTC (version 2026-12-1)" },
    ]);
    expect(childGuardianDetails({ guardianName: null, guardianEmail: null, guardianConsentAt: null, guardianConsentVersion: null })).toEqual([]);
    expect(consentText(new Date("2027-01-04T10:15:00Z"), null)).toBe("2027-01-04 10:15 UTC");
  });
});
