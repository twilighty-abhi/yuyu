import { acceptWalletLog } from "@/lib/wallet/webService";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** PassKit web service (docs/WALLET_PASSES.md): Wallet's error reports, read and discarded. */
export async function POST(request: Request) {
  return acceptWalletLog(request);
}
