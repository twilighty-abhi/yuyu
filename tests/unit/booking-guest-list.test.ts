import { describe, expect, it } from "vitest";
import { attendeeViewSearchParams, groupAnswerParam, groupAnswerWhere, parseAttendeeViewSearchParams, parseGroupAnswerParam } from "@/lib/attendeeListQuery";
import { passBookingDetails } from "@/lib/eventDashboard/attendees";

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
    sortOrder: 1,
    isMinor: false,
    guardianName: null,
    guardianPhone: null,
    age: null as number | null,
    answers: [],
    booking: { contactName: "Asha Rao", contactEmail: "asha@example.test", dataRemovedAt: null as Date | null, answers: [] },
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

  it("says the details were removed instead of showing blanks", () => {
    const details = passBookingDetails({ ...base, booking: { ...base.booking, dataRemovedAt: new Date("2027-03-01T10:00:00Z") } });
    expect(details).toEqual([
      { label: "Booked by", value: "Asha Rao (asha@example.test)" },
      { label: "Personal details", value: "Removed on 2027-03-01" },
    ]);
  });
});
