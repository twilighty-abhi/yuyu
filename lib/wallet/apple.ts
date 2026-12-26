import crypto from "node:crypto";
import { signDetached, type CmsSigner } from "@/lib/wallet/cms";
import { createZip } from "@/lib/wallet/zip";
import { passColors, passVenue, passWhen, rgbColor, type WalletPassContent, type WalletPassStatus } from "@/lib/wallet/content";

/*
 * Apple Wallet event tickets (docs/WALLET_PASSES.md): pass.json, images, a
 * SHA-1 manifest of every file and a detached CMS signature, zipped into a
 * .pkpass. Without live updates the pass is static: no webServiceURL or
 * authenticationToken, so it never calls back, and a holder downloads it
 * again to see changes (the same serial number replaces the old copy). With
 * live updates (`webService`) Wallet registers with the PassKit web service
 * and fetches the latest pass when Yuyu pushes; a pass that is no longer
 * usable is voided and carries no QR code.
 */

/** Live-update details for one pass: the web service and its bearer token. */
export type AppleWebService = { url: string; authenticationToken: string };

export type ApplePassOptions = {
  webService?: AppleWebService | null;
  status?: WalletPassStatus;
};

const STATUS_TEXT: Record<Exclude<WalletPassStatus, "active">, string> = {
  cancelled: "Cancelled",
  checkedIn: "Checked in",
};

export type AppleWalletIdentity = { passTypeId: string; teamId: string };

/** Images by file name, e.g. "icon.png", "icon@2x.png", "strip@2x.png" (PNG). */
export type ApplePassImages = Record<string, Buffer>;

type Field = { key: string; label: string; value: string; changeMessage?: string };

export function applePassSerial(content: Pick<WalletPassContent, "kind" | "sourceId">): string {
  return `${content.kind === "groupPass" ? "pass" : "ticket"}-${content.sourceId}`;
}

function aboutText(content: WalletPassContent, live: boolean, status: WalletPassStatus): string {
  if (status === "cancelled") return content.kind === "groupPass" ? "This pass is no longer valid: it has no confirmed place left." : "This ticket is no longer valid.";
  if (status === "checkedIn") return "This ticket was used at check-in.";
  if (live) {
    return content.kind === "groupPass"
      ? "Show the QR code at each of your events. This pass updates itself when the details change."
      : "Show the QR code at check-in. This pass updates itself when the event changes.";
  }
  return content.kind === "groupPass"
    ? "Show the QR code at each of your events. If the details change, add the pass again from your pass page to update it."
    : "Show the QR code at check-in. If the event changes, add the pass again from your ticket page to update it.";
}

