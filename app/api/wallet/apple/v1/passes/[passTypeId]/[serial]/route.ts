import { latestWalletPass } from "@/lib/wallet/webService";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * PassKit web service (docs/WALLET_PASSES.md, "Live updates"): the latest
 * version of a pass, or 304 when it hasn't changed since If-Modified-Since.
 * The pass's authentication token is the credential.
 */
export async function GET(request: Request, context: RouteContext<"/api/wallet/apple/v1/passes/[passTypeId]/[serial]">) {
  return latestWalletPass(request, await context.params);
}
