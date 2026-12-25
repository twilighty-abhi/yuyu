import { describe, expect, it } from "vitest";
import {
  calendarSubscribeLinks,
  calendarUid,
  createCalendarDocument,
  googleCalendarEventUrl,
  outlookCalendarEventUrl,
  type CalendarEntry,
} from "@/lib/calendarInvite";
import { addToCalendarLinks, publicEventLocation } from "@/lib/calendarLinks";
import {
  calendarFeedRewrite,
  eventCalendarPath,
  instanceCalendarPath,
  isPersonalFeedTokenShape,
  organisationFeedPath,
  personalFeedPath,
  programmeFeedPath,
  ticketCalendarPath,
} from "@/lib/calendarPaths";
import { generatePersonalFeedToken, hashPersonalFeedToken } from "@/lib/calendarFeedToken";
import { calendarEtag, etagMatches } from "@/lib/calendarResponse";
import { isReservedOrganisationSlug } from "@/lib/reservedSlugs";

const entry = (overrides: Partial<CalendarEntry> = {}): CalendarEntry => ({
  uid: calendarUid("event", "evt_1"),
  title: "Launch night",
  start: new Date("2030-03-14T18:00:00.000Z"),
  end: new Date("2030-03-14T21:00:00.000Z"),
  stamp: new Date("2030-01-01T09:00:00.000Z"),
  ...overrides,
});

