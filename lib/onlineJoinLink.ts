import { safeHttpUrl } from "@/lib/safeHttpUrl";

/*
 * An online event's meeting link (docs/FEATURES.md, "Joining an online
 * event"). For an online event the stored `location` is the meeting link,
 * which organisers may expect only their guests to receive. It is shown only
 * on a confirmed guest's own ticket page (a private bearer link); public
 * pages, listings, feeds, structured data and the anonymous mobile reads say
 * "Online" or leave the location empty instead.
 */

type Place = { isOnline: boolean; location: string | null | undefined };

/** The meeting link of an online event, when its location is a safe http(s) URL; otherwise null. */
export function onlineMeetingUrl(event: Place): string | null {
  return event.isOnline ? safeHttpUrl(event.location) : null;
}

/**
 * The ticket page's "Join online event" link: a confirmed registration for an
 * online event with a safe http(s) meeting link, while the event is not
 * cancelled and has not ended. Waitlisted, pending and declined registrations
 * never get it.
 */
export function ticketJoinUrl(input: {
  registrationStatus: string;
  event: Place & { status: string; endDateTime: Date };
  now?: Date;
}): string | null {
  if (input.registrationStatus !== "CONFIRMED") return null;
  if (input.event.status === "CANCELLED") return null;
  if (input.event.endDateTime.getTime() <= (input.now ?? new Date()).getTime()) return null;
  return onlineMeetingUrl(input.event);
}

/**
 * The same record with an online event's stored location blanked, for public
 * listings and anonymous API answers that keep the `location` field. In-person
 * events keep their venue.
 */
export function withoutMeetingLink<T extends { isOnline: boolean; location: string }>(event: T): T {
  return event.isOnline ? { ...event, location: "" } : event;
}

/**
 * The location to show a registration's owner (mobile `/me/registrations`, a
 * group pass page): an online event's meeting link only for a confirmed
 * place, "" otherwise; an in-person venue always.
 */
export function locationForRegistration(event: Place, registrationStatus: string): string {
  if (event.isOnline && registrationStatus !== "CONFIRMED") return "";
  return event.location ?? "";
}
