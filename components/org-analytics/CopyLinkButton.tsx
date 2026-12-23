"use client";

import { Link2 } from "lucide-react";
import { useToast } from "@/components/feedback/ToastProvider";
import { buttonClasses } from "@/components/ui/button";

/** Copies the page address, which holds every filter, so a colleague sees the same numbers. */
export function CopyLinkButton() {
  const { showToast } = useToast();
  async function copy() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showToast("Link copied", "success");
    } catch {
      showToast("Could not copy", "error");
    }
  }
  return (
    <button type="button" onClick={() => void copy()} className={buttonClasses({ variant: "secondary", size: "sm" })}>
      <Link2 aria-hidden className="size-4" /> Copy link
    </button>
  );
}
