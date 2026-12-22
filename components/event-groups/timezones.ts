/** Time zones offered for an event group, matching the event forms; the current value is always kept. */
const TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Paris",
  "Asia/Kolkata",
  "Asia/Tokyo",
  "Australia/Sydney",
];

export function timezoneOptions(current?: string): string[] {
  return current && !TIMEZONES.includes(current) ? [current, ...TIMEZONES] : TIMEZONES;
}

/** The browser's own zone when we offer it, else UTC. Call only in the browser. */
export function browserTimezone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return TIMEZONES.includes(zone) ? zone : "UTC";
  } catch {
    return "UTC";
  }
}
