"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveShareKitSettings } from "@/app/actions/shareKits";
import { ShareKitPanel } from "@/components/share-kit/ShareKitPanel";
import { useToast } from "@/components/feedback/ToastProvider";
import { Radio, RadioGroup, SwitchRow } from "@/components/ui/choice";
import { Callout } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogHeader } from "@/components/ui/dialog";
import {
  SHARE_KIT_BACKGROUND_LABELS,
  SHARE_KIT_BACKGROUNDS,
  shareKitImageBase,
  shareKitLink,
  sharePostText,
  type ShareKitBackground,
  type ShareKitKind,
} from "@/lib/shareKits";

/*
 * Share kits in Event page → Page & programme (docs/FEATURES.md, "Share
 * kits"): the event's kit settings, and the Share kit dialog on each speaker
 * and sponsor row.
 */

/** Serialisable facts for the kits, computed on the server (EventPagePanel). */
export type ShareKitContext = {
  enabled: boolean;
  background: ShareKitBackground;
  /** Why kits cannot be served for this event right now, or null when they can. */
  unavailableReason: string | null;
  origin: string;
  orgSlug: string;
  eventSlug: string;
  eventTitle: string;
  dateLine: string;
  hasCover: boolean;
  /** Each speaker's first published session title. */
  speakerSessions: Record<string, string>;
  /** False for a walk-in-only grouped event, so post text offers no sign-up. */
  takesRegistration: boolean;
};

export function ShareKitSettings({ organisationSlug, eventId, context }: { organisationSlug: string; eventId: string; context: ShareKitContext }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(context.enabled);
  const [background, setBackground] = useState<ShareKitBackground>(context.background);

  const save = (next: { enabled: boolean; background: ShareKitBackground }) => {
    const previous = { enabled, background };
    setEnabled(next.enabled);
    setBackground(next.background);
    startTransition(async () => {
      const result = await saveShareKitSettings({ organisationSlug, eventId, ...next });
      if (result.ok) {
        showToast("Share kits saved", "success", null, 2500);
        router.refresh();
      } else {
        setEnabled(previous.enabled);
        setBackground(previous.background);
        showToast(result.error, "error");
      }
    });
  };

  return (
    <section aria-labelledby="event-page-share-kits-title" className="flex flex-col gap-4 rounded-2xl border border-line bg-canvas p-5" data-testid="share-kit-settings">
      <div>
        <h2 id="event-page-share-kits-title" className="text-h4 text-ink">Share kits</h2>
        <p className="mt-0.5 text-body-ui text-ink-muted">
          Ready-made images, post text and a tracked link for each published speaker and sponsor, and an &ldquo;I&rsquo;m going&rdquo; image for guests on their ticket. Open <strong>Share kit</strong> on a speaker or sponsor below.
        </p>
      </div>
      <SwitchRow
        label="Offer share kits"
        description="Off by default. While off, the images don't work and guests don't see the share option on their ticket."
        checked={enabled}
        disabled={pending}
        onCheckedChange={(checked) => save({ enabled: checked, background })}
      />
      <fieldset className="flex flex-col gap-2" disabled={pending || !enabled}>
        <legend className="mb-1 text-label text-ink">Background</legend>
        <RadioGroup value={background} onValueChange={(value) => save({ enabled, background: value as ShareKitBackground })} aria-label="Share kit background" className="grid gap-2.5 sm:grid-cols-2">
          {SHARE_KIT_BACKGROUNDS.map((value) => (
            <Radio
              key={value}
              value={value}
              disabled={pending || !enabled}
              label={SHARE_KIT_BACKGROUND_LABELS[value].label}
              description={value === "cover" && !context.hasCover ? "This event has no cover image yet, so kits use ink." : SHARE_KIT_BACKGROUND_LABELS[value].hint}
            />
          ))}
        </RadioGroup>
      </fieldset>
      {context.unavailableReason && enabled ? <Callout tone="info">{context.unavailableReason}</Callout> : null}
    </section>
  );
}

export type ShareKitTarget = { kind: ShareKitKind; id: string; name: string; visibility: string };

export function ShareKitDialog({ target, context, onClose }: { target: ShareKitTarget | null; context: ShareKitContext; onClose: () => void }) {
  const reason = !target
    ? null
    : !context.enabled
      ? "Share kits are turned off for this event. Turn on Offer share kits above."
      : context.unavailableReason ?? (target.visibility !== "PUBLISHED" ? `Publish this ${target.kind} to share their kit. Drafts and hidden ${target.kind}s have none.` : null);
  const link = target ? shareKitLink(context.origin, context.orgSlug, context.eventSlug, target.kind, target.id) : "";
  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="md">
        <DialogHeader
          title={target ? `Share kit: ${target.name}` : "Share kit"}
          description={target?.kind === "sponsor" ? "Send these to the sponsor so they can tell their followers." : "Send these to the speaker so they can tell their followers."}
        />
        <DialogBody className="pb-6">
          {target && reason ? (
            <Callout tone="info">{reason}</Callout>
          ) : target ? (
            <>
              <ShareKitPanel
                imagePath={shareKitImageBase(target.kind, target.id)}
                imageAlt={target.kind === "speaker" ? `“I’m speaking at ${context.eventTitle}” image for ${target.name}` : `“Proud partner of ${context.eventTitle}” image for ${target.name}`}
                postText={sharePostText({ kind: target.kind, eventTitle: context.eventTitle, dateLine: context.dateLine, link, sessionTitle: target.kind === "speaker" ? context.speakerSessions[target.id] : null, takesRegistration: context.takesRegistration })}
                link={link}
              />
              {/*
                Email hook (roadmap 4.5 and 6.2): once speakers and sponsors have a
                private email address, pass it to shareKitEmailRecipient() and show
                an organiser-pressed "Email kit" button here when it returns one.
              */}
            </>
          ) : null}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
