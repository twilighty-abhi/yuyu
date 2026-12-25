import { importPKCS8, SignJWT } from "jose";
import { passColors, passVenue, passVersion, type WalletPassContent, type WalletPassStatus } from "@/lib/wallet/content";
import { zonedIsoWithOffset } from "@/lib/timeZone";

/*
 * Google Wallet event tickets (docs/WALLET_PASSES.md). The class and the
 * object travel inside a signed "Save to Google Wallet" JWT: the holder's
 * browser opens pay.google.com/gp/v/save/<jwt>. Google keeps the first copy
 * of an id, so static passes (live updates off) carry a digest of the shown
 * details in their ids (passVersion) and a changed event is saved as a new
 * pass. With live updates on, ids are stable ("yuyu-live-…") and Yuyu patches
 * the class and object instead (lib/wallet/googleApi.ts). Ids never contain
 * the QR value.
 */

export type GooglePassOptions = { live?: boolean; status?: WalletPassStatus };

/** Google's object states: a voided ticket is inactive, a used one completed. */
export function googleObjectState(status: WalletPassStatus = "active"): "ACTIVE" | "INACTIVE" | "COMPLETED" {
  return status === "cancelled" ? "INACTIVE" : status === "checkedIn" ? "COMPLETED" : "ACTIVE";
}

export const GOOGLE_SAVE_URL = "https://pay.google.com/gp/v/save/";

export type GoogleWalletIdentity = { issuerId: string; clientEmail: string; privateKey: string };

/** Absolute https URLs of PNG renditions, when the instance has a public address. */
export type GooglePassImages = { logoUrl: string | null; heroUrl: string | null };

const localized = (value: string) => ({ defaultValue: { language: "en", value } });
const image = (uri: string, description: string) => ({ sourceUri: { uri }, contentDescription: localized(description) });

