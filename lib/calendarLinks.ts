import { googleCalendarEventUrl, outlookCalendarEventUrl, type CalendarEvent } from "@/lib/calendarInvite";

/*
 * The three "Add to calendar" choices for one event (docs/FEATURES.md,
 * "Calendar feeds"): Google, Outlook (Outlook.com and Microsoft 365) and an
 * .ics download for Apple Calendar and everything else. Built on the server
 * and passed to the menu as plain strings. None of them carries a ticket or
 * other bearer link: the Google and Outlook links hold only what the caller
 * passes, and the .ics link is a public download path or the ticket's own
 * download (reached with the token the ticket page already holds).
 */
export type AddToCalendarLinks = {
  google: string;
  outlook: string;
  office365: string;
  ics: string;
};

export function addToCalendarLinks(event: CalendarEvent, icsHref: string): AddToCalendarLinks {
  return {
    google: googleCalendarEventUrl(event),
    outlook: outlookCalendarEventUrl(event, "personal"),
    office365: outlookCalendarEventUrl(event, "work"),
    ics: icsHref,
  };
}

/** Where a public listing says the event is: online events never show their stored location (it may hold a join link). */
export function publicEventLocation(event: { location: string; isOnline: boolean }) {
  return event.isOnline ? "Online" : event.location.trim() || null;
}
