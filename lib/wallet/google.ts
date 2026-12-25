import { importPKCS8, SignJWT } from "jose";
import { passColors, passVenue, passVersion, type WalletPassContent } from "@/lib/wallet/content";
import { zonedIsoWithOffset } from "@/lib/timeZone";

/*
 * Google Wallet event tickets (docs/WALLET_PASSES.md). Version 1 sends the
 * class and the object inside a signed "Save to Google Wallet" JWT, so Yuyu
 * makes no call to Google: the holder's browser opens
 * pay.google.com/gp/v/save/<jwt>. Google keeps the first copy of an id, so
 * ids carry a digest of the shown details (passVersion) and a changed event
 * is saved as a new pass. Ids never contain the QR value.
 */

export const GOOGLE_SAVE_URL = "https://pay.google.com/gp/v/save/";

export type GoogleWalletIdentity = { issuerId: string; clientEmail: string; privateKey: string };

/** Absolute https URLs of PNG renditions, when the instance has a public address. */
export type GooglePassImages = { logoUrl: string | null; heroUrl: string | null };

const localized = (value: string) => ({ defaultValue: { language: "en", value } });
const image = (uri: string, description: string) => ({ sourceUri: { uri }, contentDescription: localized(description) });

function idPart(value: string) {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function googleClassId(issuerId: string, content: WalletPassContent): string {
  return `${issuerId}.yuyu-${idPart(content.classKey)}-${passVersion({ ...content, holderName: "", sourceId: "", qrValue: "", crew: false, events: [] })}`;
}

export function googleObjectId(issuerId: string, content: WalletPassContent): string {
  return `${issuerId}.yuyu-${content.kind === "groupPass" ? "pass" : "ticket"}-${idPart(content.sourceId)}-${passVersion(content)}`;
}

export function buildGoogleClass(content: WalletPassContent, issuerId: string, images: GooglePassImages) {
  const colors = passColors(content.accentColor);
  const venue = passVenue(content);
  return {
    id: googleClassId(issuerId, content),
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

export function buildGoogleObject(content: WalletPassContent, issuerId: string, images: GooglePassImages) {
  const colors = passColors(content.accentColor);
  return {
    id: googleObjectId(issuerId, content),
    classId: googleClassId(issuerId, content),
    state: "ACTIVE",
    ticketHolderName: content.holderName,
    hexBackgroundColor: colors.background,
    barcode: { type: "QR_CODE", value: content.qrValue },
    ...(images.heroUrl ? { heroImage: image(images.heroUrl, content.title) } : {}),
    textModulesData: [
      ...(content.events.length > 0
        ? [{ id: "events", header: "Your events", body: content.events.map((event) => `${event.title}: ${event.when}`).join("\n").slice(0, 2000) }]
        : []),
      ...(content.crew ? [{ id: "crew", header: "Ticket", body: "Crew" }] : []),
      {
        id: "about",
        header: "About this pass",
        body: content.kind === "groupPass"
          ? "Show the QR code at each of your events. If the details change, save the pass again from your pass page."
          : "Show the QR code at check-in. If the event changes, save the pass again from your ticket page.",
      },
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
}): Promise<string> {
  const key = await importPKCS8(input.identity.privateKey, "RS256");
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  return new SignJWT({
    origins: input.origin ? [input.origin] : [],
    typ: "savetowallet",
    payload: {
      eventTicketClasses: [buildGoogleClass(input.content, input.identity.issuerId, input.images)],
      eventTicketObjects: [buildGoogleObject(input.content, input.identity.issuerId, input.images)],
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
