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

/** The short note at the top of a form that takes children, so parents see it without opening the full description. */
export function childrenWelcomeText(limit: number): string {
  return `You can register your own children in this form (up to ${limit}).`;
}

/** Shown where the guardian's details would be: the parent's own details are kept for their children. */
export const GUARDIAN_IS_PARENT_TEXT = "You're recorded as their parent or guardian.";

/* ---------- Event-group questions for children ---------- */

type ScopedQuestion = { key: string; askPer: "PERSON" | "BOOKING"; settings?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An event-group "each person" question is asked of the children a parent
 * registers only when the organiser ticked "Also ask children"
 * (`settings.askChildren`, docs/EVENT_GROUPS.md). Off by default, so a
 * question such as "Which best describes you?" is asked of adults only.
 * Takes stored settings JSON or parsed settings.
 */
export function asksChildren(question: { askPer: string; settings?: unknown }): boolean {
  return question.askPer === "PERSON" && isRecord(question.settings) && question.settings.askChildren === true;
}

function showIfKey(settings: unknown): string | null {
  if (!isRecord(settings) || !isRecord(settings.showIf)) return null;
  const key = settings.showIf.fieldKey;
  return typeof key === "string" ? key : null;
}

/**
 * The questions a child answers, in order: "each person" questions asked of
 * children, plus the booking's questions when `withBooking` (the server
 * validates a child's answers beside them). A question that shows only for
 * some answers to a question the child is not asked is left out too, so it is
 * never shown, nor required, without its trigger.
 */
export function questionsForChildren<T extends ScopedQuestion>(questions: readonly T[], withBooking = false): T[] {
  const keys = new Set(questions.map((question) => question.key));
  const kept = new Set<string>();
  const result: T[] = [];
  for (const question of questions) {
    const asked = question.askPer === "BOOKING" ? withBooking : asksChildren(question);
    if (!asked) continue;
    const trigger = showIfKey(question.settings);
    if (trigger && keys.has(trigger) && !kept.has(trigger)) continue;
    kept.add(question.key);
    result.push(question);
  }
  return result;
}

/**
 * The question whose answer is the parent's phone, kept as the guardian phone
 * on their children's passes: the first phone question that always shows.
 * When the group has one, the parent is never asked for their phone again.
 */
export function parentPhoneQuestion<T extends { type: string; settings?: unknown }>(questions: readonly T[]): T | null {
  return questions.find((question) => question.type === "PHONE" && !showIfKey(question.settings)) ?? null;
}
