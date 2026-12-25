import { groupPassWalletContent } from "@/lib/wallet/source";
import { walletPassResponse } from "@/lib/wallet/respond";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * An event-group pass (docs/EVENT_GROUPS.md) as an Apple or Google Wallet
 * pass (docs/WALLET_PASSES.md). The view token in the path is the only
 * credential, as for /pass/{viewToken}; the pass holds the scan code, never
 * the view or manage token. Every refusal is the same 404.
 */
export async function GET(request: Request, context: RouteContext<"/api/pass/[viewToken]/wallet/[provider]">) {
  const { viewToken, provider } = await context.params;
  return walletPassResponse(request, provider, () => groupPassWalletContent(viewToken));
}
