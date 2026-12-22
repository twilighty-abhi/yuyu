import { describe, expect, it } from "vitest";
import { eventsShortOfPlaces, isShortOfPlaces, shortOfPlacesMessage } from "@/lib/groupBookingPlaces";
import { parsePassPrintTokens, passPrintPath } from "@/lib/passPaths";

/* Registering others (docs/EVENT_GROUPS.md): a booking is never split across places. */

describe("group booking places", () => {
  it("is short only when some places remain but fewer than the people choosing", () => {
    expect(isShortOfPlaces(null, 20)).toBe(false);
    expect(isShortOfPlaces(0, 3)).toBe(false);
    expect(isShortOfPlaces(3, 3)).toBe(false);
    expect(isShortOfPlaces(2, 3)).toBe(true);
    expect(isShortOfPlaces(1, 1)).toBe(false);
  });

  it("counts each person who chose an event", () => {
    const events = [
      { id: "a", title: "Robots", placesLeft: 2 },
      { id: "b", title: "Painting", placesLeft: null },
      { id: "c", title: "Day 1", placesLeft: 0 },
    ];
    const choices = [new Set(["a", "b", "c"]), new Set(["a", "c"]), new Set(["a"])];
    expect(eventsShortOfPlaces(events, choices)).toEqual([{ title: "Robots", left: 2, wanted: 3 }]);
    expect(eventsShortOfPlaces(events, choices.slice(0, 2))).toEqual([]);
  });

  it("explains the shortfall", () => {
    expect(shortOfPlacesMessage({ title: "Robots", left: 1, wanted: 3 })).toContain("Only 1 place is left at “Robots”, not enough for the 3 people");
    expect(shortOfPlacesMessage({ title: "Robots", left: 2, wanted: 3 })).toContain("Only 2 places are left");
  });

  it("builds a print link from view tokens and reads it back", () => {
    const tokens = ["a".repeat(43), "b_-".repeat(15)];
    const path = passPrintPath(tokens);
    expect(path).toBe(`/pass/print/${tokens[0]}.${tokens[1]}`);
    expect(parsePassPrintTokens(path.slice("/pass/print/".length))).toEqual(tokens);
  });
});

describe("print link parsing", () => {
  it("returns nothing for a malformed segment instead of throwing", () => {
    expect(parsePassPrintTokens("%E0%A4%A")).toEqual([]);
  });
});
