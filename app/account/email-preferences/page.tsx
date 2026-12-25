import type { Metadata } from "next";
import { requireAuth } from "@/lib/permissions";
import { loadAccountEmailPreferences } from "@/lib/core/emailPreferences";
import { formatDate } from "@/lib/format/datetime";
import { safeTimeZone } from "@/lib/timeZone";
import { AccountEmailPreferences, type AccountEmailPreferencesData } from "@/components/account/email-preferences/AccountEmailPreferences";

export const metadata: Metadata = { title: "Email preferences" };

/**
 * Account → Email preferences (docs/EMAIL_PREFERENCES.md): the emails
 * organisers send to the signed-in person's verified address, by
 * organisation and event. Names and dates only reach the browser, never the
 * email key.
 */
export default async function AccountEmailPreferencesPage() {
  const session = await requireAuth();
  const preferences = await loadAccountEmailPreferences(session.user.id);
  const data: AccountEmailPreferencesData =
    preferences.state === "ready"
      ? {
          state: "ready",
          email: preferences.email,
          truncated: preferences.truncated,
          organisations: preferences.organisations.map((organisation) => ({
            id: organisation.id,
            name: organisation.name,
            logoUrl: organisation.logoUrl,
            state: organisation.state,
            events: organisation.events.map((event) => ({
              id: event.id,
              title: event.title,
              dateLabel: formatDate(event.startDateTime, safeTimeZone(event.timezone)),
              optedOut: event.optedOut,
              coveredByOrganisation: event.coveredByOrganisation,
            })),
          })),
        }
      : { state: preferences.state };
  return <AccountEmailPreferences data={data} />;
}
