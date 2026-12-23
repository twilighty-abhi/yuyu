import { describe, expect, it } from "vitest";
import { familyCancelConfirmation, namesList, onlyThisPersonOption, rowInFamily } from "@/components/attendees/familyText";

/* Family wording and request options on the organiser and attendee screens (docs/FEATURES.md, "Registering children"). */

describe("family text", () => {
  it("lists names in plain English", () => {
    expect(namesList([])).toBe("");
    expect(namesList(["Kiran"])).toBe("Kiran");
    expect(namesList(["Kiran", "Meera"])).toBe("Kiran and Meera");
    expect(namesList(["Kiran", "Meera", "Ravi"])).toBe("Kiran, Meera and Ravi");
  });

  it("explains that a parent's cancellation takes the children along", () => {
    expect(familyCancelConfirmation([])).toBe("");
    expect(familyCancelConfirmation(["Kiran"])).toBe("Kiran was registered with you, so their place is cancelled too.");
    expect(familyCancelConfirmation(["Kiran", "Meera"])).toBe("Kiran and Meera were registered with you, so their places are cancelled too.");
  });

  it("treats parents with children and children as families", () => {
    expect(rowInFamily({ isChild: true, family: null })).toBe(true);
    expect(rowInFamily({ isChild: false, family: { children: [{ id: "c1", name: "Kiran", status: "WAITLISTED" }] } })).toBe(true);
    expect(rowInFamily({ isChild: false, family: { children: [] } })).toBe(false);
    expect(rowInFamily({})).toBe(false);
  });

  it("sends onlyThisPerson only when asked, so the default is the whole family", () => {
    expect(onlyThisPersonOption(undefined)).toEqual({});
    expect(onlyThisPersonOption({})).toEqual({});
    expect(onlyThisPersonOption({ onlyThisPerson: true })).toEqual({ onlyThisPerson: true });
  });
});
