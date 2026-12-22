import "server-only";

import sharp from "sharp";
import { downloadFile } from "@/lib/storage";

/**
 * The instance logo as PNG, for email clients and next/og share images,
 * which can't show the stored WebP derivative. The source is always the
 * re-encoded, metadata-free derivative made at upload, so this only changes
 * the format. Each process keeps the last few conversions.
 */
const LOGO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CACHE_LIMIT = 4;
const STATE_KEY = Symbol.for("yuyu.instanceLogoPng");

export type InstanceLogoPng = { body: Buffer; width: number; height: number };

function cache(): Map<string, InstanceLogoPng> {
  const store = globalThis as typeof globalThis & { [STATE_KEY]?: Map<string, InstanceLogoPng> };
  store[STATE_KEY] ??= new Map();
  return store[STATE_KEY]!;
}

/** True for the id part of an instance logo key (lower-case UUID v4). */
export function isInstanceLogoId(value: string) {
  return LOGO_ID.test(value);
}

/** The PNG for a logo id, or null when there is no such logo. Throws only on storage errors. */
export async function loadInstanceLogoPng(id: string): Promise<InstanceLogoPng | null> {
  if (!isInstanceLogoId(id)) return null;
  const cached = cache().get(id);
  if (cached) return cached;
  const asset = await downloadFile(`instance/instance-logos/${id}.webp`);
  if (!asset) return null;
  const { data, info } = await sharp(Buffer.from(asset.body), { limitInputPixels: 25_000_000 })
    .png({ compressionLevel: 9 })
    .toBuffer({ resolveWithObject: true });
  const png = { body: data, width: info.width, height: info.height };
  const entries = cache();
  if (entries.size >= CACHE_LIMIT) entries.delete(entries.keys().next().value!);
  entries.set(id, png);
  return png;
}

/** The id inside a logo path such as `/api/instance-logo/<id>.png`. */
export function instanceLogoIdFromPngPath(pngPath: string): string | null {
  const match = /^\/api\/instance-logo\/([0-9a-f-]+)\.png$/.exec(pngPath);
  return match && isInstanceLogoId(match[1]!) ? match[1]! : null;
}
