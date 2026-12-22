/**
 * What the PIN venue station (app/api/check-in/station/route.ts and the
 * unlocked station page) may show about a guest (docs/SECURITY.md, "Venue
 * check-in station"). Anyone who learns the PIN can use the station, so it
 * must not double as a way to collect guests' contact details or ticket
 * links. The signed-in check-in desk is not affected.
 */

/** "ada@example.com" → "a•••@example.com": enough to tell two guests apart, not enough to contact them. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 0) return email ? `${email.slice(0, 1)}•••` : email;
  const local = email.slice(0, at);
  return `${local.slice(0, 1)}•••${email.slice(at)}`;
}

export function maskOptionalEmail(email: string | null | undefined): string | null {
  return email ? maskEmail(email) : null;
}

/**
 * A guest's display name at the station. Guests without a name are labelled
 * by their email, which is masked here unless `showEmail` (they were scanned).
 */
export function stationDisplayName(name: string | null | undefined, email: string | null | undefined, showEmail = false): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  if (!email) return "Guest";
  return showEmail ? email : maskEmail(email);
}

/** Recent check-in rows for the station: masked emails, and masked names where the name was the email. */
export function maskRecentRowsForStation<T extends { displayName: string; email: string | null }>(rows: T[]): T[] {
  return rows.map((row) => ({
    ...row,
    displayName: row.email && row.displayName === row.email ? maskEmail(row.email) : row.displayName,
    email: maskOptionalEmail(row.email),
  }));
}

/**
 * "Also in this booking" at the station (docs/EVENT_GROUPS.md, "Check in a
 * whole booking"): names, statuses and check-in state only. A name that is
 * an email is masked; nothing else about a companion is ever sent.
 */
export function maskNameForStation(displayName: string): string {
  return displayName.includes("@") ? maskEmail(displayName) : displayName;
}
