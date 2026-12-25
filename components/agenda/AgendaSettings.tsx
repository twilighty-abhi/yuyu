"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveAgendaSettings } from "@/app/actions/agenda";
import { useToast } from "@/components/feedback/ToastProvider";
import { HelpLink } from "@/components/help/HelpLink";
import { SwitchRow } from "@/components/ui/choice";
import { Card, CardHeader } from "@/components/ui/display";

/**
 * Schedule page: the organiser's switch for personal agendas
 * (docs/FEATURES.md, "Personal agenda"). Off by default, so an event whose
 * organisers never turn it on shows guests no stars and no agenda.
 */
export function AgendaSettings({ organisationSlug, eventId, enabled: initialEnabled }: { organisationSlug: string; eventId: string; enabled: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);

  const save = (next: boolean) => {
    const previous = enabled;
    setEnabled(next);
    startTransition(async () => {
      const result = await saveAgendaSettings({ organisationSlug, eventId, enabled: next });
      if (result.ok) {
        showToast(next ? "Personal agendas turned on" : "Personal agendas turned off", "success", null, 2500);
        router.refresh();
      } else {
        setEnabled(previous);
        showToast(result.error, "error");
      }
    });
  };

  return (
    <Card as="section" aria-labelledby="agenda-settings-title" aria-busy={pending || undefined} className="min-w-0" data-testid="agenda-settings">
      <CardHeader
        title={<span id="agenda-settings-title">Personal agendas</span>}
        titleAs="h3"
        action={<HelpLink article="attending/your-agenda" />}
        description="Guests star the sessions they want to catch on the programme and session pages, then see them with clash warnings on their ticket, in their account and in their personal calendar feed. You see how many starred each session, never who."
      />
      <SwitchRow
        label="Offer personal agendas"
        description="Off by default. While off, guests see no stars or agenda for this event; stars already made are kept and come back if you turn it on again."
        checked={enabled}
        disabled={pending}
        onCheckedChange={save}
      />
    </Card>
  );
}