function idPart(value: string) {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function googleClassId(issuerId: string, content: WalletPassContent, live = false): string {
  if (live) return `${issuerId}.yuyu-live-${idPart(content.classKey)}`;
  return `${issuerId}.yuyu-${idPart(content.classKey)}-${passVersion({ ...content, holderName: "", sourceId: "", qrValue: "", crew: false, events: [] })}`;
}

export function googleObjectId(issuerId: string, content: WalletPassContent, live = false): string {
  if (live) return `${issuerId}.yuyu-live-${content.kind === "groupPass" ? "pass" : "ticket"}-${idPart(content.sourceId)}`;
  return `${issuerId}.yuyu-${content.kind === "groupPass" ? "pass" : "ticket"}-${idPart(content.sourceId)}-${passVersion(content)}`;
}

export function buildGoogleClass(content: WalletPassContent, issuerId: string, images: GooglePassImages, options: GooglePassOptions = {}) {
  const colors = passColors(content.accentColor);
  const venue = passVenue(content);
  return {
    id: googleClassId(issuerId, content, options.live),
    issuerName: content.organisationName.slice(0, 100) || "Organiser",
    reviewStatus: "UNDER_REVIEW",
    eventName: localized(content.title),
    hexBackgroundColor: colors.background,
    // Google reads the date and time before the offset as the venue's local
    // time, so send them in the event's own zone with its offset, not in UTC.
    dateTime: { start: zonedIsoWithOffset(content.startsAt, content.timeZone), end: zonedIsoWithOffset(content.endsAt, content.timeZone) },
    ...(venue ? { venue: { name: localized(venue), address: localized(venue) } } : {}),
    ...(images.logoUrl ? { logo: image(images.logoUrl, content.organisationName) } : {}),
    ...(images.heroUrl ? { heroImage: image(images.heroUrl, content.title) } : {}),
    ...(content.pageUrl ? { homepageUri: { uri: content.pageUrl, description: content.kind === "groupPass" ? "Group page" : "Event page" } } : {}),
  };
}

function googleAbout(content: WalletPassContent, options: GooglePassOptions): string {
  const status = options.status ?? "active";
  if (status === "cancelled") return content.kind === "groupPass" ? "This pass is no longer valid: it has no confirmed place left." : "This ticket is no longer valid.";
  if (status === "checkedIn") return "This ticket was used at check-in.";
  if (options.live) {
    return content.kind === "groupPass"
      ? "Show the QR code at each of your events. This pass updates itself when the details change."
      : "Show the QR code at check-in. This pass updates itself when the event changes.";
  }
  return content.kind === "groupPass"
    ? "Show the QR code at each of your events. If the details change, save the pass again from your pass page."
    : "Show the QR code at check-in. If the event changes, save the pass again from your ticket page.";
}

function showsBarcode(content: WalletPassContent, options: GooglePassOptions): boolean {
  return (options.status ?? "active") === "active" && content.qrValue.length > 0;
}

/**
 * The PATCH body for a live object. A usable ticket gets the whole object. A
 * voided one (cancelled, deleted or used) gets only its state and the "About
 * this pass" text, and its stored QR value is cleared (`barcode: null`), so
 * the PATCH never sends the check-in value again and never overwrites the
 * holder's details with a snapshot's blanks. `clearBarcode: false` is the
 * fallback for a Google that refuses the null.
 */
export function buildGoogleObjectPatch(
  content: WalletPassContent,
  issuerId: string,
  images: GooglePassImages,
  status: WalletPassStatus,
  options: { clearBarcode?: boolean } = {},
): Record<string, unknown> {
  const live: GooglePassOptions = { live: true, status };
  if (status === "active") return buildGoogleObject(content, issuerId, images, live);
  return {
    state: googleObjectState(status),
    ...(options.clearBarcode === false ? {} : { barcode: null }),
    textModulesData: [{ id: "about", header: "About this pass", body: googleAbout(content, live) }],
  };
}

export function buildGoogleObject(content: WalletPassContent, issuerId: string, images: GooglePassImages, options: GooglePassOptions = {}) {
  const colors = passColors(content.accentColor);
  return {
    id: googleObjectId(issuerId, content, options.live),
    classId: googleClassId(issuerId, content, options.live),
    state: googleObjectState(options.status),
    ticketHolderName: content.holderName,
    hexBackgroundColor: colors.background,
    // Only a usable ticket carries its QR value (and never an empty one).
    ...(showsBarcode(content, options) ? { barcode: { type: "QR_CODE", value: content.qrValue } } : {}),
    ...(images.heroUrl ? { heroImage: image(images.heroUrl, content.title) } : {}),
    textModulesData: [
      ...(content.events.length > 0
        ? [{ id: "events", header: "Your events", body: content.events.map((event) => `${event.title}: ${event.when}`).join("\n").slice(0, 2000) }]
        : []),
      ...(content.crew ? [{ id: "crew", header: "Ticket", body: "Crew" }] : []),
      { id: "about", header: "About this pass", body: googleAbout(content, options) },
    ],
  };
}

/** The signed save JWT. `origin` is the instance's public origin, when known. */
export async function buildGoogleSaveJwt(input: {
  content: WalletPassContent;
  identity: GoogleWalletIdentity;
  images: GooglePassImages;
  origin: string | null;
  now?: Date;
  options?: GooglePassOptions;
}): Promise<string> {
  const key = await importPKCS8(input.identity.privateKey, "RS256");
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  return new SignJWT({
    origins: input.origin ? [input.origin] : [],
    typ: "savetowallet",
    payload: {
      eventTicketClasses: [buildGoogleClass(input.content, input.identity.issuerId, input.images, input.options)],
      eventTicketObjects: [buildGoogleObject(input.content, input.identity.issuerId, input.images, input.options)],
    },
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(input.identity.clientEmail)
    .setAudience("google")
    .setIssuedAt(issuedAt)
    .sign(key);
}

export function googleSaveUrl(jwt: string): string {
  return `${GOOGLE_SAVE_URL}${jwt}`;
}
