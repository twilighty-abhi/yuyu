import { describe, expect, it } from "vitest";
import { allowsWalkIns, effectiveEntryMode, onlinePlaceLimit, onlinePlacesLeft, onlineRegistrationFull, placesTakenLabel, takesOnlineRegistration, walkInFullMessage, walkInRoom } from "@/lib/walkInRules";

const grouped = { eventGroupId: "group-1" };

describe("walk-in entry rules", () => {
  it("applies entry modes only to events in a group", () => {
    expect(effectiveEntryMode({ eventGroupId: null, entryMode: "WALK_IN" })).toBe("REGISTRATION_ONLY");
    expect(allowsWalkIns({ eventGroupId: null, entryMode: "BOTH" })).toBe(false);
    expect(allowsWalkIns({ ...grouped, entryMode: "REGISTRATION_ONLY" })).toBe(false);
    expect(allowsWalkIns({ ...grouped, entryMode: "WALK_IN" })).toBe(true);
    expect(allowsWalkIns({ ...grouped, entryMode: "BOTH" })).toBe(true);
    expect(takesOnlineRegistration({ ...grouped, entryMode: "WALK_IN" })).toBe(false);
    expect(takesOnlineRegistration({ ...grouped, entryMode: "BOTH" })).toBe(true);
    expect(takesOnlineRegistration({ eventGroupId: null, entryMode: "WALK_IN" })).toBe(true);
  });

  it("holds places back from online registration only in BOTH", () => {
    const both = { ...grouped, entryMode: "BOTH" as const, capacity: 20, walkInPlaces: 5 };
    expect(onlinePlaceLimit(both)).toBe(15);
    expect(onlinePlaceLimit({ ...both, entryMode: "REGISTRATION_ONLY" })).toBe(20);
    expect(onlinePlaceLimit({ ...both, eventGroupId: null })).toBe(20);
    expect(onlinePlaceLimit({ ...both, capacity: null })).toBeNull();
    expect(onlinePlaceLimit({ ...both, walkInPlaces: 30 })).toBe(0);
  });

  it("closes online registration at its share or when the event is full", () => {
    const both = { ...grouped, entryMode: "BOTH" as const, capacity: 20, walkInPlaces: 5 };
    expect(onlineRegistrationFull(both, { confirmed: 14, confirmedOnline: 14 })).toBe(false);
    expect(onlineRegistrationFull(both, { confirmed: 15, confirmedOnline: 15 })).toBe(true);
    // Walk-ins don't use up the online share...
    expect(onlineRegistrationFull(both, { confirmed: 19, confirmedOnline: 10 })).toBe(false);
    // ...but nobody registers past capacity.
    expect(onlineRegistrationFull(both, { confirmed: 20, confirmedOnline: 10 })).toBe(true);
    expect(onlineRegistrationFull({ ...both, capacity: null }, { confirmed: 500, confirmedOnline: 500 })).toBe(false);
    expect(onlinePlacesLeft(both, { confirmed: 12, confirmedOnline: 10 })).toBe(5);
    expect(onlinePlacesLeft(both, { confirmed: 18, confirmedOnline: 10 })).toBe(2);
    expect(onlinePlacesLeft({ ...both, capacity: null }, { confirmed: 1, confirmedOnline: 1 })).toBeNull();
  });

  it("lets walk-ins use any free place and labels the count", () => {
    expect(walkInRoom({ capacity: 20 }, 19)).toBe(true);
    expect(walkInRoom({ capacity: 20 }, 20)).toBe(false);
    expect(walkInRoom({ capacity: null }, 10_000)).toBe(true);
    expect(placesTakenLabel(18, 20)).toBe("18 of 20 places taken");
    expect(placesTakenLabel(7, null)).toBe("7 in");
    expect(walkInFullMessage(20, 20)).toBe("Full: 20 of 20 places taken.");
  });
});
