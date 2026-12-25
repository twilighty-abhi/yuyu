import { HeavyImageBusyError } from "@/lib/imageWork";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { walletImageKeyFromSegments, walletImagePng, type WalletImageVariant } from "@/lib/wallet/images";

export const runtime = "nodejs";

const missingHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/**
 * PNG renditions of event covers and organisation logos for Google Wallet,
 * which fetches pass images itself and doesn't take WebP
 * (docs/WALLET_PASSES.md). The sources are the same public derivatives
 * /api/uploads serves, and each upload has its own key, so responses are
 * public and immutable. Nothing else in storage can be reached here.
 */
export async function GET(request: Request, context: RouteContext<"/api/wallet/images/[variant]/[...key]">) {
  const { variant, key } = await context.params;
  const storageKey = variant === "hero" || variant === "logo" ? walletImageKeyFromSegments(key) : null;
  if (!storageKey) return new Response("Not Found", { status: 404, headers: missingHeaders });
  if (!(await checkRateLimitById("walletImage", `ip:${getClientIpFromHeaders(request.headers)}`))) {
    return new Response("Too many requests", { status: 429, headers: { ...missingHeaders, "Retry-After": "60" } });
  }
  try {
    const png = await walletImagePng(storageKey, variant as WalletImageVariant);
    if (!png) return new Response("Not Found", { status: 404, headers: missingHeaders });
    return new Response(new Uint8Array(png), {
      headers: {
        "Content-Type": "image/png",
        "Content-Disposition": "inline",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch (error) {
    if (error instanceof HeavyImageBusyError) return new Response("Busy", { status: 503, headers: { ...missingHeaders, "Retry-After": "30" } });
    console.error("[wallet images] Failed to render a wallet image.");
    return new Response("Internal Server Error", { status: 500, headers: missingHeaders });
  }
}
