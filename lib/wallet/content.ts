import crypto from "node:crypto";
import { formatDayShort, formatTime, formatTimeZoneName } from "@/lib/format/datetime";
import { getAccentTokens, normalizeAccentHex } from "@/lib/theme/accent";

/*
 * What a wallet pass shows (docs/WALLET_PASSES.md), independent of Apple or
 * Google. Built server-side from a confirmed ticket or an event-group pass;
 * the builders in lib/wallet/apple.ts and lib/wallet/google.ts only format
 * it. `qrValue` is the ticket's own QR value (the registration's check-in
 * code, or a group pass's scan code; never the ticket token): it goes only
 * into the pass the holder asked for, never into logs, audit metadata,
 * errors or identifiers.
 */

export type WalletCoordinates = { latitude: number; longitude: number };

export type WalletPassContent = {
  kind: "ticket" | "groupPass";
  /** The RSVP or Pass id: stable, not a secret, never a token. */
  sourceId: string;
  /** The organisation that owns the event, series or group (not shown). */
  organisationId: string;
  /** Groups passes of one event, series or event group: "e-<id>", "s-<id>", "g-<id>". */
  classKey: string;
  qrValue: string;
  title: string;
  organisationName: string;
  holderName: string;
  startsAt: Date;
  endsAt: Date;
  timeZone: string;
  location: string | null;
  isOnline: boolean;
  /** A validated "#RRGGBB" accent. */
  accentColor: string;
  /** Storage keys of public image derivatives (lib/storage), or null. */
  coverKey: string | null;
  logoKey: string | null;
  /** At most ten venue coordinates, for the lock screen. */
  coordinates: WalletCoordinates[];
  /** The public event or group page, absolute; never a ticket link. */
  pageUrl: string | null;
  crew: boolean;
  /** For a group pass: the confirmed events it covers, in order. */
  events: Array<{ title: string; when: string }>;
};

/** Apple and Google both cap pass locations at ten. */
export const MAX_PASS_LOCATIONS = 10;

export function passColors(accent: string) {
  const background = normalizeAccentHex(accent);
  const foreground = getAccentTokens(background, "light")["--yy-on-accent"];
  return { background, foreground };
}

/** "rgb(194, 65, 12)", the colour form pass.json expects. */
export function rgbColor(hex: string): string {
  const value = Number.parseInt(normalizeAccentHex(hex).slice(1), 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

/** Date, time and venue lines in the event's own time zone. */
export function passWhen(content: Pick<WalletPassContent, "startsAt" | "timeZone">, reference = content.startsAt) {
  return {
    date: formatDayShort(content.startsAt, content.timeZone, reference),
    time: `${formatTime(content.startsAt, content.timeZone)} ${formatTimeZoneName(content.startsAt, content.timeZone)}`,
  };
}

export function passVenue(content: Pick<WalletPassContent, "location" | "isOnline">): string | null {
  if (content.isOnline) return "Online";
  return content.location?.trim() || null;
}

/** Distinct, valid coordinates, at most ten. */
export function cleanCoordinates(values: Array<{ latitude: number | null; longitude: number | null }>): WalletCoordinates[] {
  const seen = new Set<string>();
  const result: WalletCoordinates[] = [];
  for (const value of values) {
    const { latitude, longitude } = value;
    if (latitude == null || longitude == null) continue;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) continue;
    const key = `${latitude},${longitude}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ latitude, longitude });
    if (result.length === MAX_PASS_LOCATIONS) break;
  }
  return result;
}

/**
 * Which kind of value a ticket pass's QR holds, as a constant that is mixed
 * into the digests below in place of the value itself. 2: the registration's
 * check-in code (docs/SECURITY.md, "Ticket check-in codes"); passes built
 * before that held the ticket token and were hashed without a marker. Raising
 * it gives a Google pass that is saved again a new object, and makes the
 * update worker refresh every live ticket pass it checks. Not a secret.
 */
export const TICKET_QR_GENERATION = 2;

/** The marker for a ticket pass that shows a QR; nothing for group passes or a pass without one. */
function qrGeneration(content: WalletPassContent): { qr?: number } {
  return content.kind === "ticket" && content.qrValue ? { qr: TICKET_QR_GENERATION } : {};
}

/**
 * A short digest of everything a pass displays. Google keeps the first copy
 * of an object id it has seen, so a static (v1) pass whose details changed is
 * saved under a new id. The QR value is left out: the digest ends up in an
 * identifier, and identifiers must never carry a bearer value. A constant
 * says which kind of value the QR holds (`TICKET_QR_GENERATION`), so a ticket
 * saved again after that kind changed gets a new object with the new barcode.
 */
export function passVersion(content: WalletPassContent): string {
  const { qrValue: _qr, organisationId: _organisation, ...shown } = content;
  void _qr;
  void _organisation;
  return crypto.createHash("sha256").update(JSON.stringify({ ...shown, ...qrGeneration(content) })).digest("hex").slice(0, 12);
}

/**
 * Where a pass stands for live updates (docs/WALLET_PASSES.md, "Live
 * updates"): `active` while the ticket can be used, `cancelled` once the
 * registration, event or every place of a group pass is gone or no longer
 * confirmed, `checkedIn` once a single-use ticket was used at the door. A
 * pass that isn't active is voided in Apple Wallet and leaves the active
 * list in Google Wallet.
 */
export type WalletPassStatus = "active" | "cancelled" | "checkedIn";

/**
 * A digest of everything a live pass shows, its status included, to tell
 * whether devices and Google need to hear about a change. The QR value
 * itself is left out; an active ticket pass adds the constant that says which
 * kind of value its QR holds (`TICKET_QR_GENERATION`), so passes handed out
 * while the QR held the ticket token are delivered again, once, with the
 * check-in code. A pass that shows no QR (cancelled, used) is unaffected.
 */
export function passStateVersion(content: WalletPassContent, status: WalletPassStatus): string {
  const { qrValue: _qr, ...shown } = content;
  void _qr;
  return crypto.createHash("sha256").update(JSON.stringify({ status, shown, ...(status === "active" ? qrGeneration(content) : {}) })).digest("hex").slice(0, 32);
}