describe("calendar documents", () => {
  it("writes a feed with its name, refresh hint and CRLF line ends", () => {
    const body = createCalendarDocument({ name: "Example Makers", refreshMinutes: 360, entries: [entry(), entry({ uid: calendarUid("instance", "inst_1"), title: "Weekly meetup" })] });
    expect(body.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
    expect(body.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(body).not.toMatch(/[^\r]\n/);
    expect(body).toContain("METHOD:PUBLISH\r\n");
    expect(body).toContain("NAME:Example Makers\r\n");
    expect(body).toContain("X-WR-CALNAME:Example Makers\r\n");
    expect(body).toContain("REFRESH-INTERVAL;VALUE=DURATION:PT360M\r\n");
    expect(body).toContain("X-PUBLISHED-TTL:PT360M\r\n");
    expect(body.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(body).toContain("UID:yuyu-event-evt_1\r\n");
    expect(body).toContain("UID:yuyu-instance-inst_1\r\n");
    expect(body).toContain("DTSTART:20300314T180000Z\r\n");
    expect(body).toContain("DTEND:20300314T210000Z\r\n");
    expect(body).toContain("DTSTAMP:20300101T090000Z\r\n");
  });

  it("is the same bytes for the same data, so the ETag only changes with an entry", () => {
    const one = createCalendarDocument({ name: "Feed", entries: [entry()] });
    const two = createCalendarDocument({ name: "Feed", entries: [entry()] });
    expect(one).toBe(two);
    expect(calendarEtag(one)).toBe(calendarEtag(two));
    expect(calendarEtag(createCalendarDocument({ name: "Feed", entries: [entry({ sequence: 1 })] }))).not.toBe(calendarEtag(one));
  });

  it("writes SEQUENCE when an event has been revised, and STATUS:CANCELLED for a cancelled one", () => {
    expect(createCalendarDocument({ entries: [entry()] })).not.toContain("SEQUENCE");
    const revised = createCalendarDocument({ entries: [entry({ sequence: 3, status: "CANCELLED" })] });
    expect(revised).toContain("SEQUENCE:3\r\n");
    expect(revised).toContain("STATUS:CANCELLED\r\n");
    expect(createCalendarDocument({ entries: [entry()] })).toContain("STATUS:CONFIRMED\r\n");
  });

  it("escapes text values so an organiser's title or description cannot add properties", () => {
    const body = createCalendarDocument({
      entries: [entry({ title: "Talks, demos; drinks\r\nEND:VEVENT\r\nBEGIN:VEVENT", description: "Line one\nLine two\\done", location: "Hall 1, Floor 2" })],
    });
    expect(body).toContain("SUMMARY:Talks\\, demos\\; drinks\\nEND:VEVENT\\nBEGIN:VEVENT\r\n");
    expect(body).toContain("DESCRIPTION:Line one\\nLine two\\\\done\r\n");
    expect(body).toContain("LOCATION:Hall 1\\, Floor 2\r\n");
    expect(body.split("\r\n").filter((line) => line === "BEGIN:VEVENT")).toHaveLength(1);
  });

  it("writes only plain http(s) URLs", () => {
    expect(createCalendarDocument({ entries: [entry({ url: "https://events.example.test/acme/launch" })] })).toContain("URL:https://events.example.test/acme/launch\r\n");
    for (const url of ["javascript:alert(1)", "data:text/plain,hi", "not a url", "webcal://events.example.test/x"]) {
      expect(createCalendarDocument({ entries: [entry({ url })] }), url).not.toContain("URL:");
    }
  });

  it("folds long UTF-8 lines to 75 octets and never writes a zero-length entry", () => {
    const body = createCalendarDocument({ entries: [entry({ title: `Planning ${"é".repeat(80)}`, end: new Date("2030-03-14T18:00:00.000Z") })] });
    const lines = body.split("\r\n").filter(Boolean);
    expect(lines.every((line) => Buffer.byteLength(line, "utf8") <= 75)).toBe(true);
    expect(body).toContain("DTEND:20300314T180100Z\r\n");
  });

  it("builds UIDs from the row id alone, never the host name", () => {
    expect(calendarUid("session", "ses_9")).toBe("yuyu-session-ses_9");
    expect(calendarUid("event", "evt_1")).not.toContain("@");
  });
});

describe("add to calendar links", () => {
  const event = {
    title: "Launch night",
    startDateTime: new Date("2030-03-14T18:00:00.000Z"),
    endDateTime: new Date("2030-03-14T21:00:00.000Z"),
    timezone: "Europe/London",
    location: "Hall 1",
    details: "https://events.example.test/acme/launch",
  };

  it("prefills Google and both Outlook flavours with the event and the page link only", () => {
    const google = new URL(googleCalendarEventUrl(event));
    expect(google.searchParams.get("details")).toBe("https://events.example.test/acme/launch");
    const outlook = new URL(outlookCalendarEventUrl(event));
    expect(outlook.origin).toBe("https://outlook.live.com");
    expect(outlook.pathname).toBe("/calendar/0/action/compose");
    expect(outlook.searchParams.get("rru")).toBe("addevent");
    expect(outlook.searchParams.get("subject")).toBe("Launch night");
    expect(outlook.searchParams.get("startdt")).toBe("2030-03-14T18:00:00.000Z");
    expect(outlook.searchParams.get("enddt")).toBe("2030-03-14T21:00:00.000Z");
    expect(outlook.searchParams.get("location")).toBe("Hall 1");
    expect(new URL(outlookCalendarEventUrl(event, "work")).origin).toBe("https://outlook.office.com");
  });

  it("keeps the ticket token out of every link but the ticket's own .ics download", () => {
    const token = "TicketToken_abcdefghijklmnop";
    const links = addToCalendarLinks({ ...event, details: null }, ticketCalendarPath(token));
    expect(links.google).not.toContain(token);
    expect(links.outlook).not.toContain(token);
    expect(links.office365).not.toContain(token);
    expect(links.ics).toBe(`/api/ticket/${token}/calendar`);
  });

  it("says Online for an online event instead of its stored location", () => {
    expect(publicEventLocation({ isOnline: true, location: "https://meet.example.test/secret-room" })).toBe("Online");
    expect(publicEventLocation({ isOnline: false, location: "  Hall 1 " })).toBe("Hall 1");
    expect(publicEventLocation({ isOnline: false, location: "" })).toBeNull();
  });

  it("subscribes with webcal:// and Google's add-by-URL link", () => {
    const links = calendarSubscribeLinks("https://events.example.test/acme/calendar.ics");
    expect(links.webcal).toBe("webcal://events.example.test/acme/calendar.ics");
    const google = new URL(links.google);
    expect(google.origin).toBe("https://calendar.google.com");
    expect(google.searchParams.get("cid")).toBe("webcal://events.example.test/acme/calendar.ics");
  });
});

describe("calendar paths and the proxy rewrite", () => {
  const token = "A".repeat(20) + "b-_" + "9".repeat(20);

  it("names each public path", () => {
    expect(organisationFeedPath("acme")).toBe("/acme/calendar.ics");
    expect(programmeFeedPath("acme", "launch")).toBe("/acme/launch/schedule.ics");
    expect(eventCalendarPath("acme", "launch")).toBe("/acme/launch/event.ics");
    expect(instanceCalendarPath("acme", "inst1")).toBe("/acme/i/inst1/event.ics");
    expect(personalFeedPath(token)).toBe(`/cal/${token}.ics`);
  });

  it("rewrites each public path to its route handler", () => {
    expect(calendarFeedRewrite("/acme/calendar.ics")).toBe("/api/calendar/organisation/acme");
    expect(calendarFeedRewrite("/acme-club/launch-2030/schedule.ics")).toBe("/api/calendar/programme/acme-club/launch-2030");
    expect(calendarFeedRewrite("/acme/launch/event.ics")).toBe("/api/calendar/event/acme/launch");
    expect(calendarFeedRewrite("/acme/i/cm123abc/event.ics")).toBe("/api/calendar/instance/acme/cm123abc");
    expect(calendarFeedRewrite(`/cal/${token}.ics`)).toBe(`/api/calendar/personal/${token}`);
  });

  it("leaves everything else to the pages", () => {
    for (const path of [
      "/acme",
      "/acme/launch",
      "/acme/launch/schedule",
      "/Acme/calendar.ics",
      "/acme/Launch/schedule.ics",
      "/acme/calendar.ics/",
      "/acme/launch/schedule.ics/extra",
      "/acme/../calendar.ics",
      `/cal/${token.slice(1)}.ics`,
      `/cal/${token}x.ics`,
      `/cal/${token}`,
      `/cal/${token.slice(0, 42)}+.ics`,
      "/api/calendar/organisation/acme",
    ]) {
      expect(calendarFeedRewrite(path), path).toBeNull();
    }
  });

  it("keeps the slug cal for the personal feed", () => {
    expect(isReservedOrganisationSlug("cal")).toBe(true);
  });
});

describe("personal feed tokens", () => {
  it("are 256-bit base64url values stored as hex SHA-256 digests", () => {
    const first = generatePersonalFeedToken();
    const second = generatePersonalFeedToken();
    expect(first.raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isPersonalFeedTokenShape(first.raw)).toBe(true);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(hashPersonalFeedToken(first.raw));
    expect(first.hash).not.toContain(first.raw);
    expect(first.raw).not.toBe(second.raw);
    expect(isPersonalFeedTokenShape("short")).toBe(false);
    expect(isPersonalFeedTokenShape(`${first.raw}=`)).toBe(false);
  });
});

describe("If-None-Match", () => {
  it("matches the strong tag, a weak copy of it, a list containing it and *", () => {
    const etag = '"abc"';
    expect(etagMatches('"abc"', etag)).toBe(true);
    expect(etagMatches('W/"abc"', etag)).toBe(true);
    expect(etagMatches('"x", "abc"', etag)).toBe(true);
    expect(etagMatches("*", etag)).toBe(true);
    expect(etagMatches('"abcd"', etag)).toBe(false);
    expect(etagMatches(null, etag)).toBe(false);
  });
});
