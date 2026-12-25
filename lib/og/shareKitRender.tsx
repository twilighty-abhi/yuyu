import "server-only";

import sharp from "sharp";
import { ImageResponse } from "next/og";
import { getInstanceBranding } from "@/lib/instanceBrandingSettings";
import { HeavyImageBusyError, cachedRender, readRenderCache, renderCacheKey, withHeavyImageSlot, writeRenderCache } from "@/lib/imageWork";
import { checkRateLimitById } from "@/lib/rateLimit";
import { downloadFile } from "@/lib/storage";
import { darkLockup, instanceLogo, lightLockup } from "@/lib/og/shareCard";
import { ShareKitCard, shareKitSize, shareKitTheme, type ShareKitImage } from "@/lib/og/shareKitCard";
import type { ShareCardSource } from "@/lib/shareKitData";
import type { ShareKitFormat } from "@/lib/shareKits";

/*
 * Renders a share kit image (docs/FEATURES.md, "Share kits"). A render costs
 * a few hundred milliseconds of CPU (satori and resvg), so:
 * - every finished PNG is kept in a small per-process cache keyed by a hash
 *   of everything drawn on it, and repeat requests are free;
 * - only renders that miss the cache count against the per-IP `ogImage`
 *   limit, shared with the event link card;
 * - image decoding and the render itself take a heavy-image slot
 *   (lib/imageWork.ts), and a full queue answers 503 instead of piling up.
 */

/** A PNG kit is 60-400 KB (the story size is the largest). */
const SHARE_KIT_CACHE = { maxEntries: 120, maxBytes: 24 * 1024 * 1024, ttlMs: 10 * 60_000 };
/** Decoded photos, logos and covers, so a speaker's three sizes decode their photo once. */
const SHARE_KIT_IMAGE_CACHE = { maxEntries: 60, maxBytes: 16 * 1024 * 1024, ttlMs: 10 * 60_000 };
/** Bumped when the card layout changes, so old cached renders are not served. */
const LAYOUT_VERSION = 1;

type ImageFit = { width: number; height: number; fit: "cover" | "inside"; format: "jpeg" | "png" };

const PHOTO: ImageFit = { width: 480, height: 480, fit: "cover", format: "jpeg" };
const LOGO: ImageFit = { width: 640, height: 320, fit: "inside", format: "png" };
const COVER: ImageFit = { width: 1080, height: 1920, fit: "cover", format: "jpeg" };

/**
 * One stored image (always a re-encoded, metadata-free WebP derivative) as a
 * PNG or JPEG data URI next/og can draw. A missing or unreadable image never
 * fails the card: it is simply left out.
 */
async function loadImage(key: string | null, fit: ImageFit): Promise<ShareKitImage | null> {
  if (!key) return null;
  const cacheKey = renderCacheKey({ key, fit });
  const cached = readRenderCache("share-kit-image", cacheKey);
  const decode = async (body: Buffer) => {
    // Reads only the header for the size; the pixels were decoded once above.
    const { width, height } = await sharp(body).metadata();
    if (!width || !height) return null;
    return { src: `data:image/${fit.format};base64,${body.toString("base64")}`, width, height };
  };
  try {
    if (cached) return await decode(cached);
    const asset = await downloadFile(key);
    if (!asset) return null;
    const body = await withHeavyImageSlot(() => {
      const pipeline = sharp(Buffer.from(asset.body), { limitInputPixels: 25_000_000 }).resize(fit.width, fit.height, { fit: fit.fit, withoutEnlargement: fit.fit === "inside", position: "attention" });
      return fit.format === "png" ? pipeline.png({ compressionLevel: 9 }).toBuffer() : pipeline.jpeg({ quality: 85 }).toBuffer();
    });
    writeRenderCache("share-kit-image", cacheKey, body, SHARE_KIT_IMAGE_CACHE);
    return await decode(body);
  } catch (error) {
    if (error instanceof HeavyImageBusyError) throw error;
    return null;
  }
}

export type ShareKitResponseOptions = {
  format: ShareKitFormat;
  /** Ask the browser to save the file instead of showing it. */
  download: boolean;
  /** Public kits may be cached briefly; a guest's card is private. */
  cacheControl: string;
  /** Extra response headers (a guest's card adds `Referrer-Policy`). */
  headers?: Record<string, string>;
  /** The client address the render limit counts against. */
  clientIp: string;
};

const retryLater = (status: 429 | 503) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", "Retry-After": "60", "X-Content-Type-Options": "nosniff" } });

/** A safe download file name: the event title and the kind, lowercased. */
export function shareKitFileName(source: Pick<ShareCardSource, "eventTitle" | "kind">, format: ShareKitFormat): string {
  const base = source.eventTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "event";
  return `${base}-${source.kind}-${format}.png`;
}

/** The PNG response for one card. */
export async function shareKitResponse(source: ShareCardSource, options: ShareKitResponseOptions): Promise<Response> {
  const branding = await getInstanceBranding();
  // Everything drawn on the card is in the key (hashed, never stored as is).
  const key = renderCacheKey({ v: LAYOUT_VERSION, source, format: options.format, branding: { name: branding.name, custom: branding.custom, logo: branding.logo?.pngPath ?? null } });
  let body = readRenderCache("share-kit", key);
  if (!body) {
    if (!(await checkRateLimitById("ogImage", `ip:${options.clientIp}`))) return retryLater(429);
    try {
      body = await cachedRender("share-kit", key, SHARE_KIT_CACHE, () => render(source, options.format, branding));
    } catch (error) {
      if (error instanceof HeavyImageBusyError) return retryLater(503);
      throw error;
    }
  }
  const disposition = options.download ? `attachment; filename="${shareKitFileName(source, options.format)}"` : "inline";
  return new Response(new Uint8Array(body), {
    headers: {
      "Content-Type": "image/png",
      "Content-Disposition": disposition,
      "Cache-Control": options.cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...options.headers,
    },
  });
}

async function render(source: ShareCardSource, format: ShareKitFormat, branding: Awaited<ReturnType<typeof getInstanceBranding>>): Promise<Buffer> {
  const theme = shareKitTheme(source.background, source.accent);
  const [image, cover, logo, lockup] = await Promise.all([
    loadImage(source.imageKey, source.kind === "sponsor" ? LOGO : PHOTO),
    source.background === "cover" ? loadImage(source.coverKey, COVER) : Promise.resolve(null),
    branding.custom ? instanceLogo(branding) : Promise.resolve(null),
    branding.custom ? Promise.resolve(null) : theme.dark ? darkLockup() : lightLockup(),
  ]);
  const element = ShareKitCard({
    kind: source.kind,
    format,
    background: source.background,
    accent: source.accent,
    eventTitle: source.eventTitle,
    dateLine: source.dateLine,
    organisationName: source.organisationName,
    personName: source.personName,
    personDetail: source.personDetail,
    image,
    cover: cover?.src ?? null,
    brand: { branding: { name: branding.name, custom: branding.custom }, logo, lockup },
  });
  return withHeavyImageSlot(async () => Buffer.from(await new ImageResponse(element, shareKitSize(format)).arrayBuffer()));
}
