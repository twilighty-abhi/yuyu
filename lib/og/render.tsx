import "server-only";

import { headers } from "next/headers";
import { ImageResponse } from "next/og";
import { getInstanceBranding } from "@/lib/instanceBrandingSettings";
import { readRenderCache, renderCacheKey, writeRenderCache } from "@/lib/imageWork";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { SHARE_CARD_SIZE, ShareCard } from "@/lib/og/shareCard";

/** A PNG share card is 30-80 KB; many events can be shared at once. */
const SHARE_CARD_CACHE = { maxEntries: 200, maxBytes: 16 * 1024 * 1024, ttlMs: 10 * 60_000 };

function png(body: Buffer) {
  return new Response(new Uint8Array(body), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=300" } });
}

/**
 * The share card image for an event link. Rendering (satori + resvg) costs a
 * few hundred milliseconds of CPU, so a card is rendered once per process for
 * the same title, details and branding, and only renders that miss this cache
 * count against the per-IP `ogImage` limit. Hidden events all share the one
 * generic card, so the cache never reveals anything about them.
 */
export async function shareCardResponse(card: { title: string; detail: string; showRegister: boolean }): Promise<Response> {
  const branding = await getInstanceBranding();
  const key = renderCacheKey({ card, branding: { name: branding.name, custom: branding.custom, logo: branding.logo?.pngPath ?? null } });
  const cached = readRenderCache("share-card", key);
  if (cached) return png(cached);
  if (!(await checkRateLimitById("ogImage", `ip:${getClientIpFromHeaders(await headers())}`))) {
    return new Response(null, { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } });
  }
  const image = new ImageResponse(await ShareCard(card), SHARE_CARD_SIZE);
  const body = Buffer.from(await image.arrayBuffer());
  writeRenderCache("share-card", key, body, SHARE_CARD_CACHE);
  return png(body);
}
