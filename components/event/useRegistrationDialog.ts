"use client";

import { useState } from "react";

/**
 * Open state of the event registration dialog, and whether it shows the
 * waitlist variant ("Join the waitlist for …", "This event is full.").
 *
 * The variant is fixed when the dialog opens. Saving a registration refreshes
 * the page (`router.refresh()`), so a guest who takes the last place would
 * otherwise see the dialog turn into the waitlist one above their "Check your
 * email." confirmation, which reads as if they had been waitlisted. Opening the
 * dialog again picks up the event's current state.
 */
export function useRegistrationDialog(full: boolean) {
  const [open, setOpen] = useState(false);
  const [openedFull, setOpenedFull] = useState<boolean | null>(null);
  return {
    open,
    setOpen,
    /** The variant to render: the event's state when the dialog was opened. */
    full: openedFull ?? full,
    openDialog() {
      setOpenedFull(full);
      setOpen(true);
    },
  };
}
