import { Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { WalletAvailability } from "@/lib/wallet/settings";

/**
 * "Add to Apple Wallet" and "Save to Google Wallet" for a confirmed ticket or
 * an event-group pass (docs/WALLET_PASSES.md). Shown only for the providers a
 * super-admin has set up; the links go to Yuyu's own wallet routes, which
 * check the ticket again before making a pass.
 */
export function WalletPassButtons({ basePath, availability, label }: { basePath: string; availability: WalletAvailability; label: string }) {
  if (!availability.apple && !availability.google) return null;
  return (
    <div className="grid grid-cols-1 gap-3" role="group" aria-label="Add to a phone wallet">
      {availability.apple ? (
        <Button asChild variant="secondary" size="lg" fullWidth>
          <a href={`${basePath}/wallet/apple`} rel="nofollow" aria-label={`Add ${label} to Apple Wallet`} data-testid="wallet-apple">
            <Wallet aria-hidden className="size-[18px]" />
            Add to Apple Wallet
          </a>
        </Button>
      ) : null}
      {availability.google ? (
        <Button asChild variant="secondary" size="lg" fullWidth>
          <a href={`${basePath}/wallet/google`} rel="nofollow noreferrer" aria-label={`Save ${label} to Google Wallet`} data-testid="wallet-google">
            <Wallet aria-hidden className="size-[18px]" />
            Save to Google Wallet
          </a>
        </Button>
      ) : null}
    </div>
  );
}
