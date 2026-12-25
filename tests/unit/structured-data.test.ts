import { EventPrivacyType, EventStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { shouldIndexPublicEvent } from "@/lib/eventVisibility";
import {
  STRUCTURED_DESCRIPTION_MAX,
  STRUCTURED_SUB_EVENTS_MAX,
  absoluteImageUrl,
  eventJsonLd,
  eventPageDescriptionSource,
  eventPageEmitsStructuredData,
  eventPageTakesRegistration,
  groupJsonLd,
  organisationJsonLd,
  plainTextSummary,
  serializeJsonLd,
  seriesDateJsonLd,
  sessionJsonLd,
  structuredDate,
  structuredEventStatus,
  type StructuredEvent,
} from "@/lib/structuredData";

const origin = "https://events.example.org";
const organisation = { name: "Riverside Coders", slug: "riverside-coders" };

function baseEvent(overrides: Partial<StructuredEvent> = {}): StructuredEvent {
  return {
    title: "Spring Meetup",
    slug: "spring-meetup",
    description: "An evening of short talks.",
    status: EventStatus.PUBLISHED,
    start: new Date("2027-03-14T13:30:00.000Z"),
    end: new Date("2027-03-14T16:30:00.000Z"),
    timezone: "Asia/Kolkata",
    coverImageUrl: "/api/uploads/organisations/org1/covers/abc.webp",
    place: { isOnline: false, location: "Community Hall, Riverside", mapLinkUrl: "https://maps.example.com/?q=hall" },
    full: false,
    performers: [{ name: "Ada Lovelace", slug: "ada" }],
    ...overrides,
  };
}

describe("serializeJsonLd", () => {
  it("escapes characters that could end the script element or confuse a parser", () => {
    const json = serializeJsonLd({ name: "</script><script>alert(1)</script> & \u2028\u2029 >" });
    expect(json).not.toMatch(/[<>&\u2028\u2029]/);
    expect(json).toContain("\\u003c/script\\u003e");
    expect(JSON.parse(json)).toEqual({ name: "</script><script>alert(1)</script> & \u2028\u2029 >" });
  });
});

describe("helpers", () => {
  it("writes dates with the event's own offset", () => {
    expect(structuredDate(new Date("2027-03-14T13:30:00.000Z"), "Asia/Kolkata")).toBe("2027-03-14T19:00:00+05:30");
    expect(structuredDate("2027-07-01T12:00:00.000Z", "Europe/London")).toBe("2027-07-01T13:00:00+01:00");
    expect(structuredDate("2027-01-01T12:00:00.000Z", "America/New_York")).toBe("2027-01-01T07:00:00-05:00");
    // A legacy invalid zone falls back to UTC instead of throwing.
    expect(structuredDate("2027-01-01T12:00:00.000Z", "Not/AZone")).toBe("2027-01-01T12:00:00+00:00");
  });

  it("summarises plain text on one line and cuts long text at a word", () => {
    expect(plainTextSummary("  Line one\n\nline   two ")).toBe("Line one line two");
    const long = "word ".repeat(400);
    const summary = plainTextSummary(long);
    expect(summary.length).toBeLessThanOrEqual(STRUCTURED_DESCRIPTION_MAX);
    expect(summary.endsWith("word…")).toBe(true);
  });

  it("uses only plain upload paths for images, rebased on the current origin", () => {
    expect(absoluteImageUrl(origin, "/api/uploads/organisations/o/covers/a.webp")).toBe(`${origin}/api/uploads/organisations/o/covers/a.webp`);
    expect(absoluteImageUrl(origin, "https://old.example.net/api/uploads/organisations/o/covers/a.webp")).toBe(`${origin}/api/uploads/organisations/o/covers/a.webp`);
    expect(absoluteImageUrl(origin, "https://tracker.example.net/pixel.gif")).toBeNull();
    expect(absoluteImageUrl(origin, "/api/uploads/../exports/account")).toBeNull();
    expect(absoluteImageUrl(origin, "javascript:alert(1)")).toBeNull();
    expect(absoluteImageUrl(origin, null)).toBeNull();
    // A stored host the URL parser refuses is left out instead of failing the page.
    expect(absoluteImageUrl(origin, "https://bad host/api/uploads/organisations/o/covers/a.webp")).toBeNull();
  });

  it("maps cancelled to EventCancelled and everything else to EventScheduled", () => {
    expect(structuredEventStatus(EventStatus.CANCELLED)).toBe("https://schema.org/EventCancelled");
    expect(structuredEventStatus(EventStatus.PUBLISHED)).toBe("https://schema.org/EventScheduled");
  });
});

describe("which pages emit structured data", () => {
  const cases: Array<[EventStatus, EventPrivacyType, boolean, boolean]> = [
    [EventStatus.PUBLISHED, EventPrivacyType.PUBLIC, false, true],
    [EventStatus.PUBLISHED, EventPrivacyType.APPROVAL_REQUIRED, true, true],
    [EventStatus.PUBLISHED, EventPrivacyType.APPROVAL_REQUIRED, false, false],
    [EventStatus.PUBLISHED, EventPrivacyType.HIDDEN_LINK, false, false],
    [EventStatus.PUBLISHED, EventPrivacyType.INVITE_ONLY, false, false],
    [EventStatus.DRAFT, EventPrivacyType.PUBLIC, false, false],
    [EventStatus.HIDDEN, EventPrivacyType.PUBLIC, false, false],
    [EventStatus.CANCELLED, EventPrivacyType.PUBLIC, false, false],
  ];
  it.each(cases)("%s %s listed=%s → %s", (status, privacy, listed, expected) => {
    const indexable = shouldIndexPublicEvent(status, privacy, listed);
    expect(eventPageEmitsStructuredData({ indexable, websiteReleased: true })).toBe(expected);
  });

  it("never emits for an unreleased website", () => {
    expect(eventPageEmitsStructuredData({ indexable: true, websiteReleased: false })).toBe(false);
  });
});

describe("eventJsonLd", () => {
  it("describes an in-person event with every required field", () => {
    expect(eventJsonLd(origin, organisation, baseEvent())).toEqual({
      "@context": "https://schema.org",
      "@type": "Event",
      name: "Spring Meetup",
      url: `${origin}/riverside-coders/spring-meetup`,
      startDate: "2027-03-14T19:00:00+05:30",
      endDate: "2027-03-14T22:00:00+05:30",
      eventStatus: "https://schema.org/EventScheduled",
      eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
      location: { "@type": "Place", name: "Community Hall, Riverside", address: "Community Hall, Riverside", hasMap: "https://maps.example.com/?q=hall" },
      image: [`${origin}/api/uploads/organisations/org1/covers/abc.webp`],
      description: "An evening of short talks.",
      organizer: { "@type": "Organization", name: "Riverside Coders", url: `${origin}/riverside-coders` },
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: 0, availability: "https://schema.org/InStock", url: `${origin}/riverside-coders/spring-meetup` },
      performer: [{ "@type": "Person", name: "Ada Lovelace", url: `${origin}/riverside-coders/spring-meetup/speakers/ada` }],
    });
  });

  it("never exposes an online event's meeting link", () => {
    const data = eventJsonLd(origin, organisation, baseEvent({ place: { isOnline: true, location: "https://meet.example.com/secret-room" } }));
    expect(data.eventAttendanceMode).toBe("https://schema.org/OnlineEventAttendanceMode");
    expect(data.location).toEqual({ "@type": "VirtualLocation", url: `${origin}/riverside-coders/spring-meetup` });
    expect(serializeJsonLd(data)).not.toContain("secret-room");
  });

  it("marks a full event sold out and leaves optional fields out when empty", () => {
    const data = eventJsonLd(origin, organisation, baseEvent({ full: true, description: " ", coverImageUrl: null, performers: [], place: { isOnline: false, location: "" } }));
    expect(data.offers).toMatchObject({ availability: "https://schema.org/SoldOut" });
    expect(data).not.toHaveProperty("description");
    expect(data).not.toHaveProperty("image");
    expect(data).not.toHaveProperty("performer");
    expect(data).not.toHaveProperty("location");
    expect(data.eventAttendanceMode).toBe("https://schema.org/OfflineEventAttendanceMode");
  });

  it("points a grouped event's offer at its group page and names the group as superEvent", () => {
    const data = eventJsonLd(origin, organisation, baseEvent({ registrationPath: "/riverside-coders/g/festival", group: { title: "Festival", slug: "festival" } }));
    expect(data.offers).toMatchObject({ url: `${origin}/riverside-coders/g/festival` });
    expect(data.superEvent).toEqual({ "@type": "Event", name: "Festival", url: `${origin}/riverside-coders/g/festival` });
  });

  it("claims no offer when the page has no way to register", () => {
    const data = eventJsonLd(origin, organisation, baseEvent({ registrationOpen: false }));
    expect(data).not.toHaveProperty("offers");
    expect(eventJsonLd(origin, organisation, baseEvent({ registrationOpen: true })).offers).toMatchObject({ availability: "https://schema.org/InStock" });
  });

  it("drops an unsafe map link", () => {
    const data = eventJsonLd(origin, organisation, baseEvent({ place: { isOnline: false, location: "Hall", mapLinkUrl: "javascript:alert(1)" } }));
    expect(data.location).toEqual({ "@type": "Place", name: "Hall", address: "Hall" });
  });
});

