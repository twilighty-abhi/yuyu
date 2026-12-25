import "server-only";

import sharp from "sharp";
import { downloadFile, isPublicDerivativeKey } from "@/lib/storage";
import { readRenderCache, renderCacheKey, withHeavyImageSlot, writeRenderCache } from "@/lib/imageWork";
import { passColors, type WalletPassContent } from "@/lib/wallet/content";
import type { ApplePassImages } from "@/lib/wallet/apple";
import type { GooglePassImages } from "@/lib/wallet/google";

/*
 * Pass images (docs/WALLET_PASSES.md). The sources are the public,
 * re-encoded WebP derivatives made at upload (event covers and organisation
 * logos), so these only resize and change the format to PNG, which both
 * wallets require. A missing or unreadable image is left out; it never stops
 * a pass from being made.
 */

export type WalletImageVariant = "hero" | "logo";

const WALLET_IMAGE_KEY = /^organisations\/[A-Za-z0-9_-]{1,128}\/(event-covers|organisation-logos)\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.webp$/i;
const IMAGE_CACHE = { maxEntries: 64, maxBytes: 16 * 1024 * 1024, ttlMs: 30 * 60_000 };
const INPUT_LIMIT = { limitInputPixels: 25_000_000 };

/** Only event covers and organisation logos can be turned into wallet images. */
export function isWalletImageKey(key: string): boolean {
  return WALLET_IMAGE_KEY.test(key) && isPublicDerivativeKey(key);
}

/** The storage key inside a stored upload URL ("/api/uploads/<key>"), whatever origin it was saved under. */
export function storageKeyFromUploadUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(?:https?:\/\/[^/?#\\@]+)?\/api\/uploads\/([A-Za-z0-9_./-]+)$/i.exec(value.trim());
  const key = match?.[1] ?? null;
  return key && !key.includes("..") && isWalletImageKey(key) ? key : null;
}

async function source(key: string | null): Promise<Buffer | null> {
  if (!key || !isWalletImageKey(key)) return null;
  try {
    const asset = await downloadFile(key);
    return asset ? Buffer.from(asset.body) : null;
  } catch {
    return null;
  }
}

async function cached(name: string, parts: unknown, render: () => Promise<Buffer>): Promise<Buffer> {
  const key = renderCacheKey(parts);
  const hit = readRenderCache(name, key);
  if (hit) return hit;
  const body = await withHeavyImageSlot(render);
  writeRenderCache(name, key, body, IMAGE_CACHE);
  return body;
}

/** A PNG rendition for Google Wallet's image fetcher; null when the key is not an allowed image. */
export async function walletImagePng(key: string, variant: WalletImageVariant): Promise<Buffer | null> {
  if (!isWalletImageKey(key)) return null;
  const hit = readRenderCache("wallet-image", renderCacheKey({ key, variant }));
  if (hit) return hit;
  // Download outside the shared image slot; only the resize holds it.
  const input = await source(key);
  if (!input) return null;
  return cached("wallet-image", { key, variant }, () =>
    variant === "hero"
      ? sharp(input, INPUT_LIMIT).resize(1032, 336, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer()
      : sharp(input, INPUT_LIMIT).resize(660, 660, { fit: "contain", background: { r: 255, g: 255, b: 255, alpha: 1 } }).flatten({ background: "#ffffff" }).png({ compressionLevel: 9 }).toBuffer(),
  );
}

/** "/api/wallet/images/<variant>/<key with .png>": public, immutable. */
export function walletImagePath(key: string, variant: WalletImageVariant): string {
  return `/api/wallet/images/${variant}/${key.replace(/\.webp$/i, ".png")}`;
}

/** The storage key from the path segments after /api/wallet/images/<variant>/. */
export function walletImageKeyFromSegments(segments: string[]): string | null {
  const joined = segments.join("/");
  if (!/\.png$/i.test(joined)) return null;
  const key = joined.replace(/\.png$/i, ".webp");
  return isWalletImageKey(key) ? key : null;
}

/** Absolute https image URLs for Google, or nulls when the instance has no public https address. */
export function googlePassImages(content: Pick<WalletPassContent, "coverKey" | "logoKey">): GooglePassImages {
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") ?? "";
  if (!/^https:\/\//i.test(base)) return { logoUrl: null, heroUrl: null };
  return {
    logoUrl: content.logoKey && isWalletImageKey(content.logoKey) ? `${base}${walletImagePath(content.logoKey, "logo")}` : null,
    heroUrl: content.coverKey && isWalletImageKey(content.coverKey) ? `${base}${walletImagePath(content.coverKey, "hero")}` : null,
  };
}

function solidSquare(size: number, color: string): Promise<Buffer> {
  return sharp({ create: { width: size, height: size, channels: 4, background: color } }).png().toBuffer();
}

/** icon, logo and strip images for an Apple pass, at 1x, 2x and 3x as Apple asks. */
export async function applePassImages(content: Pick<WalletPassContent, "accentColor" | "coverKey" | "logoKey">): Promise<ApplePassImages> {
  const { background } = passColors(content.accentColor);
  const parts = { background, logo: content.logoKey, cover: content.coverKey };
  // The render cache holds one Buffer per key, so the files are packed as JSON.
  // Upload keys are immutable (a new upload gets a new key).
  let packed = readRenderCache("wallet-apple-images", renderCacheKey(parts));
  if (!packed) {
    const [logo, cover] = await Promise.all([source(content.logoKey), source(content.coverKey)]);
    packed = await cached("wallet-apple-images", parts, async () => {
      const images: Record<string, string> = {};
      for (const [suffix, scale] of [["", 1], ["@2x", 2], ["@3x", 3]] as const) {
        const icon = logo
          ? await sharp(logo, INPUT_LIMIT).resize(29 * scale, 29 * scale, { fit: "contain", background: "#ffffff" }).flatten({ background: "#ffffff" }).png().toBuffer()
          : await solidSquare(29 * scale, background);
        images[`icon${suffix}.png`] = icon.toString("base64");
        if (logo) images[`logo${suffix}.png`] = (await sharp(logo, INPUT_LIMIT).resize(160 * scale, 50 * scale, { fit: "inside" }).png().toBuffer()).toString("base64");
        if (cover) images[`strip${suffix}.png`] = (await sharp(cover, INPUT_LIMIT).resize(375 * scale, 98 * scale, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer()).toString("base64");
      }
      return Buffer.from(JSON.stringify(images), "utf8");
    });
  }
  const files = JSON.parse(packed.toString("utf8")) as Record<string, string>;
  return Object.fromEntries(Object.entries(files).map(([name, data]) => [name, Buffer.from(data, "base64")]));
}
