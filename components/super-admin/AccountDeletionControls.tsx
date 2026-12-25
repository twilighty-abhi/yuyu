"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { cancelSupportAccountDeletion, startSupportAccountDeletion } from "@/app/actions/account-deletion";

/**
 * Super admin: start an account deletion on a support request, or cancel a
 * pending one before it runs (docs/ACCOUNT_DELETION.md). Both are audited
 * with the super admin as actor; the person is emailed a Keep my account link.
 */
export function AccountDeletionControls({ userId, pending }: { userId: string; pending: boolean }) {
  const router = useRouter();
  const [busy, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const run = (action: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) =>
    startTransition(async () => {
      setMessage(null);
      let result;
      try { result = await action(); }
      catch { setMessage({ tone: "danger", text: "Could not complete that. Try again." }); return; }
      if (!result.ok) { setMessage({ tone: "danger", text: result.error }); return; }
      setMessage({ tone: "success", text: done });
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-3">
      {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}
      {pending ? (
        <Button variant="secondary" className="self-start" disabled={busy} onClick={() => run(() => cancelSupportAccountDeletion({ userId }), "The deletion was cancelled. The person can sign in again.")}>
          Cancel deletion
        </Button>
      ) : (
        <Button variant="danger" className="self-start" disabled={busy} onClick={() => setConfirming(true)}>
          Start deletion
        </Button>
      )}
      <ConfirmationDialog
        open={confirming}
        title="Start deleting this account?"
        message="Use this only for a support request from the account holder. They are signed out everywhere at once and emailed a Keep my account link; the account is deleted in 7 days."
        confirmLabel="Start deletion"
        loading={busy}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          run(() => startSupportAccountDeletion({ userId }), "Deletion started. The person has 7 days to keep their account.");
        }}
      />
    </div>
  );
}
