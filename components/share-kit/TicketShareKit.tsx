"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ShareKitPanel } from "./ShareKitPanel";

/*
 * "Share that you're going" on a guest's ticket page (docs/FEATURES.md,
 * "Share kits"): an event image without the QR code or, unless the guest
 * asks, their name, plus post text and a link to the public event page. The
 * link says only that a guest shared it, never which one.
 */
export function TicketShareKit({ imagePath, eventTitle, postText, link, guestName }: { imagePath: string; eventTitle: string; postText: string; link: string; guestName: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby="ticket-share-title" className="flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5" data-testid="ticket-share-kit">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="ticket-share-title" className="flex items-center gap-2 text-title text-ink">
            <Share2 aria-hidden className="size-[18px]" />
            Share that you&apos;re going
          </h2>
          <p className="text-caption text-ink-muted">An image and a post for your socials. Your ticket stays private.</p>
        </div>
        <Button variant="quiet" size="sm" aria-expanded={open} aria-controls="ticket-share-panel" onClick={() => setOpen((value) => !value)} endIcon={open ? <ChevronUp /> : <ChevronDown />}>
          {open ? "Hide" : "Show"}
        </Button>
      </div>
      <div id="ticket-share-panel" hidden={!open}>
        {open ? <ShareKitPanel imagePath={imagePath} imageAlt={`“I’m going to ${eventTitle}” image`} postText={postText} link={link} nameOption={guestName ? { name: guestName } : null} /> : null}
      </div>
    </section>
  );
}
