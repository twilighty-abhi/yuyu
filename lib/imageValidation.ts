import "server-only";

import sharp from "sharp";
import { HeavyImageBusyError, withHeavyImageSlot } from "@/lib/imageWork";

const MAX_IMAGE_PIXELS = 25_000_000;

export type SafeImage = {
  contentType: "image/jpeg" | "image/png" | "image/webp";
  extension: "jpg" | "png" | "webp";
  width: number | null;
  height: number | null;
};

function readU32BE(bytes: Uint8Array, offset: number) {
  return (bytes[offset]! * 2 ** 24) + (bytes[offset + 1]! << 16) + (bytes[offset + 2]! << 8) + bytes[offset + 3]!;
}

function readU16BE(bytes: Uint8Array, offset: number) {
  return (bytes[offset]! << 8) + bytes[offset + 1]!;
}

function readU16LE(bytes: Uint8Array, offset: number) {
  return bytes[offset]! + (bytes[offset + 1]! << 8);
}

function dimensionsAreSafe(width: number | null, height: number | null) {
  return width !== null && height !== null && width > 0 && height > 0 && width * height <= MAX_IMAGE_PIXELS;
}

function pngDimensions(bytes: Uint8Array) {
  if (bytes.length < 24) return null;
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  return { width, height };
}

function jpegDimensions(bytes: Uint8Array) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    let marker = bytes[offset + 1]!;
    offset += 2;
    while (marker === 0xff && offset < bytes.length) marker = bytes[offset++]!;
    if (marker === 0xd8 || marker === 0xd9) continue;
    const segmentLength = readU16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: readU16BE(bytes, offset + 3), width: readU16BE(bytes, offset + 5) };
    }
    offset += segmentLength;
  }
  return null;
}

function webpDimensions(bytes: Uint8Array) {
  if (bytes.length < 30) return null;
  const type = String.fromCharCode(...bytes.slice(12, 16));
  if (type === "VP8X") {
    return {
      width: 1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16),
      height: 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16),
    };
  }
  // Lossy (what browsers export for opaque canvases): 14-bit little-endian sizes.
  if (type === "VP8 ") {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return { width: readU16LE(bytes, 26) & 0x3fff, height: readU16LE(bytes, 28) & 0x3fff };
  }
  // Lossless: signature 0x2f, then width-1 and height-1 as packed 14-bit fields.
  if (type === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes[21]! + (bytes[22]! << 8) + (bytes[23]! << 16) + (bytes[24]! * 2 ** 24);
    return { width: (bits & 0x3fff) + 1, height: (Math.floor(bits / 2 ** 14) & 0x3fff) + 1 };
  }
  return null;
}

/** Verify binary image signatures and reject decode-bomb-sized inputs before storage. */
function validateImageBytes(bytes: Uint8Array): SafeImage | { error: string } {
  const isPng = bytes.length >= 24 && bytes.slice(0, 8).every((value, index) => value === [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][index]);
  const isJpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isWebp = bytes.length >= 16 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";

  const dimensions = isPng ? pngDimensions(bytes) : isJpeg ? jpegDimensions(bytes) : isWebp ? webpDimensions(bytes) : null;
  const result = isPng
    ? dimensions && { contentType: "image/png" as const, extension: "png" as const, ...dimensions }
    : isJpeg
      ? dimensions && { contentType: "image/jpeg" as const, extension: "jpg" as const, ...dimensions }
      : isWebp
        ? dimensions && { contentType: "image/webp" as const, extension: "webp" as const, ...dimensions }
        : null;

  if (!result || !dimensionsAreSafe(result.width, result.height)) {
    return { error: "Use a valid JPEG, PNG, or WebP image no larger than 25 megapixels." };
  }
  return result;
}

export async function validateEventCoverImage(file: File): Promise<SafeImage | { error: string }> {
  return validateImageBytes(new Uint8Array(await file.arrayBuffer()));
}

type DerivativeOptions = {
  width: number;
  height: number;
  fit: "inside" | "cover";
  position?: "attention";
  lossless?: boolean;
  /** Lossy WebP quality (default 86). */
  quality?: number;
  /** WebP encoder effort, 0-6 (default 5). Lower is much faster on large images. */
  effort?: number;
  /** Never upscale a small image (default: only for `fit: "inside"`). */
  withoutEnlargement?: boolean;
};

/**
 * Certificate artwork. A4 at 300 dpi is 3508 px on the long side, so nothing
 * larger is kept. Lossy quality 90 is visually lossless for print. Effort 2
 * encodes a detailed 25 MP photo in about 1.3 s; lossless took 10-14 s and
 * effort 4 about 2.3 s on the same machine.
 */
export const CERTIFICATE_BACKGROUND_DERIVATIVE = { width: 3508, height: 3508, fit: "inside", quality: 90, effort: 2 } as const satisfies DerivativeOptions;
/**
 * Badge backgrounds (docs/FEATURES.md, "Badge printing"): artwork printed
 * on blank badges, or a photo of a pre-printed card used as a guide. The
 * largest badge stock (300 mm) at about 200 dpi; badges are read at arm's
 * length, and a smaller file keeps the print window quick.
 */
export const BADGE_BACKGROUND_DERIVATIVE = { width: 2400, height: 2400, fit: "inside", quality: 88, effort: 2 } as const satisfies DerivativeOptions;
/** Logos, signatures and seals placed on a certificate (alpha is kept). */
export const CERTIFICATE_ASSET_DERIVATIVE = { width: 2000, height: 2000, fit: "inside", quality: 90, effort: 2 } as const satisfies DerivativeOptions;

/** Decode a validated, single-frame image under a hard pixel limit and strip metadata by re-encoding it. */
export async function createSafeWebpDerivative(
  file: File,
  options: DerivativeOptions,
): Promise<{ body: Buffer } | { error: string }> {
  const body = Buffer.from(await file.arrayBuffer());
  const inspected = validateImageBytes(body);
  if ("error" in inspected) return inspected;

  try {
    return await withHeavyImageSlot(() => encodeDerivative(body, inspected, options));
  } catch (error) {
    if (error instanceof HeavyImageBusyError) return { error: "The server is busy processing images. Try again in a minute." };
    return { error: "Use a valid, single-frame JPEG, PNG, or WebP image no larger than 25 megapixels." };
  }
}

async function encodeDerivative(body: Buffer, inspected: SafeImage, options: DerivativeOptions): Promise<{ body: Buffer } | { error: string }> {
  const decoder = sharp(body, {
    failOn: "warning",
    limitInputPixels: MAX_IMAGE_PIXELS,
    sequentialRead: true,
  });
  const metadata = await decoder.metadata();
  const expectedFormat = inspected.extension === "jpg" ? "jpeg" : inspected.extension;
  if (
    metadata.format !== expectedFormat ||
    !dimensionsAreSafe(metadata.width ?? null, metadata.height ?? null) ||
    (metadata.pages ?? 1) !== 1
  ) {
    return { error: "Use a valid, single-frame JPEG, PNG, or WebP image no larger than 25 megapixels." };
  }

  return {
    body: await decoder
      .rotate()
      .resize({
        width: options.width,
        height: options.height,
        fit: options.fit,
        withoutEnlargement: options.withoutEnlargement ?? options.fit === "inside",
        ...(options.position ? { position: options.position } : {}),
      })
      .webp({ quality: options.quality ?? 86, effort: options.effort ?? 5, lossless: options.lossless ?? false })
      .toBuffer(),
  };
}
