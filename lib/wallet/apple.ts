import crypto from "node:crypto";
import { signDetached, type CmsSigner } from "@/lib/wallet/cms";
import { createZip } from "@/lib/wallet/zip";
import { passColors, passVenue, passWhen, rgbColor, type WalletPassContent } from "@/lib/wallet/content";

/*
 * Apple Wallet event tickets (docs/WALLET_PASSES.md): pass.json, images, a
 * SHA-1 manifest of every file and a detached CMS signature, zipped into a
 * .pkpass. Version 1 is static: no webServiceURL or authenticationToken, so
 * the pass never calls back; a holder downloads it again to see changes (the
 * same serial number replaces the old copy in Wallet).
 */

export type AppleWalletIdentity = { passTypeId: string; teamId: string };

/** Images by file name, e.g. "icon.png", "icon@2x.png", "strip@2x.png" (PNG). */
export type ApplePassImages = Record<string, Buffer>;

type Field = { key: string; label: string; value: string };

export function applePassSerial(content: Pick<WalletPassContent, "kind" | "sourceId">): string {
  return `${content.kind === "groupPass" ? "pass" : "ticket"}-${content.sourceId}`;
}

export function buildApplePassJson(content: WalletPassContent, identity: AppleWalletIdentity, reference = new Date()) {
  const colors = passColors(content.accentColor);
  const when = passWhen(content, reference);
  const venue = passVenue(content);
  const holderLabel = content.kind === "groupPass" ? "NAME" : content.crew ? "CREW" : "GUEST";
  const secondary: Field[] = [
    { key: "date", label: "DATE", value: when.date },
    { key: "time", label: "TIME", value: when.time },
  ];
  const auxiliary: Field[] = [
    ...(venue ? [{ key: "venue", label: content.isOnline ? "WHERE" : "VENUE", value: venue }] : []),
  ];
  const back: Field[] = [
    { key: "organisation", label: "Organised by", value: content.organisationName },
    ...(content.events.length > 0
      ? [{ key: "events", label: "Your events", value: content.events.map((event) => `${event.title}: ${event.when}`).join("\n") }]
      : []),
    ...(venue ? [{ key: "venueFull", label: content.isOnline ? "Where" : "Venue", value: venue }] : []),
    ...(content.pageUrl ? [{ key: "page", label: content.kind === "groupPass" ? "Group page" : "Event page", value: content.pageUrl }] : []),
    {
      key: "about",
      label: "About this pass",
      value: content.kind === "groupPass"
        ? "Show the QR code at each of your events. If the details change, add the pass again from your pass page to update it."
        : "Show the QR code at check-in. If the event changes, add the pass again from your ticket page to update it.",
    },
  ];
  return {
    formatVersion: 1,
    passTypeIdentifier: identity.passTypeId,
    teamIdentifier: identity.teamId,
    serialNumber: applePassSerial(content),
    organizationName: content.organisationName.slice(0, 200) || "Organiser",
    description: `${content.kind === "groupPass" ? "Pass" : "Ticket"} for ${content.title}`.slice(0, 200),
    logoText: content.organisationName.slice(0, 60),
    foregroundColor: rgbColor(colors.foreground),
    labelColor: rgbColor(colors.foreground),
    backgroundColor: rgbColor(colors.background),
    sharingProhibited: true,
    relevantDate: content.startsAt.toISOString(),
    relevantDates: [{ startDate: content.startsAt.toISOString(), endDate: content.endsAt.toISOString() }],
    ...(content.coordinates.length > 0
      ? { locations: content.coordinates.map((point) => ({ latitude: point.latitude, longitude: point.longitude, relevantText: content.title.slice(0, 80) })) }
      : {}),
    barcodes: [{ format: "PKBarcodeFormatQR", message: content.qrValue, messageEncoding: "iso-8859-1" }],
    // iOS 8 and earlier read only the singular key.
    barcode: { format: "PKBarcodeFormatQR", message: content.qrValue, messageEncoding: "iso-8859-1" },
    eventTicket: {
      primaryFields: [{ key: "event", label: content.kind === "groupPass" ? content.title.toUpperCase().slice(0, 40) : "EVENT", value: content.kind === "groupPass" ? content.holderName : content.title }],
      secondaryFields: secondary,
      auxiliaryFields: content.kind === "groupPass" ? auxiliary : [...auxiliary, { key: "holder", label: holderLabel, value: content.holderName }],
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
}): Buffer {
  if (!input.images["icon.png"]) throw new Error("An Apple Wallet pass needs icon.png.");
  const files: Record<string, Buffer> = {
    "pass.json": Buffer.from(JSON.stringify(buildApplePassJson(input.content, input.identity, input.now)), "utf8"),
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