export function buildApplePassJson(content: WalletPassContent, identity: AppleWalletIdentity, reference = new Date(), options: ApplePassOptions = {}) {
  const colors = passColors(content.accentColor);
  const when = passWhen(content, reference);
  const venue = passVenue(content);
  const status = options.status ?? "active";
  const live = Boolean(options.webService);
  const voided = status !== "active";
  const holderLabel = content.kind === "groupPass" ? "NAME" : content.crew ? "CREW" : "GUEST";
  // Wallet shows a change message on the lock screen when a field with one changes.
  const secondary: Field[] = [
    { key: "date", label: "DATE", value: when.date, ...(live ? { changeMessage: "The date changed to %@." } : {}) },
    { key: "time", label: "TIME", value: when.time, ...(live ? { changeMessage: "The time changed to %@." } : {}) },
  ];
  const auxiliary: Field[] = [
    ...(venue ? [{ key: "venue", label: content.isOnline ? "WHERE" : "VENUE", value: venue, ...(live ? { changeMessage: "The venue changed to %@." } : {}) }] : []),
  ];
  const header: Field[] = voided ? [{ key: "status", label: "STATUS", value: STATUS_TEXT[status], ...(live ? { changeMessage: "Your ticket: %@." } : {}) }] : [];
  const back: Field[] = [
    { key: "organisation", label: "Organised by", value: content.organisationName },
    ...(content.events.length > 0
      ? [{ key: "events", label: "Your events", value: content.events.map((event) => `${event.title}: ${event.when}`).join("\n") }]
      : []),
    ...(venue ? [{ key: "venueFull", label: content.isOnline ? "Where" : "Venue", value: venue }] : []),
    ...(content.pageUrl ? [{ key: "page", label: content.kind === "groupPass" ? "Group page" : "Event page", value: content.pageUrl }] : []),
    { key: "about", label: "About this pass", value: aboutText(content, live, status) },
  ];
  const holder = content.holderName.trim();
  const barcode = { format: "PKBarcodeFormatQR", message: content.qrValue, messageEncoding: "iso-8859-1" };
  return {
    formatVersion: 1,
    passTypeIdentifier: identity.passTypeId,
    teamIdentifier: identity.teamId,
    serialNumber: applePassSerial(content),
    ...(options.webService ? { webServiceURL: options.webService.url, authenticationToken: options.webService.authenticationToken } : {}),
    organizationName: content.organisationName.slice(0, 200) || "Organiser",
    description: `${content.kind === "groupPass" ? "Pass" : "Ticket"} for ${content.title}`.slice(0, 200),
    logoText: content.organisationName.slice(0, 60),
    foregroundColor: rgbColor(colors.foreground),
    labelColor: rgbColor(colors.foreground),
    backgroundColor: rgbColor(colors.background),
    sharingProhibited: true,
    ...(voided ? { voided: true } : {}),
    relevantDate: content.startsAt.toISOString(),
    relevantDates: [{ startDate: content.startsAt.toISOString(), endDate: content.endsAt.toISOString() }],
    ...(content.coordinates.length > 0 && !voided
      ? { locations: content.coordinates.map((point) => ({ latitude: point.latitude, longitude: point.longitude, relevantText: content.title.slice(0, 80) })) }
      : {}),
    // A voided pass has nothing to scan: it carries no QR value at all.
    ...(voided || !content.qrValue
      ? {}
      : {
        barcodes: [barcode],
        // iOS 8 and earlier read only the singular key.
        barcode,
      }),
    eventTicket: {
      ...(header.length > 0 ? { headerFields: header } : {}),
      primaryFields: [{ key: "event", label: content.kind === "groupPass" ? content.title.toUpperCase().slice(0, 40) : "EVENT", value: content.kind === "groupPass" ? (holder || content.title) : content.title }],
      secondaryFields: secondary,
      auxiliaryFields: content.kind === "groupPass" || !holder ? auxiliary : [...auxiliary, { key: "holder", label: holderLabel, value: holder }],
      backFields: back,
    },
  };
}

/** manifest.json: the SHA-1 of every file in the pass, by name. */
export function buildManifest(files: Record<string, Buffer>): Buffer {
  const manifest: Record<string, string> = {};
  for (const name of Object.keys(files).sort()) manifest[name] = crypto.createHash("sha1").update(files[name]!).digest("hex");
  return Buffer.from(JSON.stringify(manifest), "utf8");
}

/** The signed .pkpass bytes. `images` must include icon.png. */
export function buildApplePass(input: {
  content: WalletPassContent;
  identity: AppleWalletIdentity;
  images: ApplePassImages;
  signer: CmsSigner;
  now?: Date;
  options?: ApplePassOptions;
}): Buffer {
  if (!input.images["icon.png"]) throw new Error("An Apple Wallet pass needs icon.png.");
  const files: Record<string, Buffer> = {
    "pass.json": Buffer.from(JSON.stringify(buildApplePassJson(input.content, input.identity, input.now, input.options)), "utf8"),
    ...input.images,
  };
  const manifest = buildManifest(files);
  const signature = signDetached(manifest, input.signer, input.now);
  return createZip([
    ...Object.keys(files).sort().map((name) => ({ name, data: files[name]! })),
    { name: "manifest.json", data: manifest },
    { name: "signature", data: signature },
  ]);
}

export function applePassFilename(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "ticket";
  return `${slug}.pkpass`;
}
