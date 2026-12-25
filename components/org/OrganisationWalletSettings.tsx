"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { SwitchRow } from "@/components/ui/choice";
import { useToast } from "@/components/feedback/ToastProvider";
import { setOrganisationWalletPassesAction } from "@/app/actions/organisation-wallet";

/**
 * Organisation settings → Wallet passes (docs/WALLET_PASSES.md). Off until an
 * owner or admin turns it on; the server re-checks the role.
 */
export function OrganisationWalletSettings({ organisationSlug, enabled, instanceReady }: {
  organisationSlug: string;
  enabled: boolean;
  /** Whether the instance holds Apple or Google Wallet credentials. */
  instanceReady: boolean;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [on, setOn] = useState(enabled);
  const [status, setStatus] = useState("");

  const save = (next: boolean) => {
    setOn(next);
    startTransition(async () => {
      const res = await setOrganisationWalletPassesAction({ organisationSlug, enabled: next });
      if (!res.ok) {
        setOn(enabled);
        setStatus(res.error);
        showToast(res.error, "error");
        return;
      }
      const message = next ? "Wallet passes are on." : "Wallet passes are off.";
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <p role="status" aria-live="polite" className="sr-only">{status}</p>
      <SwitchRow
        label="Offer wallet passes"
        description="Confirmed guests can add their ticket to Apple Wallet or Google Wallet from the ticket page and their confirmation email."
        checked={on}
        onCheckedChange={save}
        disabled={pending}
      />
      {!instanceReady ? (
        <p className="text-caption text-ink-muted">
          This Yuyu instance has no wallet credentials yet, so no buttons show until a super admin adds them.
        </p>
      ) : null}
    </div>
  );
}
