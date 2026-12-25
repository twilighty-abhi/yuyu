"use client";

import Link from "next/link";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { changeAccountEmailPreference } from "@/app/actions/email-preferences";
import { AccountCard } from "@/components/account/AccountCard";
import { PreferenceRow } from "@/components/email/PreferenceRow";
import { useToast } from "@/components/feedback/ToastProvider";
import { EmptyState, OrgLogo } from "@/components/ui/display";

type OrganisationState = "subscribed" | "partial" | "stopped";

export type AccountEmailPreferencesData =
  | { state: "unverified" }
  | { state: "unavailable" }
  | {
      state: "ready";
      email: string;
      truncated: boolean;
      organisations: Array<{
        id: string;
        name: string;
        logoUrl: string | null;
        state: OrganisationState;
        events: Array<{ id: string; title: string; dateLabel: string; optedOut: boolean; coveredByOrganisation: boolean }>;
      }>;
    };

const DESCRIPTION = "Emails organisers send to an event's guests: their messages, invitations, \"Are you still coming?\" questions and results. Your tickets, registration updates and account emails always arrive.";

/**
 * Account → Email preferences (docs/EMAIL_PREFERENCES.md): one switch per
 * organisation (all its emails) and one per event, for the signed-in
 * person's verified address.
 */
export function AccountEmailPreferences({ data }: { data: AccountEmailPreferencesData }) {
  if (data.state !== "ready") {
    return (
      <AccountCard id="account-email-preferences" title="Email preferences" description={DESCRIPTION}>
        <p className="text-body-ui text-ink-muted">
          {data.state === "unverified" ? (
            <>
              Verify your email address to manage the emails sent to it. You can do that from your <Link className="underline" href="/account">profile</Link>.
            </>
          ) : (
            "Email preferences aren't available on this site yet. Use the link at the bottom of an organiser's email instead."
          )}
        </p>
      </AccountCard>
    );
  }
  return (
    <AccountCard
      id="account-email-preferences"
      title="Email preferences"
      description={<>{DESCRIPTION} These choices apply to <span className="font-semibold text-ink">{data.email}</span>.</>}
    >
      {data.organisations.length === 0 ? (
        <EmptyState title="Nothing to manage yet">
          Organisations you register with appear here, so you can choose which of their emails you get.
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-4">
          {data.organisations.map((organisation) => (
            <OrganisationPreferences key={organisation.id} organisation={organisation} />
          ))}
        </ul>
      )}
      {data.truncated ? <p className="mt-4 text-caption text-ink-muted">Only your most recent registrations are shown.</p> : null}
    </AccountCard>
  );
}

function OrganisationPreferences({ organisation }: { organisation: Extract<AccountEmailPreferencesData, { state: "ready" }>["organisations"][number] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const change = (eventId: string | null, subscribed: boolean, done: string) => {
    startTransition(async () => {
      const result = await changeAccountEmailPreference({ organisationId: organisation.id, eventId, subscribed });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(done, "success");
      router.refresh();
    });
  };
  return (
    <li className="rounded-xl border border-line">
      <div className="flex items-start gap-3 p-4">
        <OrgLogo name={organisation.name} src={organisation.logoUrl} />
        <div className="min-w-0 flex-1">
          <PreferenceRow
            title={<>All emails from {organisation.name}</>}
            description="Every event's messages and announcements from this organiser. Unsubscribing also stops following them; to follow again, use their organisation page."
            state={organisation.state}
            pending={pending}
            stopName={`Unsubscribe from all ${organisation.name} emails`}
            startName={`Subscribe again to all ${organisation.name} emails`}
            stopLabel="Unsubscribe from all"
            onChange={(subscribed) => change(null, subscribed, subscribed ? `You'll get emails from ${organisation.name} again.` : `You won't get emails from ${organisation.name}.`)}
          />
        </div>
      </div>
      {organisation.events.length > 0 ? (
        <ul aria-label={`${organisation.name} events`} className="flex flex-col divide-y divide-line border-t border-line">
          {organisation.events.map((event) => (
            <li key={event.id} className="px-4 py-3 sm:pl-[68px]">
              <PreferenceRow
                title={event.title}
                description={
                  event.coveredByOrganisation
                    ? `${event.dateLabel} · stopped with ${organisation.state === "stopped" ? "all emails" : "every event's emails"} from ${organisation.name}`
                    : event.dateLabel
                }
                state={event.coveredByOrganisation ? "covered" : event.optedOut ? "stopped" : "subscribed"}
                pending={pending}
                stopName={`Unsubscribe from ${event.title} emails`}
                startName={`Subscribe again to ${event.title} emails`}
                onChange={(subscribed) => change(event.id, subscribed, subscribed ? `You'll get emails about ${event.title} again.` : `You won't get emails about ${event.title}.`)}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
