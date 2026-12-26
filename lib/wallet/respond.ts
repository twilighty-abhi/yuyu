import "server-only";

import { notFound } from "next/navigation";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { HeavyImageBusyError } from "@/lib/imageWork";
import { logOpsError } from "@/lib/opsAlerts";
import { applePassFilename, buildApplePass } from "@/lib/wallet/apple";
import { buildGoogleSaveJwt, googleSaveUrl } from "@/lib/wallet/google";
import { applePassImages, googlePassImages } from "@/lib/wallet/images";
import { isWalletLiveUpdatesEnabled, loadAppleWallet, loadGoogleWallet, WalletUnavailableError } from "@/lib/wallet/settings";
import { appleWebServiceUrl, issueWalletPassToken, recordIssuedWalletPass } from "@/lib/wallet/live";
import type { WalletPassContent } from "@/lib/wallet/content";

/*
 * The shared answer of the wallet routes (docs/WALLET_PASSES.md):
 * GET /api/ticket/:token/wallet/:provider and
 * GET /api/pass/:viewToken/wallet/:provider. A provider that isn't set up,
 * an unknown token and a ticket without a pass are one plain 404, so a route
 * never tells which of them it was. Nothing here logs the token or the QR.
 *
 * With live updates on, the pass is recorded (lib/wallet/live.ts): an Apple
 * pass gets the web service address and a fresh authentication token (only
 * when the instance has a public https address), and a Google pass gets
 * stable ids so later changes can be patched.
 */

export type WalletProvider = "apple" | "google";

export function walletProvider(value: string): WalletProvider | null {
  return value === "apple" || value === "google" ? value : null;
}

export const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

function unavailable(status: 429 | 503, message: string) {
  return new Response(message, { status, headers: { ...PRIVATE_HEADERS, "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" } });
}

/** The public origin for the Google JWT's `origins` claim, when configured. */
function publicOrigin(): string | null {
  try {
    const base = process.env.NEXT_PUBLIC_BASE_URL?.trim();
    return base ? new URL(base).origin : null;
  } catch {
    return null;
  }
}

export async function walletPassResponse(
  request: Request,
  providerParam: string,
  loadContent: () => Promise<WalletPassContent | null>,
): Promise<Response> {
  const provider = walletProvider(providerParam);
  if (!provider) notFound();
  if (!(await checkRateLimitById("walletPass", `ip:${getClientIpFromHeaders(request.headers)}`))) {
    return unavailable(429, "Too many wallet pass requests. Try again shortly.");
  }
  const content = await loadContent();
  if (!content) notFound();
  try {
    const live = await isWalletLiveUpdatesEnabled();
    if (provider === "apple") {
      const { identity, signer } = await loadAppleWallet();
      const images = await applePassImages(content);
      const url = live ? appleWebServiceUrl() : null;
      const webService = url
        ? { url, authenticationToken: await issueWalletPassToken((await recordIssuedWalletPass(content, "apple")).walletPassId) }
        : null;
      const body = buildApplePass({ content, identity, images, signer, options: { webService } });
      return new Response(new Uint8Array(body), {
        headers: {
          ...PRIVATE_HEADERS,
          "Content-Type": "application/vnd.apple.pkpass",
          "Content-Disposition": `attachment; filename="${applePassFilename(content.title)}"`,
        },
      });
    }
    const identity = await loadGoogleWallet();
    if (live) await recordIssuedWalletPass(content, "google");
    const jwt = await buildGoogleSaveJwt({ content, identity, images: googlePassImages(content), origin: publicOrigin(), options: { live } });
    return new Response(null, { status: 303, headers: { ...PRIVATE_HEADERS, Location: googleSaveUrl(jwt) } });
  } catch (error) {
    if (error instanceof HeavyImageBusyError) return unavailable(503, "The server is busy. Try again shortly.");
    if (error instanceof WalletUnavailableError && error.reason === "not-configured") notFound();
    // Unreadable credentials (a changed MFA_ENCRYPTION_KEY) or a signing
    // failure: the operator needs to know, the guest gets a plain message.
    logOpsError("[wallet] Could not build a wallet pass.", {
      level: "error",
      source: "wallet",
      title: `Could not build a ${provider === "apple" ? "Apple" : "Google"} Wallet pass`,
      context: { provider, reason: error instanceof WalletUnavailableError ? "credentials unreadable" : "build failed" },
    });
    return unavailable(503, "Wallet passes are unavailable right now. Use the QR code on your ticket page.");
  }
}
