/*
 * iCalendar (RFC 5545) and "Add to calendar" links. Pure: safe for client
 * and server code, no database or environment access.
 *
 * Used by the confirmation email's invite, the ticket page, the event page,
 * and the calendar feeds (lib/calendarFeeds.ts, docs/FEATURES.md, "Calendar
 * feeds"). Nothing built here may carry a ticket, check-in or other bearer
 * link: callers pass only public event page URLs.
 */

export type CalendarEvent = {
  title: string;
  startDateTime: Date;
  endDateTime: Date;
  timezone: string;
  location?: string | null;
  /** Plain-text details for the calendar entry. Defaults to the confirmed-registration wording. */
  details?: string | null;
};

/** One VEVENT in a feed or a downloaded .ics file. */
export type CalendarEntry = {
  /** Stable across fetches and edits (calendarUid), so calendar apps update instead of duplicating. */
  uid: string;
  /** RFC 5545 SEQUENCE: higher means a newer revision of the same entry. */
  sequence?: number;
  title: string;
  start: Date;
  end: Date;
  location?: string | null;
  description?: string | null;
  /** A public page (absolute http(s) URL). Never a ticket or other bearer link. */
  url?: string | null;
  status?: "CONFIRMED" | "CANCELLED";
  /**
   * DTSTAMP. Feeds pass a value derived from the data (the row's creation
   * time) so the same data always yields the same bytes and ETag.
   */
  stamp: Date;
};

export type CalendarDocument = {
  /** X-WR-CALNAME / NAME: what calendar apps call a subscribed feed. */
  name?: string | null;
  /** How often subscribers should refresh, in minutes (REFRESH-INTERVAL, X-PUBLISHED-TTL). */
  refreshMinutes?: number | null;
  entries: readonly CalendarEntry[];
};

export type CalendarUidKind = "event" | "instance" | "session";

/**
 * A stable UID for an event, a series date or a programme session. Built from
 * the row id alone, never from the host name, so a change of public address
 * doesn't duplicate every subscribed entry. Personal feeds (and the starred
 * sessions roadmap 4.1 adds to them) use the same UIDs as the public feeds.
 */
export function calendarUid(kind: CalendarUidKind, id: string) {
  return `yuyu-${kind}-${id}`;
}

const DEFAULT_DETAILS = (timezone: string) => `Your confirmed Yuyu RSVP. Event timezone: ${timezone}`;

/** Text values: escape the RFC 5545 specials and drop control characters (a newline becomes \n). */
export function escapeCalendarText(value: string) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/[\u0000-\u001F\u007F]/g, "");
}

/** URI values are not escaped like text, so only a plain absolute http(s) URL is written. */
function calendarUri(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const text = url.toString();
    return /[\u0000- \u007F"]/.test(text) ? null : text;
  } catch {
    return null;
  }
}

