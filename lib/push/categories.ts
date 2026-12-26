/*
 * Push notification categories (docs/PUSH_NOTIFICATIONS.md). The same
 * categories as email (lib/email/categories.ts, roadmap 1.2), chosen per
 * channel: every device keeps its own list of categories it turned off
 * (`PushSubscription.mutedCategories`), apart from the person's email
 * preferences. Push adds one category email does not have, `organiser`, for
 * notices to organisers about their own events. Pure and client-safe.
 *
 * Unlike email, every push category can be turned off: push only ever
 * repeats something the person can also see by email or in Yuyu, so turning
 * it off never hides essential information.
 */

import { EMAIL_CATEGORIES, type EmailCategory } from "@/lib/email/categories";

export const PUSH_CATEGORIES = [...EMAIL_CATEGORIES, "organiser"] as const satisfies readonly (EmailCategory | "organiser")[];
export type PushCategory = (typeof PUSH_CATEGORIES)[number];

export const PUSH_CATEGORY_TEXT: Record<PushCategory, { label: string; description: string }> = {
  essential: {
    label: "Your registrations",
    description: "Approved or off the waitlist, an event cancelled or moved, a session you starred moved or running late.",
  },
  event_messages: {
    label: "Messages from organisers",
    description: "Short messages the organisers of your events send to their guests.",
  },
  org_announcements: {
    label: "Organisations you follow",
    description: "A new event from an organisation you follow, when its organisers announce it.",
  },
  organiser: {
    label: "For organisers",
    description: "New sign-ups waiting for your approval, at most once an hour per event.",
  },
};

/** The categories a guest's ticket-page notifications can carry: only that registration's own. */
export const TICKET_PUSH_CATEGORIES: readonly PushCategory[] = ["essential", "event_messages"];

export function isPushCategory(value: unknown): value is PushCategory {
  return typeof value === "string" && (PUSH_CATEGORIES as readonly string[]).includes(value);
}

/** Known categories only, each once, in catalogue order. */
export function normaliseMutedCategories(values: readonly unknown[]): PushCategory[] {
  return PUSH_CATEGORIES.filter((category) => values.includes(category));
}
