"use client";

import { useId, useState } from "react";
import { cn } from "@/lib/cn";

/** Longer than this (or with more than two line breaks), the description starts folded. */
const FOLD_AFTER_CHARACTERS = 180;

/**
 * The group's description on its public page, kept short so the
 * registration form starts above the fold: the first lines, then **More**.
 * Folded text stays in the page (clamped, not removed), so search engines
 * and find-in-page still see it.
 */
export function GroupDescription({ text }: { text: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const foldable = text.length > FOLD_AFTER_CHARACTERS || text.split("\n").length > 3;
  return (
    <div className="flex flex-col items-start gap-1">
      <p id={id} className={cn("whitespace-pre-line break-words text-body-ui text-ink-secondary", foldable && !open && "line-clamp-2")}>
        {text}
      </p>
      {foldable ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
          className="text-sm font-semibold text-ink underline underline-offset-4 hover:text-accent-text"
        >
          {open ? "Less" : "More"}
        </button>
      ) : null}
    </div>
  );
}
