import { registerWalletDevice, unregisterWalletDevice } from "@/lib/wallet/webService";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * PassKit web service (docs/WALLET_PASSES.md, "Live updates"): an Apple
 * device registers for, or stops, update pushes for one pass. The pass's
 * authentication token (`Authorization: ApplePass …`) is the credential.
 */
export async function POST(request: Request, context: RouteContext<"/api/wallet/apple/v1/devices/[deviceId]/registrations/[passTypeId]/[serial]">) {
  return registerWalletDevice(request, await context.params);
}

export async function DELETE(request: Request, context: RouteContext<"/api/wallet/apple/v1/devices/[deviceId]/registrations/[passTypeId]/[serial]">) {
  return unregisterWalletDevice(request, await context.params);
}
