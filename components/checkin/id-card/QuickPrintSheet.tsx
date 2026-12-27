"use client";

import { useEffect, useRef, useState } from "react";
import { PenLine, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { BadgeCanvas } from "./BadgeCanvas";
import { printCard } from "./printCards";
import { safeLogoUrl, type IdCardAttendee, useIdCardSettings } from "./shared";
import { useSharedDesignSave } from "./SharedDesignControls";
import type { SharedBadgeDesign } from "@/lib/badgeDesign";

/**
 * The desk's everyday screen after a check-in: this person's real badge and
 * one big Print button (Enter prints). Design changes live one click away.
 */
export function QuickPrintSheet({
  eventId,
  eventTitle,
  organisationSlug,
  organisationName,
  organisationLogoUrl,
  sharedDesign,
  canSaveSharedDesign,
  attendee,
  onEditDesign,
  onClose,
}: {
  eventId: string;
  eventTitle: string;
  organisationSlug: string;
  organisationName: string;
  sharedDesign: SharedBadgeDesign | null;
  canSaveSharedDesign: boolean;
  organisationLogoUrl: string | null;
  attendee: IdCardAttendee;
  onEditDesign: () => void;
  onClose: () => void;
}) {
  const store = useIdCardSettings({ eventId, eventTitle, organisationName, sharedDesign, canSaveSharedDesign });
  const { settings } = store;
  const sharing = useSharedDesignSave(store, { organisationSlug, eventId });
  const [state, setState] = useState<"idle" | "printing" | "sent" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const printButton = useRef<HTMLButtonElement>(null);
  const logoUrl = settings.showLogo ? safeLogoUrl(organisationLogoUrl) : null;
  // Fit the card into roughly 300 × 300 px whatever the stock.
  const pxPerMm = Math.min(300 / settings.widthMm, 300 / settings.heightMm);

  useEffect(() => {
    printButton.current?.focus();
  }, []);

  const print = async () => {
    setState("printing");
    setError(null);
    try {
      const ok = await printCard({ settings, attendee, organisationLogoUrl });
      if (ok) setState("sent");
      else {
        setState("error");
        setError("The print window was blocked. Allow pop-ups for this site and try again.");
      }
    } catch {
      setState("error");
      setError("Could not prepare the badge. Please try again.");
    }
  };

  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center sm:gap-6 sm:p-6">
        <figure className="flex shrink-0 justify-center rounded-xl bg-subtle p-4 sm:w-[340px]">
          <BadgeCanvas settings={settings} attendee={attendee} logoUrl={logoUrl} pxPerMm={pxPerMm} />
          <figcaption className="sr-only">Badge preview for {attendee.displayName}</figcaption>
        </figure>
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <div>
            <p className="text-overline text-ink-muted">Badge for</p>
            <h2 id="id-card-designer-title" className="text-h3 text-ink [overflow-wrap:anywhere]">{attendee.displayName}</h2>
            <p className="mt-1 text-caption text-ink-muted">
              {settings.widthMm} × {settings.heightMm} mm · print at 100% (actual size)
            </p>
            {settings.stock === "preprinted" ? (
              <p className="mt-1 text-caption font-semibold text-ink">Load a pre-printed card first. Only the details print.</p>
            ) : null}
          </div>
          {store.status === "changed" ? (
            <p className="text-caption text-ink-muted">This desk prints its own design changes, not the event&apos;s shared design.</p>
          ) : null}
          {store.offerSave ? (
            <p className="flex flex-wrap items-center gap-x-2 text-caption text-ink-muted">
              This badge design is only on this device.
              <Button size="sm" variant="quiet" disabled={sharing.saving} onClick={() => void sharing.save()}>Save for all desks</Button>
            </p>
          ) : null}
          {sharing.conflict ? (
            <Callout tone="warning" role="alert" action={<Button size="sm" variant="secondary" onClick={sharing.takeTheirs}>Use it</Button>}>
              Someone else saved a shared badge design for this event first.
            </Callout>
          ) : null}
          {sharing.message ? <Callout tone={sharing.message.tone} role={sharing.message.tone === "danger" ? "alert" : "status"}>{sharing.message.text}</Callout> : null}
          {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
          {state === "sent" ? <Callout tone="success" role="status">Sent to the print window. Print again if it didn&apos;t come out.</Callout> : null}
          <div className="flex flex-col gap-2">
            <Button ref={printButton} variant="primary" size="lg" startIcon={<Printer />} disabled={state === "printing"} onClick={print} className="w-full justify-center">
              {state === "printing" ? "Preparing…" : state === "sent" ? "Print again" : "Print badge"}
            </Button>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={onClose} className="flex-1 justify-center">
                {state === "sent" ? "Done" : "Skip"}
              </Button>
              <Button variant="quiet" startIcon={<PenLine />} onClick={onEditDesign} className="flex-1 justify-center">
                Edit design
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
