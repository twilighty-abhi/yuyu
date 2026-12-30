import { describe, expect, it } from "vitest";
import { locationForRegistration, onlineMeetingUrl, ticketJoinUrl, withoutMeetingLink } from "@/lib/onlineJoinLink";

const now = new Date("2027-03-01T10:00:00.000Z");
const later = new Date("2027-03-01T12:00:00.000Z");
const meeting = "https://meet.example.test/abc-defg-hij";
const onlineEvent = { isOnline: true, location: meeting, status: "PUBLISHED", endDateTime: later };

describe("onlineMeetingUrl", () => {
  it("returns the normalised link of an online event", () => {
    expect(onlineMeetingUrl({ isOnline: true, location: `  ${meeting}  ` })).toBe(meeting);
    expect(onlineMeetingUrl({ isOnline: true, location: "http://video.example.test/room" })).toBe("http://video.example.test/room");
  });

  it("never treats an in-person venue as a meeting link, even when it is a URL", () => {
    expect(onlineMeetingUrl({ isOnline: false, location: meeting })).toBeNull();
  });

  it("refuses anything but http(s)", () => {
    for (const location of ["javascript:alert(1)", "data:text/html,hi", "ftp://files.example.test/x", "zoom.us/j/123", "Zoom, link by email", "", "   ", null, undefined]) {
      expect(onlineMeetingUrl({ isOnline: true, location })).toBeNull();
    }
  });
});

describe("ticketJoinUrl", () => {
  it("gives a confirmed guest the link before the event ends", () => {
    expect(ticketJoinUrl({ registrationStatus: "CONFIRMED", event: onlineEvent, now })).toBe(meeting);
  });

  it("keeps the link from waitlisted, pending and declined registrations", () => {
    for (const registrationStatus of ["WAITLISTED", "PENDING_APPROVAL", "REJECTED"]) {
      expect(ticketJoinUrl({ registrationStatus, event: onlineEvent, now })).toBeNull();
    }
  });

  it("offers nothing for a cancelled or ended event", () => {
    expect(ticketJoinUrl({ registrationStatus: "CONFIRMED", event: { ...onlineEvent, status: "CANCELLED" }, now })).toBeNull();
    expect(ticketJoinUrl({ registrationStatus: "CONFIRMED", event: { ...onlineEvent, endDateTime: now }, now })).toBeNull();
    expect(ticketJoinUrl({ registrationStatus: "CONFIRMED", event: { ...onlineEvent, endDateTime: new Date("2027-03-01T09:00:00.000Z") }, now })).toBeNull();
  });

  it("offers nothing for an in-person event or an unsafe link", () => {
    expect(ticketJoinUrl({ registrationStatus: "CONFIRMED", event: { ...onlineEvent, isOnline: false }, now })).toBeNull();
    expect(ticketJoinUrl({ registrationStatus: "CONFIRMED", event: { ...onlineEvent, location: "javascript:alert(1)" }, now })).toBeNull();
  });
});

describe("withoutMeetingLink", () => {
  it("blanks an online event's stored location and keeps everything else", () => {
    const event = { id: "e1", isOnline: true, location: meeting, title: "Webinar" };
    expect(withoutMeetingLink(event)).toEqual({ id: "e1", isOnline: true, location: "", title: "Webinar" });
    expect(event.location).toBe(meeting);
  });

  it("keeps an in-person venue", () => {
    const event = { isOnline: false, location: "Town Hall" };
    expect(withoutMeetingLink(event)).toBe(event);
  });
});

describe("locationForRegistration", () => {
  const online = { isOnline: true, location: "https://meet.example.test/abc" };
  const venue = { isOnline: false, location: "Town Hall" };
  it("gives the meeting link only to a confirmed registration", () => {
    expect(locationForRegistration(online, "CONFIRMED")).toBe("https://meet.example.test/abc");
    for (const status of ["WAITLISTED", "PENDING_APPROVAL", "REJECTED"]) expect(locationForRegistration(online, status)).toBe("");
  });
  it("always gives an in-person venue", () => {
    expect(locationForRegistration(venue, "WAITLISTED")).toBe("Town Hall");
    expect(locationForRegistration(venue, "CONFIRMED")).toBe("Town Hall");
  });
});
