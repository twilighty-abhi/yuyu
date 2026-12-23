/*
 * Event dashboard tabs (`?tab=` on /dashboard/:orgSlug/event/:eventId).
 * Shared by the server page, which renders only the active tab's panel, and
 * the client tab bar, which switches tabs by navigating. Pure, so both sides
 * resolve a link the same way.
 */

export const EVENT_TABS = [
  { value: "overview", label: "Overview" },
  { value: "guests", label: "Guests" },
  { value: "page", label: "Event page" },
  { value: "emails", label: "Emails" },
  { value: "check-in", label: "Check-in" },
  { value: "judging", label: "Judging" },
  { value: "feedback", label: "Feedback" },
  { value: "analytics", label: "Analytics" },
  { value: "settings", label: "Settings" },
] as const;

export type EventTab = (typeof EVENT_TABS)[number]["value"];

/** Old tab ids (bookmarks, links) mapped to their new home: [tab, sub-tab]. */
const LEGACY: Record<string, [EventTab, string | null]> = {
  details: ["page", "details"],
  registration: ["page", "registration"],
  invites: ["guests", "invites"],
};

export function resolveTab(value: string | null | undefined): { tab: EventTab; sub: string | null } {
  if (value && Object.prototype.hasOwnProperty.call(LEGACY, value)) {
    const [tab, sub] = LEGACY[value]!;
    return { tab, sub };
  }
  return {
    tab: (EVENT_TABS.some((item) => item.value === value) ? value : "overview") as EventTab,
    sub: null,
  };
}

/** The tab to render for a `?tab=` value: a hidden tab (e.g. Judging on an event without judging) opens Overview. */
export function activeEventTab(value: string | string[] | null | undefined, hidden: readonly EventTab[]): EventTab {
  const { tab } = resolveTab(typeof value === "string" ? value : null);
  return hidden.includes(tab) ? "overview" : tab;
}
