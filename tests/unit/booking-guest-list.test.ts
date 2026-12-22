import { describe, expect, it } from "vitest";
import { attendeeViewSearchParams, groupAnswerParam, groupAnswerWhere, parseAttendeeViewSearchParams, parseGroupAnswerParam } from "@/lib/attendeeListQuery";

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
