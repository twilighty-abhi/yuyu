const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A `YYYY-MM-DD` calendar day as midnight UTC, or null when it is not a real
 * day (the round trip refuses `2026-02-30`). Shared by Discover and
 * organisation analytics; the caller decides which time zone the day is in.
 */
export function parseUtcDateOnly(value: string): Date | null {
  const match = DATE_ONLY.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

export function parseDiscoveryDateRange(from: string | undefined, to: string | undefined) {
  const fromValue = from?.trim() ?? "";
  const toValue = to?.trim() ?? "";
  const fromDate = fromValue ? parseUtcDateOnly(fromValue) : null;
  const toDate = toValue ? parseUtcDateOnly(toValue) : null;

  if ((fromValue && !fromDate) || (toValue && !toDate)) {
    return { fromDate: null, toExclusive: null, error: "Choose valid calendar dates." } as const;
  }
  if (fromDate && toDate && fromDate > toDate) {
    return { fromDate: null, toExclusive: null, error: "The from date must be on or before the to date." } as const;
  }

  const toExclusive = toDate
    ? new Date(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate() + 1))
    : null;
  return { fromDate, toExclusive, error: null } as const;
}

/** A UTC-midnight day back as `YYYY-MM-DD`. */
export function formatUtcDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` plus (or minus) whole calendar days; the input must be a valid day. */
export function addDaysToDateOnly(value: string, days: number): string {
  const date = parseUtcDateOnly(value);
  if (!date) throw new Error("Invalid calendar day");
  return formatUtcDateOnly(new Date(date.getTime() + days * 86_400_000));
}

/** Whole calendar days from `from` to `to` (`YYYY-MM-DD`; negative when `to` is earlier). */
export function daysBetweenDateOnly(from: string, to: string): number {
  const a = parseUtcDateOnly(from);
  const b = parseUtcDateOnly(to);
  if (!a || !b) throw new Error("Invalid calendar day");
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}
