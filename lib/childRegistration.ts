/**
 * Parents registering their own children in the same form, on a single
 * event (docs/FEATURES.md, "Registering children"; event groups use passes,
 * docs/EVENT_GROUPS.md). Client-safe: the form uses the same wording and
 * checks to warn early; the server (under the Event row lock) decides.
 *
 * Each child gets their own registration and ticket with attendeeKey
 * `child:<parentRsvpId>:<n>`, the parent's email, and `guardianRsvpId`
 * pointing at the parent's registration. A child is never the same person
 * as the parent, so the duplicate-person rule (findPersonRegistrationTx)
 * skips child registrations.
 */

export const CHILD_KEY_PREFIX = "child:";

export function childAttendeeKey(parentRsvpId: string, index: number): string {
  return `${CHILD_KEY_PREFIX}${parentRsvpId}:${index + 1}`;
}

export function isChildAttendeeKey(attendeeKey: string | null | undefined): boolean {
  return typeof attendeeKey === "string" && attendeeKey.startsWith(CHILD_KEY_PREFIX);
}

export const CHILDREN_NOT_TAKEN = "This event doesn't take registrations for children.";
export const CHILD_CONSENT_REQUIRED = "Agree to registering your children before you register.";

export function tooManyChildrenMessage(limit: number): string {
  return limit === 1 ? "Register at most 1 child with you." : `Register at most ${limit} children with you.`;
}

/** Case- and space-insensitive name, to spot the same person entered twice. */
export function personNameKey(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

/**
 * The first problem with the children's names: a child with the parent's
 * name, or two children with one name. Null when every name is distinct.
 */
export function childNameProblem(parentName: string, childNames: readonly string[]): string | null {
  const parent = personNameKey(parentName);
  const seen = new Set<string>();
  for (const name of childNames) {
    const key = personNameKey(name);
    if (parent && key === parent) return `${name.trim()} is your name. Add each child with their own name.`;
    if (seen.has(key)) return `${name.trim()} is in this registration twice. Each child needs their own name.`;
    seen.add(key);
  }
  return null;
}

/**
 * A registration of a parent and their children is never split: when an
 * event with a place limit has some places left but fewer than the parent
 * and children together, it is refused before anything is saved. With no
 * places left (or people already waiting) everyone joins the waitlist.
 */
export function childrenShortOfPlaces(placesLeft: number | null, people: number): boolean {
  return placesLeft != null && placesLeft > 0 && people > placesLeft;
}

export function childrenShortOfPlacesMessage(placesLeft: number, children: number): string {
  const places = placesLeft === 1 ? "Only 1 place is" : `Only ${placesLeft} places are`;
  const who = children === 1 ? "you and your child" : `you and your ${children} children`;
  return `${places} left, not enough for ${who}. Register fewer children, or ask the organiser.`;
}
