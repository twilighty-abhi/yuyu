/**
 * Places in an event-group booking of a parent and their children
 * (docs/EVENT_GROUPS.md, "Registering children"; legacy bookings with
 * several adults follow the same rule). Each person takes one place, and a booking is never
 * split: when an event has some places left but fewer than the people who
 * chose it, the booking is refused before anything is saved. An event with
 * no places left waitlists everyone who chose it. Pure and client-safe: the
 * form uses it to warn early, the server (under the event row locks) to
 * decide.
 */
export type ShortOfPlaces = { title: string; left: number; wanted: number };

/** True when `wanted` people can't all fit into `left` places, yet some places remain. */
export function isShortOfPlaces(left: number | null, wanted: number): boolean {
  return left != null && left > 0 && wanted > left;
}

export function eventsShortOfPlaces(
  events: ReadonlyArray<{ id: string; title: string; placesLeft: number | null }>,
  choices: ReadonlyArray<ReadonlySet<string>>,
): ShortOfPlaces[] {
  return events.flatMap((event) => {
    const wanted = choices.filter((chosen) => chosen.has(event.id)).length;
    return isShortOfPlaces(event.placesLeft, wanted) ? [{ title: event.title, left: event.placesLeft!, wanted }] : [];
  });
}

export function shortOfPlacesMessage({ title, left, wanted }: ShortOfPlaces): string {
  return `Only ${left === 1 ? "1 place is" : `${left} places are`} left at “${title}”, not enough for the ${wanted} people in this registration who chose it. Choose it for fewer children, or choose other events.`;
}
