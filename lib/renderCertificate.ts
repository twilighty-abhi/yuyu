import "server-only";
import sharp from "sharp";
import {
  certificateFonts,
  certificateTemplateKeys,
  certificateTemplateSchema,
  fillCertificateText,
  type CertificateImageElement,
  type CertificateMergeValues,
  type CertificateTemplate,
  type CertificateTextElement,
} from "./certificateTemplate";
import { formatDate } from "./format/datetime";
import { withHeavyImageSlot } from "./imageWork";
import { downloadFile } from "./storage";

const escapeMarkup = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

/** Merge-tag values for one certificate; dates use the event's timezone. */
export function certificateMergeValues(input: { name: string; eventTitle: string; eventStart: Date; timeZone: string; organisationName: string; issuedAt: Date }): CertificateMergeValues {
  return {
    name: input.name,
    event: input.eventTitle,
    eventDate: formatDate(input.eventStart, input.timeZone),
    organisation: input.organisationName,
    issueDate: formatDate(input.issuedAt, input.timeZone),
  };
}

type Box = { left: number; top: number; width: number; height: number };
type Layer = { input: Buffer; left: number; top: number };

function boxFor(element: { x: number; y: number; width: number; height: number }, width: number, height: number): Box {
  return {
    left: Math.floor(width * element.x / 100),
    top: Math.floor(height * element.y / 100),
    width: Math.max(1, Math.floor(width * element.width / 100)),
    height: Math.max(1, Math.floor(height * element.height / 100)),
  };
}

/** True when every key belongs to this organisation's certificate folders. */
export function certificateKeysBelongTo(template: CertificateTemplate, organisationId: string) {
  const { background, assets } = certificateTemplateKeys(template);
  return background.startsWith(`organisations/${organisationId}/certificate-backgrounds/`) && assets.every((key) => key.startsWith(`organisations/${organisationId}/certificate-assets/`));
}

async function textLayer(element: CertificateTextElement, values: CertificateMergeValues, width: number, height: number): Promise<Layer | null> {
  const filled = fillCertificateText(element.text, values).replace(/\t/g, " ").replace(/\r\n?/g, "\n").trim().slice(0, 600);
  if (!filled) return null;
  const text = element.uppercase ? filled.toLocaleUpperCase("en") : filled;
  const area = boxFor(element, width, height);
  const style = [element.bold ? "Bold" : "", element.italic ? "Italic" : ""].filter(Boolean).join(" ");
  // Measure first, then rasterize at the final font size: never shrink a bitmap
  // of the text, which blurs thin strokes and small glyphs.
  const render = (size: number) => {
    const spacing = Math.round(size * element.letterSpacing / 100 * 1024);
    return sharp({ text: {
      text: `<span foreground="${element.color}"${spacing ? ` letter_spacing="${spacing}"` : ""}>${escapeMarkup(text)}</span>`,
      font: `${certificateFonts[element.font].family}${style ? ` ${style}` : ""} ${size}`,
      width: area.width,
      wrap: "word",
      align: element.align === "center" ? "centre" : element.align,
      dpi: 72, rgba: true,
    } }).png().toBuffer({ resolveWithObject: true });
  };
  let size = Math.max(1, element.fontSize * width / 1000);
  let fitted = await render(size);
  for (let attempt = 0; attempt < 8 && (fitted.info.width > area.width || fitted.info.height > area.height); attempt++) {
    size *= Math.min(area.width / fitted.info.width, area.height / fitted.info.height) * 0.97;
    fitted = await render(Math.max(1, size));
  }
  if (fitted.info.width > area.width || fitted.info.height > area.height) throw new Error("Text area is too small.");
  const offset = element.align === "center" ? (area.width - fitted.info.width) / 2 : element.align === "right" ? area.width - fitted.info.width : 0;
  return { input: fitted.data, left: Math.floor(area.left + offset), top: Math.floor(area.top + (area.height - fitted.info.height) / 2) };
}

async function imageLayer(element: CertificateImageElement, body: Buffer, width: number, height: number): Promise<Layer> {
  const area = boxFor(element, width, height);
  const { data, info } = await sharp(body).ensureAlpha().resize(area.width, area.height, { fit: "inside" }).png().toBuffer({ resolveWithObject: true });
  return { input: data, left: Math.floor(area.left + (area.width - info.width) / 2), top: Math.floor(area.top + (area.height - info.height) / 2) };
}

/** The organiser's certificate design, rendered at A4 print size. One of two heavy image jobs at a time per process. */
export async function renderCustomCertificate(template: CertificateTemplate, values: CertificateMergeValues, organisationId: string) {
  return withHeavyImageSlot(() => renderCustomCertificateNow(template, values, organisationId));
}

