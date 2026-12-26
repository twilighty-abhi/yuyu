"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveSpeakerPortalSettings } from "@/app/actions/speaker-portal";
import { useToast } from "@/components/feedback/ToastProvider";
import { SwitchRow } from "@/components/ui/choice";

/**
 * Event page · Speakers settings (docs/SPEAKER_PORTAL.md): whether speakers'
 * profile changes go live at once (off by default: they wait for approval)
 * and whether a speaker who confirms a session gets a ticket outside
 * capacity (on by default; nothing happens until a speaker is invited).
 */
export function SpeakerPortalSettingsCard({ organisationSlug, eventId, settings }: { organisationSlug: string; eventId: string; settings: { editsLive: boolean; tickets: boolean } }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [editsLive, setEditsLive] = useState(settings.editsLive);
  const [tickets, setTickets] = useState(settings.tickets);

  const save = (next: { editsLive: boolean; tickets: boolean }) => {
    const previous = { editsLive, tickets };
    setEditsLive(next.editsLive);
    setTickets(next.tickets);
    startTransition(async () => {
      const result = await saveSpeakerPortalSettings({ organisationSlug, eventId, ...next });
      if (result.ok) {
        showToast("Speaker portal settings saved", "success", null, 2500);
        router.refresh();
      } else {
        setEditsLive(previous.editsLive);
        setTickets(previous.tickets);
        showToast(result.error, "error");
      }
    });
  };

  return (
    <section aria-labelledby="speaker-portal-settings-title" className="flex flex-col gap-4 rounded-2xl border border-line bg-canvas p-5" data-testid="speaker-portal-settings">
      <div>
        <h2 id="speaker-portal-settings-title" className="text-h4 text-ink">Speaker portal settings</h2>
        <p className="mt-0.5 text-body-ui text-ink-muted">These apply to every speaker on this event.</p>
      </div>
      <SwitchRow
        label="Publish speakers' profile changes at once"
        description="Off by default: changes a speaker sends wait for your approval below. Slides always stay off the session page until you show them."
        checked={editsLive}
        disabled={pending}
        onCheckedChange={(checked) => save({ editsLive: checked, tickets })}
      />
      <SwitchRow
        label="Give confirmed speakers a ticket"
        description="On by default: when a speaker confirms a session, they get a ticket by email that does not take a guest place, like crew."
        checked={tickets}
        disabled={pending}
        onCheckedChange={(checked) => save({ editsLive, tickets: checked })}
      />
    </section>
  );
}
