/*
 * Venue coordinates typed into the event form (docs/WALLET_PASSES.md). Map
 * apps copy a venue as one "latitude, longitude" string; when that lands in
 * the Latitude field, the form splits it into the two fields. Range and
 * precision are still checked by updateEventSchema on the server.
 */

const NUMBER = String.raw`[+-]?\d{1,3}(?:\.\d+)?`;
const PAIR = new RegExp(String.raw`^\s*\(?\s*(${NUMBER})\s*(?:,\s*|\s+)(${NUMBER})\s*\)?\s*$`);

/** "51.5072, -0.1276" → { latitude: "51.5072", longitude: "-0.1276" }; anything else → null. */
export function splitCoordinatePair(text: string): { latitude: string; longitude: string } | null {
  const match = PAIR.exec(text);
  return match ? { latitude: match[1]!, longitude: match[2]! } : null;
}

/** The two form values, with a pasted pair in the latitude field split when longitude is empty. */
export function coordinateFormValues(latitude: string, longitude: string): { latitude: string; longitude: string } {
  if (!longitude.trim()) {
    const pair = splitCoordinatePair(latitude);
    if (pair) return pair;
  }
  return { latitude, longitude };
}