describe("eventPageTakesRegistration", () => {
  const open = { published: true, ended: false, registrationClosed: false, grouped: false, groupPagePublished: false, walkInOnly: false };

  it("is true only while the page's own form would take a registration", () => {
    expect(eventPageTakesRegistration(open)).toBe(true);
    expect(eventPageTakesRegistration({ ...open, registrationClosed: true })).toBe(false);
    expect(eventPageTakesRegistration({ ...open, ended: true })).toBe(false);
    expect(eventPageTakesRegistration({ ...open, published: false })).toBe(false);
  });

  it("counts a grouped event only while its group page is published and takes registration", () => {
    expect(eventPageTakesRegistration({ ...open, grouped: true, groupPagePublished: true })).toBe(true);
    expect(eventPageTakesRegistration({ ...open, grouped: true, groupPagePublished: false })).toBe(false);
    expect(eventPageTakesRegistration({ ...open, grouped: true, groupPagePublished: true, walkInOnly: true })).toBe(false);
    // A walk-in only event outside a group takes nobody online either (docs/FEATURES.md, "On-the-spot registration").
    expect(eventPageTakesRegistration({ ...open, walkInOnly: true })).toBe(false);
    expect(eventPageTakesRegistration({ ...open, grouped: true, groupPagePublished: true, registrationClosed: true })).toBe(false);
  });
});

