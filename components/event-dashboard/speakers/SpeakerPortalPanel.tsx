import Link from "next/link";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadSpeakerPortalData } from "@/lib/eventDashboard/speakerPortal";
import { shareKitAvailability } from "@/lib/shareKitData";
import { safeTimeZone } from "@/lib/timeZone";
import { Callout, EmptyState } from "@/components/ui/display";
import { EventRegistrationFormEditor } from "@/components/registration/EventRegistrationFormEditor";
import { NoPermission } from "../panels/shared";
import { SpeakerPortalCard } from "./SpeakerPortalCard";
import { SpeakerPortalSettingsCard } from "./SpeakerPortalSettingsCard";

/**
 * Event page · Speakers (docs/SPEAKER_PORTAL.md): the speaker portal for
 * organisers with MANAGE_SPEAKERS (owners and admins hold it through their
 * role). Speakers themselves are still added, edited and published in Page &
 * programme, and placed in sessions in the schedule.
 */
export async function SpeakerPortalPanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, organisation, permissions } = ctx;
  if (!permissions.canManageSpeakers) {
    return <NoPermission>You do not have permission to manage speakers for this event. Ask an organisation admin for the Speakers permission.</NoPermission>;
  }
  const data = await loadSpeakerPortalData(event.id);
  const availability = shareKitAvailability({ status: event.status, privacyType: event.privacyType, page: event.page });
  const kitReason = (visibility: string) => (!availability.available ? availability.reason : visibility !== "PUBLISHED" ? "Show this speaker on the event page first." : null);
  const timeZone = safeTimeZone(event.timezone);
  return (
    <div className="flex flex-col gap-5">
      <Callout tone="info" title="Speaker portal">
        Add each speaker&apos;s private email address and invite them to a portal where they update their profile, confirm their sessions, upload slides and
        answer your questions. Follow each speaker&apos;s progress here.{" "}
        <Link href="/help/event-page/speaker-portal" className="font-semibold underline underline-offset-4">
          How the speaker portal works
        </Link>
      </Callout>
      <SpeakerPortalSettingsCard organisationSlug={organisation.slug} eventId={event.id} settings={data.settings} />
      <section aria-labelledby="speaker-questions-title" className="flex flex-col gap-3">
        <div>
          <h2 id="speaker-questions-title" className="text-h4 text-ink">Questions for speakers</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">Private questions every speaker answers in the portal, such as travel, AV or dietary needs. Only people with the Speakers permission see the answers.</p>
        </div>
        <EventRegistrationFormEditor organisationSlug={organisation.slug} speakerPortalEventId={event.id} fields={data.questions} />
      </section>
      {data.speakers.length === 0 ? (
        <EmptyState title="No speakers yet">Add speakers in Page &amp; programme, then come back here to invite them.</EmptyState>
      ) : (
        data.speakers.map((speaker) => (
          <SpeakerPortalCard key={speaker.id} organisationSlug={organisation.slug} eventId={event.id} timeZone={timeZone} speaker={speaker} shareKitUnavailable={kitReason(speaker.visibility)} />
        ))
      )}
    </div>
  );
}