export function formatCalendarDate(value: Date) {
  return value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** Creates a prefilled Google Calendar event without putting any ticket capability in the URL. */
export function googleCalendarEventUrl(event: CalendarEvent) {
  const url = new URL("https://calendar.google.com/calendar/render");
  url.searchParams.set("action", "TEMPLATE");
  url.searchParams.set("text", event.title);
  url.searchParams.set("dates", `${formatCalendarDate(event.startDateTime)}/${formatCalendarDate(event.endDateTime)}`);
  url.searchParams.set("details", event.details?.trim() || DEFAULT_DETAILS(event.timezone));
  if (event.location?.trim()) url.searchParams.set("location", event.location.trim());
  return url.toString();
}

/**
 * A prefilled Outlook event. `personal` opens Outlook.com, `work` opens
 * Microsoft 365 (outlook.office.com); both take the same parameters.
 */
export function outlookCalendarEventUrl(event: CalendarEvent, account: "personal" | "work" = "personal") {
  const host = account === "work" ? "https://outlook.office.com" : "https://outlook.live.com";
  const url = new URL(`${host}/calendar/0/action/compose`);
  url.searchParams.set("rru", "addevent");
  url.searchParams.set("subject", event.title);
  url.searchParams.set("startdt", event.startDateTime.toISOString());
  url.searchParams.set("enddt", event.endDateTime.toISOString());
  url.searchParams.set("body", event.details?.trim() || DEFAULT_DETAILS(event.timezone));
  if (event.location?.trim()) url.searchParams.set("location", event.location.trim());
  return url.toString();
}

/**
 * Subscribing to a feed: the `webcal://` form calendar apps open directly,
 * and Google Calendar's "add by URL" link. `feedUrl` must be absolute http(s).
 */
export function calendarSubscribeLinks(feedUrl: string) {
  const webcal = feedUrl.replace(/^https?:\/\//i, "webcal://");
  const google = new URL("https://calendar.google.com/calendar/render");
  google.searchParams.set("cid", webcal);
  return { feed: feedUrl, webcal, google: google.toString() };
}

/** UTF-8 length of one code point, without Buffer (this module also runs in the browser). */
function utf8Length(character: string) {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** RFC 5545 limits content lines to 75 octets; continuations begin with one space. */
function foldCalendarLine(line: string) {
  const lines: string[] = [];
  let current = "";
  let byteLength = 0;

  for (const character of line) {
    const characterBytes = utf8Length(character);
    if (byteLength + characterBytes > 75 && current) {
      lines.push(current);
      current = ` ${character}`;
      byteLength = 1 + characterBytes;
    } else {
      current += character;
      byteLength += characterBytes;
    }
  }
  lines.push(current);
  return lines.join("\r\n");
}

function eventLines(entry: CalendarEntry): string[] {
  const location = entry.location?.trim();
  const description = entry.description?.trim();
  const url = calendarUri(entry.url);
  const sequence = Number.isInteger(entry.sequence) && (entry.sequence ?? 0) > 0 ? entry.sequence : 0;
  // A zero-length or reversed entry is refused by some calendar apps.
  const end = entry.end.getTime() > entry.start.getTime() ? entry.end : new Date(entry.start.getTime() + 60_000);
  return [
    "BEGIN:VEVENT",
    `UID:${escapeCalendarText(entry.uid)}`,
    `DTSTAMP:${formatCalendarDate(entry.stamp)}`,
    `DTSTART:${formatCalendarDate(entry.start)}`,
    `DTEND:${formatCalendarDate(end)}`,
    ...(sequence ? [`SEQUENCE:${sequence}`] : []),
    `SUMMARY:${escapeCalendarText(entry.title)}`,
    ...(description ? [`DESCRIPTION:${escapeCalendarText(description)}`] : []),
    ...(location ? [`LOCATION:${escapeCalendarText(location)}`] : []),
    ...(url ? [`URL:${url}`] : []),
    `STATUS:${entry.status === "CANCELLED" ? "CANCELLED" : "CONFIRMED"}`,
    "END:VEVENT",
  ];
}

/** A whole iCalendar object: a downloaded event or a subscribed feed (UTC times throughout). */
export function createCalendarDocument(document: CalendarDocument) {
  const name = document.name?.trim();
  const refresh = document.refreshMinutes && document.refreshMinutes > 0 ? Math.round(document.refreshMinutes) : null;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Yuyu//Event Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...(name ? [`NAME:${escapeCalendarText(name)}`, `X-WR-CALNAME:${escapeCalendarText(name)}`] : []),
    ...(refresh ? [`REFRESH-INTERVAL;VALUE=DURATION:PT${refresh}M`, `X-PUBLISHED-TTL:PT${refresh}M`] : []),
    ...document.entries.flatMap(eventLines),
    "END:VCALENDAR",
    "",
  ];
  return lines.map(foldCalendarLine).join("\r\n");
}

/** Builds a portable UTC iCalendar event. Calendar clients display UTC values in the recipient's local timezone. */
export function createCalendarInvite(event: CalendarEvent & { uid: string; sequence?: number; createdAt?: Date }) {
  return createCalendarDocument({
    entries: [
      {
        uid: event.uid,
        sequence: event.sequence,
        stamp: event.createdAt ?? new Date(),
        start: event.startDateTime,
        end: event.endDateTime,
        title: event.title,
        description: event.details?.trim() || DEFAULT_DETAILS(event.timezone),
        location: event.location,
      },
    ],
  });
}

export function calendarInviteFilename(title: string) {
  const safeTitle = title
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 50) || "event";
  return `${safeTitle}.ics`;
}
