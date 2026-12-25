"use client";

import { useState, useTransition } from "react";
import { changeEmailPreference } from "@/app/actions/email-preferences";
import type { TokenPreferencesView } from "@/lib/core/emailPreferences";
import { Callout } from "@/components/ui/display";
import { PreferenceRow } from "./PreferenceRow";

/**
 * The switches on `/email/preferences/:token` (docs/EMAIL_PREFERENCES.md).
 * The link's token is the only credential; nothing changes until a button is
 * pressed, so a mail scanner opening the page unsubscribes no one.
 */
export function EmailPreferencesForm({ token, initial }: { token: string; initial: TokenPreferencesView }) {
  const [view, setView] = useState(initial);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const organisationName = view.organisationName;

  const change = (scope: "event" | "organisation", subscribed: boolean, done: string) => {
    startTransition(async () => {
      const result = await changeEmailPreference(token, { scope, subscribed });
      if (!result.ok) {
        setMessage({ tone: "danger", text: result.error });
        return;
      }
      setView(result.view);
      setMessage({ tone: "success", text: done });
    });
  };

  // Delivery is stopped by an organisation-wide opt-out of the event's category alone, so that decides "covered".
  const eventCovered = Boolean(view.event?.coveredByOrganisation);
  return (
    <div className="flex flex-col gap-4">
      <section aria-label="Your choices" className="flex flex-col divide-y divide-line rounded-xl border border-line bg-canvas">
        {view.event ? (
          <div className="p-5">
            <PreferenceRow
              title={<>Emails about {view.event.title}</>}
              description={
                eventCovered
                  ? view.organisation === "stopped"
                    ? `Stopped while you're unsubscribed from all emails from ${organisationName}.`
                    : `Stopped while you're unsubscribed from every event's emails from ${organisationName}.`
                  : "Messages from the organisers, invitations, \"Are you still coming?\" questions and results."
              }
              state={eventCovered ? "covered" : view.event.optedOut ? "stopped" : "subscribed"}
              pending={pending}
              stopName={`Unsubscribe from ${view.event.title} emails`}
              startName={`Subscribe again to ${view.event.title} emails`}
              onChange={(subscribed) =>
                change("event", subscribed, subscribed ? `You'll get emails about ${view.event!.title} again.` : `You won't get any more emails about ${view.event!.title}.`)
              }
            />
          </div>
        ) : null}
        <div className="p-5">
          <PreferenceRow
            title={<>All emails from {organisationName}</>}
            description="Every event's messages and announcements from this organiser. Unsubscribing also stops following them; to follow again, use their organisation page."
            state={view.organisation}
            pending={pending}
            stopName={`Unsubscribe from all ${organisationName} emails`}
            startName={`Subscribe again to all ${organisationName} emails`}
            stopLabel="Unsubscribe from all"
            onChange={(subscribed) =>
              change("organisation", subscribed, subscribed ? `You'll get emails from ${organisationName} again.` : `You won't get any more emails from ${organisationName}.`)
            }
          />
        </div>
      </section>
      <div aria-live="polite" role="status">
        {message ? <Callout tone={message.tone}>{message.text}</Callout> : null}
      </div>
      <p className="text-caption text-ink-muted">
        Your ticket, changes to your registration and other emails about something you did still arrive, and so does an organiser&apos;s notice that an event is cancelled or moved. Changes apply straight away, including to an email already being sent.
      </p>
    </div>
  );
}
