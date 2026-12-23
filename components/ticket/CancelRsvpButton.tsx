"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Callout } from "@/components/ui/display";
import { cancelRsvp } from "@/app/actions/rsvp-cancel";
import { familyCancelConfirmation } from "@/components/attendees/familyText";

export function CancelRsvpButton(props: {
  checkInToken: string;
  eventPageHref: string;
  /**
   * A parent's ticket: the children registered with them (docs/FEATURES.md,
   * "Registering children"). Cancelling it cancels theirs too, so the
   * confirmation names them and the request confirms it.
   */
  childNames?: string[];
  /** Keeps a containing event page in sync when this tab removes its RSVP. */
  onCancelled?: () => void;
}) {
  const { checkInToken, eventPageHref, onCancelled } = props;
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Children named on the page, or by the server when the page was out of date (HAS_CHILDREN).
  const [childNames, setChildNames] = useState<string[]>(props.childNames ?? []);
  const [serverFamilyNotice, setServerFamilyNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const family = childNames.length > 0 || serverFamilyNotice != null;

  function handleCancel() {
    setError(null);
    startTransition(async () => {
      const res = await cancelRsvp({ checkInToken, ...(family ? { withChildren: true } : {}) });
      if (!res.ok) {
        if (res.code === "HAS_CHILDREN" && !family) {
          // Children were added since this page loaded: say so and ask again.
          setServerFamilyNotice(res.error);
          return;
        }
        setError(res.error);
        return;
      }
      // Clear the local storage ticket token
      try {
        const keys = Object.keys(localStorage);
        for (const key of keys) {
          if (key.startsWith("yuyu:rsvp:")) {
            try {
              const val = localStorage.getItem(key);
              const parsed = val ? (JSON.parse(val) as { ticketToken?: string }) : null;
              if (parsed?.ticketToken === checkInToken) {
                localStorage.removeItem(key);
              }
            } catch {
              // ignore parse errors
            }
          }
        }
      } catch {
        // localStorage not available
      }
      setOpen(false);
      onCancelled?.();
      router.push(eventPageHref);
      router.refresh();
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex min-h-10 items-center self-center text-sm font-semibold text-ink-secondary underline underline-offset-4 hover:text-danger-fg"
      >
        Can&apos;t make it? Cancel registration
      </button>

      <ConfirmDialog
        open={open}
        title={family ? "Cancel your family's registration?" : "Cancel your registration?"}
        message={
          family
            ? `${serverFamilyNotice ?? familyCancelConfirmation(childNames)} Your places will be given to the next people on the waitlist (if any). This cannot be undone. To cancel only one child, use that child's own ticket.`
            : "Your RSVP will be removed and your spot will be given to the next person on the waitlist (if any). This cannot be undone."
        }
        cancelLabel="Keep registration"
        confirmLabel={pending ? "Cancelling…" : family ? "Yes, cancel everyone" : "Yes, cancel"}
        loading={pending}
        onConfirm={handleCancel}
        onCancel={() => {
          setOpen(false);
          setChildNames(props.childNames ?? []);
          setServerFamilyNotice(null);
        }}
      >
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      </ConfirmDialog>
    </>
  );
}
