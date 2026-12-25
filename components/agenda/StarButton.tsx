"use client";

import { Star } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * The agenda star (docs/FEATURES.md, "Personal agenda"): a toggle button with
 * `aria-pressed`, labelled with the session's title so a screen reader hears
 * "Star Opening keynote" or "Unstar Opening keynote".
 */
export function StarButton({
  starred,
  sessionTitle,
  onToggle,
  disabled,
  size = "md",
  showLabel = false,
  className,
}: {
  starred: boolean;
  sessionTitle: string;
  onToggle: () => void;
  disabled?: boolean;
  size?: "sm" | "md";
  /** Show "Star" / "Starred" next to the icon (session page); icon only otherwise. */
  showLabel?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={starred}
      aria-label={`${starred ? "Unstar" : "Star"} ${sessionTitle}`}
      title={starred ? "Remove from your agenda" : "Add to your agenda"}
      onClick={onToggle}
      disabled={disabled}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60",
        size === "sm" ? "size-9" : showLabel ? "min-h-10 border border-line-strong bg-canvas px-3.5 text-sm hover:bg-subtle" : "size-10",
        !showLabel && "hover:bg-canvas/70",
        starred ? "text-accent-text" : "text-ink-muted hover:text-ink",
        className,
      )}
    >
      <Star aria-hidden className={cn(size === "sm" ? "size-[18px]" : "size-5", starred && "fill-current")} />
      {showLabel ? <span aria-hidden>{starred ? "Starred" : "Star"}</span> : null}
    </button>
  );
}