describe("eventPageDescriptionSource", () => {
  it("uses the About text only while the About section is shown", () => {
    expect(eventPageDescriptionSource({ aboutSectionVisible: true, aboutText: "Rich about text", description: "Short" })).toBe("Rich about text");
    expect(eventPageDescriptionSource({ aboutSectionVisible: false, aboutText: "Rich about text", description: "Short" })).toBe("Short");
    expect(eventPageDescriptionSource({ aboutSectionVisible: true, aboutText: null, description: "Short" })).toBe("Short");
    // With the section off, only the meta description's 160 characters are used.
    expect(eventPageDescriptionSource({ aboutSectionVisible: false, aboutText: "Rich", description: "x".repeat(400) })).toBe("x".repeat(160));
  });
});

describe("sessionJsonLd", () => {
  it("is an Event with the event as superEvent and the session's speakers", () => {
    const data = sessionJsonLd(origin, organisation, baseEvent(), {
      title: "Opening keynote",
      slug: "keynote",
      descriptionText: "Welcome & intro",
      start: new Date("2027-03-14T13:45:00.000Z"),
      end: new Date("2027-03-14T14:15:00.000Z"),
      performers: [{ name: "Grace Hopper", slug: "grace" }],
    });
    expect(data).toMatchObject({
      "@type": "Event",
      name: "Opening keynote",
      url: `${origin}/riverside-coders/spring-meetup/sessions/keynote`,
      startDate: "2027-03-14T19:15:00+05:30",
      endDate: "2027-03-14T19:45:00+05:30",
      description: "Welcome & intro",
      isAccessibleForFree: true,
      performer: [{ "@type": "Person", name: "Grace Hopper", url: `${origin}/riverside-coders/spring-meetup/speakers/grace` }],
      superEvent: { "@type": "Event", name: "Spring Meetup", url: `${origin}/riverside-coders/spring-meetup`, startDate: "2027-03-14T19:00:00+05:30" },
      location: { "@type": "Place", name: "Community Hall, Riverside" },
    });
    expect(data).not.toHaveProperty("offers");
  });
});

describe("seriesDateJsonLd", () => {
  it("is an Event whose superEvent is the EventSeries, with no invented location", () => {
    const data = seriesDateJsonLd(origin, organisation, {
      instanceId: "inst123",
      seriesTitle: "Weekly Study Group",
      description: "Bring a laptop.",
      status: EventStatus.PUBLISHED,
      start: "2027-04-06T17:00:00.000Z",
      end: "2027-04-06T18:00:00.000Z",
      timezone: "UTC",
      full: true,
    });
    expect(data).toEqual({
      "@context": "https://schema.org",
      "@type": "Event",
      name: "Weekly Study Group",
      url: `${origin}/riverside-coders/i/inst123`,
      startDate: "2027-04-06T17:00:00+00:00",
      endDate: "2027-04-06T18:00:00+00:00",
      eventStatus: "https://schema.org/EventScheduled",
      description: "Bring a laptop.",
      organizer: { "@type": "Organization", name: "Riverside Coders", url: `${origin}/riverside-coders` },
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: 0, availability: "https://schema.org/SoldOut", url: `${origin}/riverside-coders/i/inst123` },
      superEvent: { "@type": "EventSeries", name: "Weekly Study Group", organizer: { "@type": "Organization", name: "Riverside Coders", url: `${origin}/riverside-coders` } },
    });
  });

  it("claims no offer for a past date, whose page shows no RSVP form", () => {
    const data = seriesDateJsonLd(origin, organisation, {
      instanceId: "inst123",
      seriesTitle: "Weekly Study Group",
      description: "",
      status: EventStatus.PUBLISHED,
      start: "2026-04-06T17:00:00.000Z",
      end: "2026-04-06T18:00:00.000Z",
      timezone: "UTC",
      full: false,
      registrationOpen: false,
    });
    expect(data).not.toHaveProperty("offers");
    expect(data.superEvent).toMatchObject({ "@type": "EventSeries" });
  });
});

