import { describe, expect, it } from "vitest";
import {
  childAttendeeKey,
  childNameProblem,
  childrenShortOfPlaces,
  childrenShortOfPlacesMessage,
  isChildAttendeeKey,
  tooManyChildrenMessage,
} from "@/lib/childRegistration";
import { childRegistrationSchema, updateEventSchema } from "@/lib/validators";
import { publicRsvpResult } from "@/lib/rsvpPublicResult";
import { eventGroupInputSchema } from "@/lib/validators";

describe("registering children (docs/FEATURES.md)", () => {
  it("keys a child by the parent's registration, never by the shared email", () => {
    expect(childAttendeeKey("rsvp_1", 0)).toBe("child:rsvp_1:1");
    expect(isChildAttendeeKey("child:rsvp_1:2")).toBe(true);
    expect(isChildAttendeeKey("guest:parent@example.test")).toBe(false);
    expect(isChildAttendeeKey(null)).toBe(false);
  });

  it("refuses a child with the parent's name and the same child twice, ignoring case and spaces", () => {
    expect(childNameProblem("Priya Rao", ["Kiran Rao", "Meera Rao"])).toBeNull();
    expect(childNameProblem("Priya Rao", [" priya  RAO"])).toBe("priya  RAO is your name. Add each child with their own name.");
    expect(childNameProblem("Priya Rao", ["Kiran", "KIRAN "])).toBe("KIRAN is in this registration twice. Each child needs their own name.");
  });

  it("never splits a registration across the last places", () => {
    expect(childrenShortOfPlaces(null, 4)).toBe(false);
    expect(childrenShortOfPlaces(0, 4)).toBe(false);
    expect(childrenShortOfPlaces(3, 3)).toBe(false);
    expect(childrenShortOfPlaces(2, 3)).toBe(true);
    expect(childrenShortOfPlacesMessage(1, 1)).toBe("Only 1 place is left, not enough for you and your child. Register fewer children, or ask the organiser.");
    expect(childrenShortOfPlacesMessage(2, 3)).toContain("Only 2 places are left, not enough for you and your 3 children");
    expect(tooManyChildrenMessage(1)).toBe("Register at most 1 child with you.");
    expect(tooManyChildrenMessage(3)).toBe("Register at most 3 children with you.");
  });

  it("takes at most ten children by name, and refuses unknown keys", () => {
    expect(childRegistrationSchema.safeParse({ children: [{ name: "Kiran" }], guardianConsent: true }).success).toBe(true);
    expect(childRegistrationSchema.safeParse({ children: Array.from({ length: 11 }, (_, index) => ({ name: `Kid ${index}` })) }).success).toBe(false);
    expect(childRegistrationSchema.safeParse({ children: [{ name: "Kiran", email: "kid@example.test" }] }).success).toBe(false);
    expect(childRegistrationSchema.safeParse({ children: [{ name: "Ki\u0000ran" }] }).success).toBe(false);
  });

  it("passes children's tickets on only to a signed-in parent; a guest's answer never mentions children", () => {
    const data = { status: "CONFIRMED" as const, ticketToken: "t", teamId: null, children: [{ name: "Kiran", ticketToken: "k" }] };
    expect(publicRsvpResult(data, { signedIn: true })?.children).toEqual([{ name: "Kiran", ticketToken: "k" }]);
    expect(publicRsvpResult(data, { signedIn: false })).not.toHaveProperty("children");
    expect(publicRsvpResult({ status: "CONFIRMED", ticketToken: null }, { signedIn: false })).not.toHaveProperty("children");
  });

  it("reads the organiser settings for events and groups within 1 to 10", () => {
    const event = { organisationSlug: "org", eventId: "e1", title: "T", startDateTime: "2035-01-01T10:00:00.000Z", endDateTime: "2035-01-01T12:00:00.000Z", timezone: "UTC", location: "Hall", isOnline: false, status: "DRAFT", privacyType: "PUBLIC" };
    expect(updateEventSchema.parse({ ...event, allowChildren: "true", maxChildrenPerRegistration: "4" })).toMatchObject({ allowChildren: true, maxChildrenPerRegistration: 4 });
    // Omitted (older forms, the mobile app) leaves the stored settings alone.
    const omitted = updateEventSchema.parse(event);
    expect(omitted.allowChildren).toBeUndefined();
    expect(omitted.maxChildrenPerRegistration).toBeUndefined();
    expect(updateEventSchema.safeParse({ ...event, maxChildrenPerRegistration: "11" }).success).toBe(false);
    const group = { title: "G", startDateTime: "2035-01-01T09:00", endDateTime: "2035-01-01T17:00", timezone: "UTC" };
    expect(eventGroupInputSchema.parse(group)).toMatchObject({ allowChildren: false, maxChildrenPerRegistration: 3 });
    expect(eventGroupInputSchema.parse(group).maxPeoplePerBooking).toBeUndefined();
    expect(eventGroupInputSchema.safeParse({ ...group, maxChildrenPerRegistration: 0 }).success).toBe(false);
  });
});