async function renderCustomCertificateNow(template: CertificateTemplate, values: CertificateMergeValues, organisationId: string) {
  const config = certificateTemplateSchema.parse(template);
  if (!certificateKeysBelongTo(config, organisationId)) throw new Error("Invalid certificate image.");
  const image = await downloadFile(config.backgroundKey);
  if (!image) throw new Error("Certificate background unavailable.");
  const source = await sharp(image.body).metadata();
  if (!source.width || !source.height) throw new Error("Invalid certificate dimensions.");

  const assetKeys = [...new Set(certificateTemplateKeys(config).assets)];
  const assets = new Map(await Promise.all(assetKeys.map(async (key) => {
    const file = await downloadFile(key);
    if (!file) throw new Error("Certificate image unavailable.");
    return [key, Buffer.from(file.body)] as const;
  })));

  // Always an A4-at-300-dpi canvas (3508 px on the long side): text gets a
  // print-sized canvas even for small older backgrounds, and an oversized
  // background is scaled down instead of being composited at full size.
  // Upsampling cannot recover missing detail in an already compressed background.
  const scale = CERTIFICATE_CANVAS_LONG_SIDE / Math.max(source.width, source.height);
  const width = Math.round(source.width * scale);
  const height = Math.round(source.height * scale);
  const layers = (await Promise.all(config.elements.map((element) =>
    element.type === "text" ? textLayer(element, values, width, height) : imageLayer(element, assets.get(element.key)!, width, height),
  ))).filter((layer): layer is Layer => layer != null);

  // Flatten the background before compositing so transparent artwork prints on white.
  const base = await sharp(image.body).resize(width, height).flatten({ background: "#fff" }).png().toBuffer();
  return sharp(base).composite(layers).withMetadata({ density: 300 }).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer();
}

const CERTIFICATE_CANVAS_LONG_SIDE = 3508;

/** Width the default certificate's lines may use (the frame is 1530 px wide). */
const DEFAULT_LINE_WIDTH = 1400;

/**
 * Width of one line in em, estimated per character for DejaVu Serif Bold (the
 * widest face used): generous for capitals and wide letters, so the estimate
 * errs on the side of a smaller font.
 */
function lineEms(text: string) {
  let ems = 0;
  for (const char of text) {
    if (/[MW]/.test(char)) ems += 1.22;
    else if (/[A-Z]/.test(char)) ems += 0.85;
    else if (/[mw]/.test(char)) ems += 1;
    else if (/[ijlt.,'!|:;]/.test(char)) ems += 0.36;
    else if (/[a-z0-9]/.test(char)) ems += 0.64;
    else if (char === " ") ems += 0.32;
    else ems += 1;
  }
  return Math.max(ems, 0.5);
}

/**
 * A font size that keeps one line of `text` inside the default certificate's
 * frame; below the floor the text is shortened with an ellipsis.
 */
function fittedLine(text: string, maxSize: number, minSize = 28): { text: string; size: number } {
  const size = Math.min(maxSize, Math.floor(DEFAULT_LINE_WIDTH / lineEms(text)));
  if (size >= minSize) return { text, size };
  const chars = [...text];
  while (chars.length > 1 && lineEms(`${chars.join("")}…`) * minSize > DEFAULT_LINE_WIDTH) chars.pop();
  return { text: `${chars.join("").trimEnd()}…`, size: minSize };
}

/** The certificate's SVG when the organiser has not designed one (1600 × 1130). */
export function defaultCertificateSvg(values: CertificateMergeValues) {
  const organisation = fittedLine(values.organisation, 42);
  const title = fittedLine("CERTIFICATE OF PARTICIPATION", 64);
  const name = fittedLine(values.name, 80);
  const event = fittedLine(values.event, 62);
  return `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1130" viewBox="0 0 1600 1130"><rect width="1600" height="1130" fill="#fff"/><rect x="35" y="35" width="1530" height="1060" rx="20" fill="none" stroke="#1d3557" stroke-width="8"/><text x="800" y="175" text-anchor="middle" font-family="'DejaVu Serif',serif" font-size="${organisation.size}" fill="#1d3557">${escapeMarkup(organisation.text)}</text><text x="800" y="340" text-anchor="middle" font-family="'DejaVu Serif',serif" font-size="${title.size}" font-weight="700" fill="#111827">${title.text}</text><text x="800" y="455" text-anchor="middle" font-family="'DejaVu Sans',sans-serif" font-size="35" fill="#4b5563">This certifies that</text><text x="800" y="585" text-anchor="middle" font-family="'DejaVu Serif',serif" font-size="${name.size}" font-weight="700" fill="#111827">${escapeMarkup(name.text)}</text><line x1="360" y1="620" x2="1240" y2="620" stroke="#94a3b8" stroke-width="3"/><text x="800" y="715" text-anchor="middle" font-family="'DejaVu Sans',sans-serif" font-size="35" fill="#4b5563">has completed the feedback for</text><text x="800" y="805" text-anchor="middle" font-family="'DejaVu Serif',serif" font-size="${event.size}" font-weight="700" fill="#1d3557">${escapeMarkup(event.text)}</text><text x="800" y="945" text-anchor="middle" font-family="'DejaVu Sans',sans-serif" font-size="28" fill="#64748b">Issued ${escapeMarkup(values.issueDate)}</text></svg>`;
}

/** The default certificate as a JPEG. The issue date is in the event's time zone (`certificateMergeValues`). */
export async function renderDefaultCertificate(values: CertificateMergeValues) {
  const svg = defaultCertificateSvg(values);
  return withHeavyImageSlot(() => sharp(Buffer.from(svg)).flatten({ background: "#ffffff" }).jpeg({ quality: 94, chromaSubsampling: "4:4:4" }).toBuffer());
}
