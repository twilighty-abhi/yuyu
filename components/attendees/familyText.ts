import type { AttendeeRow } from "@/components/attendees/types";

/**
 * Wording and request options for families on the organiser and attendee
 * screens (docs/FEATURES.md, "Registering children"). Client-safe.
 */

/** "Kiran", "Kiran and Meera", "Kiran, Meera and Ravi". */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Whether a guest-list row is part of a family (a parent with children registered with them, or a child). */
export function rowInFamily(guest: Pick<AttendeeRow, "isChild" | "family">): boolean {
  return guest.isChild === true || (guest.family?.children.length ?? 0) > 0;
}

/** The request field that limits a status action to one person; absent means the whole family. */
export function onlyThisPersonOption(options: { onlyThisPerson?: boolean } | undefined): { onlyThisPerson?: true } {
  return options?.onlyThisPerson ? { onlyThisPerson: true } : {};
}

/** The confirmation for cancelling a parent's registration that takes their children along. */
export function familyCancelConfirmation(children: readonly string[]): string {
  return children.length === 0
    ? ""
    : `${namesList(children)} ${children.length === 1 ? "was" : "were"} registered with you, so ${children.length === 1 ? "their place is" : "their places are"} cancelled too.`;
}
