import { describe, expect, it } from "vitest";
import { guestRegistration, isIssuedTicket, takesCapacity } from "@/lib/registrationKinds";
import { isAttendanceCheckRecipient } from "@/lib/attendanceCheck";
import {
  SPONSOR_STAFF_PASSES_MAX,
  addSponsorStaffSchema,
  dailyStaffPassCap,
  isSponsorStaffAttendeeKey,
  maskStaffEmail,
  organiserRemoveSponsorStaffSchema,
  removeSponsorStaffSchema,
  setSponsorStaffLimitSchema,
  sponsorStaffAttendeeKey,
  sponsorStaffOpen,
  staffPassUsage,
} from "@/lib/sponsorStaff";

const target = { organisationSlug: "riverside-makers", eventId: "evt_1" };

describe("sponsor staff passes: rules", () => {
  it("leaves crew and staff passes out of capacity and the guest flows", () => {
    expect(takesCapacity).toEqual({ isCrew: false, sponsorId: null, speakerId: null });
    expect(guestRegistration).toEqual(takesCapacity);
    expect(isIssuedTicket({ isCrew: true })).toBe(true);
    expect(isIssuedTicket({ isCrew: false, sponsorId: "sp_1" })).toBe(true);
    expect(isIssuedTicket({ isCrew: false, sponsorId: null })).toBe(false);
    expect(isIssuedTicket({})).toBe(false);
  });

  it("never asks a staff pass holder the attendance question", () => {
    expect(isAttendanceCheckRecipient({ status: "CONFIRMED", eventId: "evt_1", isCrew: false, sponsorId: null })).toBe(true);
    expect(isAttendanceCheckRecipient({ status: "CONFIRMED", eventId: "evt_1", isCrew: false, sponsorId: "sp_1" })).toBe(false);
  });

  it("keys a pass by sponsor and lower-cased email, never like a guest or account", () => {
    const key = sponsorStaffAttendeeKey("sp_1", "  Ada@Example.TEST ");
    expect(key).toBe("sponsor:sp_1:ada@example.test");
    expect(isSponsorStaffAttendeeKey(key)).toBe(true);
    expect(isSponsorStaffAttendeeKey("guest:ada@example.test")).toBe(false);
    expect(isSponsorStaffAttendeeKey(null)).toBe(false);
    // Two sponsors naming one address get two different keys.
    expect(sponsorStaffAttendeeKey("sp_2", "ada@example.test")).not.toBe(key);
  });

  it("masks addresses for the portal", () => {
    expect(maskStaffEmail("ada.lovelace@example.test")).toBe("a•••@example.test");
    expect(maskStaffEmail("x@y.test")).toBe("x•••@y.test");
    expect(maskStaffEmail("not-an-address")).toBe("•••");
    expect(maskStaffEmail("@example.test")).toBe("•••");
  });

  it("is open until the event ends, and never for a cancelled event", () => {
    const now = new Date("2031-03-14T12:00:00.000Z");
    expect(sponsorStaffOpen({ status: "PUBLISHED", endDateTime: new Date("2031-03-14T12:00:01.000Z") }, now)).toBe(true);
    expect(sponsorStaffOpen({ status: "DRAFT", endDateTime: "2031-03-15T00:00:00.000Z" }, now)).toBe(true);
    expect(sponsorStaffOpen({ status: "PUBLISHED", endDateTime: now }, now)).toBe(false);
    expect(sponsorStaffOpen({ status: "CANCELLED", endDateTime: new Date("2031-04-01T00:00:00.000Z") }, now)).toBe(false);
  });

  it("caps the passes sent per day at twice the limit, and at least 20", () => {
    expect(dailyStaffPassCap(1)).toBe(20);
    expect(dailyStaffPassCap(10)).toBe(20);
    expect(dailyStaffPassCap(15)).toBe(30);
    expect(dailyStaffPassCap(100)).toBe(200);
  });

  it("words the usage", () => {
    expect(staffPassUsage(0, 1)).toBe("0 of 1 staff pass used");
    expect(staffPassUsage(2, 5)).toBe("2 of 5 staff passes used");
  });
});

describe("sponsor staff passes: validators", () => {
  it("takes a plain name and a valid address, and nothing else", () => {
    expect(addSponsorStaffSchema.parse({ name: "  Ada\u0007 Lovelace ", email: " ADA@Example.test " })).toEqual({ name: "Ada Lovelace", email: "ada@example.test" });
    expect(addSponsorStaffSchema.safeParse({ name: "", email: "ada@example.test" }).success).toBe(false);
    expect(addSponsorStaffSchema.safeParse({ name: "Ada", email: "not an email" }).success).toBe(false);
    expect(addSponsorStaffSchema.safeParse({ name: "A".repeat(121), email: "ada@example.test" }).success).toBe(false);
    expect(addSponsorStaffSchema.safeParse({ name: "Ada", email: "ada@example.test", sponsorId: "other" }).success).toBe(false);
    expect(addSponsorStaffSchema.safeParse({ name: "Ada\u0000", email: "ada@example.test" }).success).toBe(false);
  });

  it("limits the organiser's number to 0..100 whole passes", () => {
    expect(setSponsorStaffLimitSchema.parse({ ...target, sponsorId: "sp_1", limit: "5" }).limit).toBe(5);
    expect(setSponsorStaffLimitSchema.parse({ ...target, sponsorId: "sp_1", limit: 0 }).limit).toBe(0);
    expect(setSponsorStaffLimitSchema.parse({ ...target, sponsorId: "sp_1", limit: SPONSOR_STAFF_PASSES_MAX }).limit).toBe(100);
    for (const limit of [-1, 101, 2.5, "lots"]) {
      expect(setSponsorStaffLimitSchema.safeParse({ ...target, sponsorId: "sp_1", limit }).success, String(limit)).toBe(false);
    }
  });

  it("names one pass to remove", () => {
    expect(removeSponsorStaffSchema.safeParse({ staffId: "rsvp_1" }).success).toBe(true);
    expect(removeSponsorStaffSchema.safeParse({ staffId: "" }).success).toBe(false);
    expect(removeSponsorStaffSchema.safeParse({ staffId: "rsvp_1", sponsorId: "sp_2" }).success).toBe(false);
    expect(organiserRemoveSponsorStaffSchema.safeParse({ ...target, staffId: "rsvp_1" }).success).toBe(true);
    expect(organiserRemoveSponsorStaffSchema.safeParse({ staffId: "rsvp_1" }).success).toBe(false);
  });
});