describe("groupJsonLd", () => {
  const group = {
    title: "Summer Festival",
    slug: "summer-festival",
    description: "Three days of workshops.",
    start: "2027-06-01T08:00:00.000Z",
    end: "2027-06-03T18:00:00.000Z",
    timezone: "Europe/London",
    location: "Riverside Park",
    mapLinkUrl: null,
    coverImageUrl: null,
    full: false,
    subEvents: [
      { title: "Main entry", slug: "main-entry", start: "2027-06-01T08:00:00.000Z", end: "2027-06-01T18:00:00.000Z", timezone: "Europe/London", isOnline: false, location: "Gate A" },
      { title: "Online workshop", slug: "online-workshop", start: "2027-06-02T10:00:00.000Z", end: "2027-06-02T11:00:00.000Z", timezone: "Europe/London", isOnline: true, location: "https://meet.example.com/private" },
    ],
  };

  it("is an Event with subEvents and a mixed attendance mode for online and in-person parts", () => {
    const data = groupJsonLd(origin, organisation, group);
    expect(data).toMatchObject({
      "@type": "Event",
      name: "Summer Festival",
      url: `${origin}/riverside-coders/g/summer-festival`,
      startDate: "2027-06-01T09:00:00+01:00",
      eventAttendanceMode: "https://schema.org/MixedEventAttendanceMode",
      location: { "@type": "Place", name: "Riverside Park" },
      offers: { availability: "https://schema.org/InStock", url: `${origin}/riverside-coders/g/summer-festival` },
    });
    expect(data.subEvent).toEqual([
      expect.objectContaining({ "@type": "Event", name: "Main entry", url: `${origin}/riverside-coders/main-entry`, location: { "@type": "Place", name: "Gate A", address: "Gate A" } }),
      expect.objectContaining({ name: "Online workshop", location: { "@type": "VirtualLocation", url: `${origin}/riverside-coders/online-workshop` } }),
    ]);
    expect(serializeJsonLd(data)).not.toContain("meet.example.com");
  });

  it("is offline without online parts, leaves subEvent out when none may be indexed, and caps the list", () => {
    expect(groupJsonLd(origin, organisation, { ...group, subEvents: [] })).not.toHaveProperty("subEvent");
    expect(groupJsonLd(origin, organisation, { ...group, subEvents: [group.subEvents[0]] }).eventAttendanceMode).toBe("https://schema.org/OfflineEventAttendanceMode");
    const many = Array.from({ length: STRUCTURED_SUB_EVENTS_MAX + 5 }, (_, index) => ({ ...group.subEvents[0], slug: `e-${index}` }));
    expect((groupJsonLd(origin, organisation, { ...group, subEvents: many }).subEvent as unknown[]).length).toBe(STRUCTURED_SUB_EVENTS_MAX);
  });

  it("claims no offer when the group lists no event that takes registration", () => {
    expect(groupJsonLd(origin, organisation, { ...group, registrationOpen: false })).not.toHaveProperty("offers");
  });

  it("uses a virtual location when the whole group is online", () => {
    const data = groupJsonLd(origin, organisation, { ...group, location: "", subEvents: [group.subEvents[1]] });
    expect(data.eventAttendanceMode).toBe("https://schema.org/OnlineEventAttendanceMode");
    expect(data.location).toEqual({ "@type": "VirtualLocation", url: `${origin}/riverside-coders/g/summer-festival` });
  });
});

describe("organisationJsonLd", () => {
  it("is an Organization with its public page, logo and description only", () => {
    expect(organisationJsonLd(origin, { ...organisation, description: "Monthly meetups.", logoUrl: "/api/uploads/organisations/o/logos/l.webp" })).toEqual({
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "Riverside Coders",
      url: `${origin}/riverside-coders`,
      logo: `${origin}/api/uploads/organisations/o/logos/l.webp`,
      description: "Monthly meetups.",
    });
    expect(organisationJsonLd(origin, organisation)).toEqual({
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "Riverside Coders",
      url: `${origin}/riverside-coders`,
    });
  });
});
