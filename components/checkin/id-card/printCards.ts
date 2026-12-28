"use client";

import {
  badgeSheetLayout,
  badgeSlot,
  type BadgeSheetLayout,
} from "@/lib/badgePrint";
import {
  badgeLabelPt,
  fitTextSizePt,
  ID_CARD_LINE_HEIGHT,
  idCardTemplateDecor,
  type IdCardLayoutElement,
  type IdCardPrintSettings,
} from "@/lib/idCardPrint";
import { printableFields, safeLogoUrl, withMergeFields, type IdCardAttendee, type PrintableField } from "./shared";

/** Flex alignment of an answers row (the same rule as the on-screen card's `detailsJustify`). */
function detailsJustify(align: IdCardPrintSettings["elementAlign"]["details"], labelled: boolean) {
  if (align === "center") return "center";
  if (align === "right") return "flex-end";
  return labelled ? "space-between" : "flex-start";
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

/**
 * The name's point size after auto-fit. The bold template prints names in
 * capitals, which run about 15% wider than mixed case, so it fits them in a
 * slightly narrower measure.
 */
export function nameSizePt(settings: IdCardPrintSettings, name: string) {
  const size = settings.elementTextSizes.name;
  if (!settings.nameAutoFit) return size;
  const uppercase = idCardTemplateDecor(settings.template, settings.widthMm, settings.heightMm).nameUppercase;
  const widthMm = uppercase ? settings.elementSizes.name / 1.15 : settings.elementSizes.name;
  return fitTextSizePt(name, widthMm, size, settings.elementBold.name || uppercase);
}

function position(settings: IdCardPrintSettings, element: IdCardLayoutElement) {
  const at = settings.elementPositions[element];
  return `left:${at.xMm}mm;top:${at.yMm}mm;`;
}

function textStyle(settings: IdCardPrintSettings, element: Exclude<IdCardLayoutElement, "qr" | "logo">, sizePt?: number) {
  const fontSize = element === "header" ? "" : `font-size:${sizePt ?? settings.elementTextSizes[element]}pt;`;
  const bold = settings.elementBold[element] || (element === "footer" && settings.template === "bold");
  return `${position(settings, element)}width:${settings.elementSizes[element]}mm;font-weight:${bold ? 700 : 400};text-align:${settings.elementAlign[element]};${fontSize}`;
}

function detailsHtml(fields: PrintableField[], settings: IdCardPrintSettings) {
  if (fields.length === 0) return "";
  const align = settings.elementAlign.details;
  const rows = fields.map((detail) => {
    const label = settings.printFieldLabels[detail.key] ?? detail.label;
    const style = `justify-content:${detailsJustify(align, Boolean(label))};gap:${align === "left" ? 4 : 1.5}mm;`;
    const shownLabel = align === "left" ? label : `${label}:`;
    return `<div style="${style}">${label ? `<dt>${escapeHtml(shownLabel)}</dt>` : ""}<dd style="text-align:${align === "left" ? "right" : align}">${escapeHtml(detail.value)}</dd></div>`;
  }).join("");
  return `<dl class="details ${settings.elementBold.details ? "is-bold" : "is-regular"}" style="${textStyle(settings, "details")}">${rows}</dl>`;
}

type PrintableBadge = { settings: IdCardPrintSettings; attendee: IdCardAttendee; qrDataUrl: string; logoUrl: string | null };

/** The inside of one card: the same rules, frame, band and boxes as the on-screen card (BadgeCanvas). */
function cardMarkup({ settings: designSettings, attendee, qrDataUrl, logoUrl }: PrintableBadge) {
  const settings = withMergeFields(designSettings, attendee);
  const name = escapeHtml(attendee.displayName);
  const email = settings.showEmail && attendee.email
    ? `<p class="email" style="${textStyle(settings, "email")}">${escapeHtml(attendee.email)}</p>`
    : "";
  const logo = logoUrl
    ? `<img class="logo" style="${position(settings, "logo")}width:${settings.elementSizes.logo}mm;height:${settings.elementSizes.logo}mm;" src="${escapeHtml(logoUrl)}" alt="">`
    : "";
  const decor = idCardTemplateDecor(settings.template, settings.widthMm, settings.heightMm);
  const label = settings.showBadgeLabel && settings.badgeLabel.trim()
    ? `<p class="label" style="font-size:${badgeLabelPt(settings.elementTextSizes.header)}pt;font-weight:${settings.elementBold.header ? 800 : 400}${settings.showHeading && settings.heading.trim() ? "" : ";margin:0"}">${escapeHtml(settings.badgeLabel)}</p>`
    : "";
  const heading = settings.showHeading && settings.heading.trim()
    ? `<h1 class="heading" style="font-size:${settings.elementTextSizes.header}pt;font-weight:${settings.elementBold.header ? 700 : 400}">${escapeHtml(settings.heading)}</h1>`
    : "";
  const footer = settings.showFooter && settings.footerText.trim()
    ? `<p class="footer" style="${textStyle(settings, "footer")}">${escapeHtml(settings.footerText)}</p>`
    : "";
  const header = label || heading
    ? `<div class="top" style="${textStyle(settings, "header")}">${label}${heading}</div>`
    : "";
  const frame = decor.frame ? '<span class="frame" aria-hidden="true"></span>' : "";
  // Background artwork prints only on blank stock; on pre-printed cards it is a guide in the designer.
  const background = settings.stock === "blank" && settings.backgroundImageUrl
    ? `<img class="bg" src="${escapeHtml(settings.backgroundImageUrl)}" alt="">`
    : "";
  const qr = settings.showQr
    ? `<div class="qr-block" style="${position(settings, "qr")}"><img class="qr" src="${escapeHtml(qrDataUrl)}" alt="Check-in QR code"></div>`
    : "";
  return `${background}${frame}${header}${logo}<p class="name" style="${textStyle(settings, "name", nameSizePt(settings, attendee.displayName))}">${name}</p>${email}${detailsHtml(printableFields(settings, attendee), settings)}${qr}${footer}`;
}

/** Card styles shared by every badge in a print window (the design is the same for all). */
function cardCss(settings: IdCardPrintSettings) {
  const decor = idCardTemplateDecor(settings.template, settings.widthMm, settings.heightMm);
  const templateCss = [
    decor.frame ? `.frame { position: absolute; inset: ${decor.frame.insetMm}mm; border: ${decor.frame.ruleMm}mm solid #000; border-radius: ${decor.frame.radiusMm}mm; }` : "",
    decor.headerRule ? `.top { padding-bottom: ${decor.headerRule.gapMm}mm; border-bottom: ${decor.headerRule.ruleMm}mm solid #000; }` : "",
    // The band is a solid black background, which browsers drop in economy mode: print it exactly.
    decor.band ? `.top { padding: ${decor.band.padYMm}mm ${decor.band.padXMm}mm; background: #000; color: #fff; border-radius: ${decor.band.radiusMm}mm; } .top, .top * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }` : "",
    decor.nameUppercase ? ".name { text-transform: uppercase; }" : "",
  ].filter(Boolean).join("\n  ");
  return `body { color: #000; font-family: Inter, Arial, Helvetica, sans-serif; line-height: ${ID_CARD_LINE_HEIGHT.body}; }
  .card { width: 100%; height: 100%; position: relative; background: #fff; overflow: hidden; }
  .bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 0; }
  .card.preprinted { background: transparent; }
  .top, .name, .email, .details, .footer { position: absolute; z-index: 1; margin: 0; }
  .logo { position: absolute; z-index: 2; border-radius: 3mm; object-fit: contain; background: #fff; padding: 1mm; filter: grayscale(1) contrast(1.8); }
  .label { margin: 0 0 ${decor.labelGapMm}mm; line-height: ${ID_CARD_LINE_HEIGHT.label}; letter-spacing: 0.16em; }
  .heading { margin: 0; line-height: ${ID_CARD_LINE_HEIGHT.heading}; letter-spacing: -0.01em; overflow-wrap: anywhere; }
  .name { line-height: ${ID_CARD_LINE_HEIGHT.name}; letter-spacing: ${decor.nameTrackingEm}em; overflow-wrap: anywhere; }
  .email, .footer { line-height: ${ID_CARD_LINE_HEIGHT.body}; overflow-wrap: anywhere; }
  .details { line-height: ${ID_CARD_LINE_HEIGHT.body}; }
  .details div { display: flex; justify-content: space-between; gap: 4mm; margin-top: 1.5mm; }
  .details dt, .details dd { margin: 0; font-weight: inherit; }
  .details dd { text-align: right; overflow-wrap: anywhere; }
  .qr-block { position: absolute; z-index: 2; background: #fff; padding: 1mm; }
  .qr { width: ${settings.elementSizes.qr}mm; height: ${settings.elementSizes.qr}mm; display: block; image-rendering: pixelated; }
  ${templateCss}`;
}

/**
 * A whole print document: pages of the layout's size, each badge in its
 * slot, crop marks along the cuts. One page per badge for `single`, where
 * the page is the badge (exactly what the desk has always printed).
 */
export function badgeDocumentHtml(params: { settings: IdCardPrintSettings; badges: PrintableBadge[]; layout: BadgeSheetLayout; title: string }) {
  const { settings, badges, layout } = params;
  const pages: string[][] = [];
  badges.forEach((badge, index) => {
    const slot = badgeSlot(layout, index);
    (pages[slot.page] ??= []).push(`<div class="slot" style="left:${slot.xMm}mm;top:${slot.yMm}mm;"><main class="card ${settings.template} ${settings.stock}">${cardMarkup(badge)}</main></div>`);
  });
  const marks = layout.cropMarks
    .map((mark) => (mark.x1 === mark.x2
      ? `<span class="crop v" style="left:${mark.x1}mm;top:${mark.y1}mm;height:${Math.round((mark.y2 - mark.y1) * 100) / 100}mm"></span>`
      : `<span class="crop h" style="left:${mark.x1}mm;top:${mark.y1}mm;width:${Math.round((mark.x2 - mark.x1) * 100) / 100}mm"></span>`))
    .join("");
  // Printer alignment moves everything on the page, cards and crop marks together.
  const offset = settings.printOffsetXMm || settings.printOffsetYMm
    ? ` style="transform:translate(${settings.printOffsetXMm}mm,${settings.printOffsetYMm}mm)"`
    : "";
  const body = pages.map((slots) => `<section class="page"><div class="shift"${offset}>${slots.join("")}${marks}</div></section>`).join("");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(params.title)}</title><style>
  @page { size: ${layout.pageWidthMm}mm ${layout.pageHeightMm}mm; margin: 0; }
  * { box-sizing: border-box; -webkit-print-color-adjust: economy; print-color-adjust: economy; }
  html, body { margin: 0; padding: 0; }
  .page { position: relative; width: ${layout.pageWidthMm}mm; height: ${layout.pageHeightMm}mm; overflow: hidden; background: #fff; break-after: page; page-break-after: always; }
  .page:last-child { break-after: auto; page-break-after: auto; }
  .shift { position: absolute; inset: 0; }
  .slot { position: absolute; width: ${layout.badgeWidthMm}mm; height: ${layout.badgeHeightMm}mm; }
  .crop { position: absolute; border-color: #000; border-style: solid; border-width: 0; }
  .crop.v { width: 0; border-left-width: 0.2mm; margin-left: -0.1mm; }
  .crop.h { height: 0; border-top-width: 0.2mm; margin-top: -0.1mm; }
  ${cardCss(settings)}
</style></head><body>${body}</body></html>`;
}

async function qrDataUrls(values: string[]) {
  const QRCode = await import("qrcode");
  return Promise.all(values.map((value) => QRCode.toDataURL(value, { width: 360, margin: 0, color: { dark: "#000000", light: "#FFFFFF" } })));
}

/** Print once every image (logo, QR codes) has loaded, or after a timeout. */
function printWhenImagesLoad(printWindow: Window, timeoutMs: number) {
  let printed = false;
  const triggerPrint = () => {
    if (printed) return;
    printed = true;
    printWindow.print();
  };
  const remaining = Array.from(printWindow.document.images).filter((image) => !image.complete);
  if (remaining.length === 0) window.setTimeout(triggerPrint, 100);
  else {
    let left = remaining.length;
    const finish = () => {
      left -= 1;
      if (left === 0) triggerPrint();
    };
    remaining.forEach((image) => {
      image.addEventListener("load", finish, { once: true });
      image.addEventListener("error", finish, { once: true });
    });
    window.setTimeout(triggerPrint, timeoutMs);
  }
}

/**
 * Open an empty print window now, inside the click, so pop-up blockers allow
 * it, before anything slower happens. Null when the window is blocked.
 */
export function openBadgePrintWindow(message = "Preparing badges…") {
  const printWindow = window.open("", "_blank");
  if (!printWindow) return null;
  printWindow.opener = null;
  printWindow.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(message)}</title></head><body style="font-family: Arial, Helvetica, sans-serif; padding: 24px;"><p>${escapeHtml(message)}</p></body></html>`);
  printWindow.document.close();
  return printWindow;
}

/**
 * Draw badges into an open print window and print them. The QR codes are
 * generated locally; nothing leaves the browser. Black and white only, for
 * laser and thermal printers. False when the badges could not be drawn (the
 * window is then closed).
 */
export async function printBadges(params: {
  printWindow: Window;
  settings: IdCardPrintSettings;
  attendees: IdCardAttendee[];
  organisationLogoUrl: string | null;
  layout: BadgeSheetLayout;
  title: string;
}) {
  const { printWindow, settings, attendees } = params;
  let codes: string[];
  try {
    codes = await qrDataUrls(attendees.map((attendee) => attendee.checkInQrToken));
  } catch {
    printWindow.close();
    return false;
  }
  if (printWindow.closed) return false;
  const logoUrl = settings.showLogo ? safeLogoUrl(params.organisationLogoUrl) : null;
  const badges = attendees.map((attendee, index) => ({ settings, attendee, qrDataUrl: codes[index], logoUrl }));
  printWindow.document.open();
  printWindow.document.write(badgeDocumentHtml({ settings, badges, layout: params.layout, title: params.title }));
  printWindow.document.close();
  printWindow.focus();
  printWhenImagesLoad(printWindow, attendees.length > 1 ? 4000 : 1500);
  return true;
}

/**
 * Open a print window with one card sized exactly to the paper. Returns false
 * when the window is blocked.
 */
export async function printCard(params: { settings: IdCardPrintSettings; attendee: IdCardAttendee; organisationLogoUrl: string | null }) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) return false;
  printWindow.opener = null;
  const layout = badgeSheetLayout("single", params.settings.widthMm, params.settings.heightMm);
  if (!layout) {
    printWindow.close();
    return false;
  }
  return printBadges({
    printWindow,
    settings: params.settings,
    attendees: [params.attendee],
    organisationLogoUrl: params.organisationLogoUrl,
    layout,
    title: `${params.attendee.displayName} badge`,
  });
}
