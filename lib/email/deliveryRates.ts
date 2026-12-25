/*
 * Bounce and complaint rates (docs/EMAIL_BOUNCES.md, "Rates and alerts").
 * Pure and client-safe: the alert check, the super-admin Email page and the
 * tests share these. Rates are kept in basis points (1 = 0.01%) so the
 * thresholds compare as integers.
 */

/** 5%: the bounce rate that raises an alert unless a super-admin set another. */
export const DEFAULT_BOUNCE_ALERT_BASIS_POINTS = 500;
/** 0.3%: the complaint rate that raises an alert unless a super-admin set another. */
export const DEFAULT_COMPLAINT_ALERT_BASIS_POINTS = 30;
/**
 * Messages a scope must send in a day before its rates can raise an alert:
 * below this, one bounce among a handful of messages would read as a
 * double-digit rate.
 */
export const EMAIL_RATE_ALERT_MIN_SENT = 100;

/** The UTC calendar day of a time, as YYYY-MM-DD. Daily counts use UTC days. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** `counted / sent` in basis points, rounded down; 0 when nothing was sent. */
export function bounceRateBasisPoints(counted: number, sent: number): number {
  if (!(sent > 0) || !(counted > 0)) return 0;
  return Math.floor((counted * 10_000) / sent);
}

/** Whether `counted / sent` is strictly above the threshold (in basis points). Exact, without rounding. */
export function overThreshold(counted: number, sent: number, thresholdBasisPoints: number): boolean {
  if (!(sent > 0)) return false;
  return counted * 10_000 > sent * thresholdBasisPoints;
}

/** 500 → "5%", 30 → "0.3%", 1 → "0.01%". */
export function formatBasisPoints(basisPoints: number): string {
  const percent = (Math.max(0, basisPoints) / 100).toFixed(2).replace(/\.?0+$/, "");
  return `${percent}%`;
}

/** A rate for display: "1.25%", or "–" when nothing was sent. */
export function formatRate(counted: number, sent: number): string {
  if (!(sent > 0)) return "–";
  const percent = ((counted / sent) * 100).toFixed(2).replace(/\.?0+$/, "");
  return `${percent}%`;
}

/**
 * A percentage typed by a super-admin ("5", "0.3", "0.25%") as basis points,
 * or null when it is not a number from 0.01 to 100 with at most two decimals.
 */
export function parsePercentToBasisPoints(value: string): number | null {
  const trimmed = value.trim().replace(/%$/, "").trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(trimmed)) return null;
  const basisPoints = Math.round(Number(trimmed) * 100);
  return basisPoints >= 1 && basisPoints <= 10_000 ? basisPoints : null;
}
