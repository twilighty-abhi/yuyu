import { ticketWalletContent } from "@/lib/wallet/source";
import { walletPassResponse } from "@/lib/wallet/respond";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * A confirmed ticket as an Apple Wallet pass (`apple`, a signed .pkpass) or a
 * "Save to Google Wallet" redirect (`google`), docs/WALLET_PASSES.md. The
 * ticket token in the path is the only credential, as for the ticket page;
 * every refusal is the same 404.
 */
export async function GET(request: Request, context: RouteContext<"/api/ticket/[token]/wallet/[provider]">) {
  const { token, provider } = await context.params;
  return walletPassResponse(request, provider, () => ticketWalletContent(token.trim()));
}
