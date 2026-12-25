import { listUpdatedWalletSerials } from "@/lib/wallet/webService";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * PassKit web service (docs/WALLET_PASSES.md, "Live updates"): which of the
 * device's passes changed since its last update tag. Apple sends no
 * credential here, so the answer holds serial numbers and a tag only.
 */
export async function GET(request: Request, context: RouteContext<"/api/wallet/apple/v1/devices/[deviceId]/registrations/[passTypeId]">) {
  return listUpdatedWalletSerials(request, await context.params);
}
