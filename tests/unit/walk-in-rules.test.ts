import { describe, expect, it } from "vitest";
import {
  asksAtDoor,
  allowsWalkIns,
  doorOpensLabel,
  doorRegistrationState,
  doorRegistrationWindow,
  effectiveEntryMode,
  onlinePlaceLimit,
  onlinePlacesLeft,
  onlineRegistrationFull,
  placesTakenLabel,
  takesOnlineRegistration,
  takesStandaloneWalkIns,
  walkInFullMessage,
  walkInRoom,
  walkInSettingRefusal,
  WALK_INS_NOT_FOR_TEAMS,
} from "@/lib/walkInRules";

const grouped = { eventGroupId: "group-1" };

describe("walk-in entry rules", () => {
  it("applies the stored entry mode, in a group or not", () => {
    // The settings keep events that can't take walk-ins on REGISTRATION_ONLY,
    // and an event leaving a group goes back to it (docs/FEATURES.md, "On-the-spot registration").
    expect(effectiveEntryMode({ eventGroupId: null, entryMode: "WALK_IN" })).toBe("WALK_IN");
    expect(allowsWalkIns({ eventGroupId: null, entryMode: "BOTH" })).toBe(true);
    expect(allowsWalkIns({ eventGroupId: null, entryMode: "REGISTRATION_ONLY" })).toBe(false);
    expect(allowsWalkIns({ ...grouped, entryMode: "REGISTRATION_ONLY" })).toBe(false);
    expect(allowsWalkIns({ ...grouped, entryMode: "WALK_IN" })).toBe(true);
    expect(allowsWalkIns({ ...grouped, entryMode: "BOTH" })).toBe(true);
    expect(takesOnlineRegistration({ ...grouped, entryMode: "WALK_IN" })).toBe(false);
    expect(takesOnlineRegistration({ ...grouped, entryMode: "BOTH" })).toBe(true);
    expect(takesOnlineRegistration({ eventGroupId: null, entryMode: "WALK_IN" })).toBe(false);
    expect(takesOnlineRegistration({ eventGroupId: null, entryMode: "REGISTRATION_ONLY" })).toBe(true);
  });

  it("holds places back from online registration only in BOTH", () => {
    const both = { ...grouped, entryMode: "BOTH" as const, capacity: 20, walkInPlaces: 5 };
    expect(onlinePlaceLimit(both)).toBe(15);
    expect(onlinePlaceLimit({ ...both, entryMode: "REGISTRATION_ONLY" })).toBe(20);
    expect(onlinePlaceLimit({ ...both, eventGroupId: null })).toBe(15);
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

  it("takes walk-ins outside a group only for individual events", () => {
    expect(walkInSettingRefusal({ eventGroupId: null, registrationMode: "TEAM" })).toBe(WALK_INS_NOT_FOR_TEAMS);
    expect(walkInSettingRefusal({ eventGroupId: null, registrationMode: "INDIVIDUAL" })).toBeNull();
    expect(walkInSettingRefusal({ ...grouped, registrationMode: "INDIVIDUAL" })).toBeNull();
    expect(takesStandaloneWalkIns({ eventGroupId: null, registrationMode: "INDIVIDUAL", entryMode: "WALK_IN" })).toBe(true);
    expect(takesStandaloneWalkIns({ eventGroupId: null, registrationMode: "INDIVIDUAL", entryMode: "BOTH" })).toBe(true);
    expect(takesStandaloneWalkIns({ eventGroupId: null, registrationMode: "INDIVIDUAL", entryMode: "REGISTRATION_ONLY" })).toBe(false);
    // Grouped events take walk-ins by pass scan, never through Add walk-in or the door link.
    expect(takesStandaloneWalkIns({ ...grouped, registrationMode: "INDIVIDUAL", entryMode: "WALK_IN" })).toBe(false);
    expect(takesStandaloneWalkIns({ eventGroupId: null, registrationMode: "TEAM", entryMode: "WALK_IN" })).toBe(false);
  });

  it("opens the door registration link a set time before the start until the end", () => {
    const event = { startDateTime: new Date("2027-03-01T10:00:00Z"), endDateTime: new Date("2027-03-01T16:00:00Z") };
    expect(doorRegistrationWindow(event, 60)).toEqual({ opensAt: new Date("2027-03-01T09:00:00Z"), closesAt: event.endDateTime });
    expect(doorRegistrationState(event, 60, new Date("2027-03-01T08:59:59Z"))).toBe("not-yet");
    expect(doorRegistrationState(event, 60, new Date("2027-03-01T09:00:00Z"))).toBe("open");
    expect(doorRegistrationState(event, 60, new Date("2027-03-01T15:59:59Z"))).toBe("open");
    expect(doorRegistrationState(event, 60, new Date("2027-03-01T16:00:00Z"))).toBe("ended");
    expect(doorRegistrationState(event, 0, new Date("2027-03-01T09:59:00Z"))).toBe("not-yet");
    expect(doorOpensLabel(0)).toBe("at the start");
    expect(doorOpensLabel(60)).toBe("1 hour before the start");
    expect(doorOpensLabel(120)).toBe("2 hours before the start");
    expect(doorOpensLabel(90)).toBe("90 minutes before the start");
  });

  it("reads Ask at the door from a question's settings only when it is exactly true", () => {
    expect(asksAtDoor({ settings: { askAtDoor: true } })).toBe(true);
    expect(asksAtDoor({ settings: { askAtDoor: "yes" } })).toBe(false);
    expect(asksAtDoor({ settings: {} })).toBe(false);
    expect(asksAtDoor({ settings: null })).toBe(false);
    expect(asksAtDoor({})).toBe(false);
  });
});
