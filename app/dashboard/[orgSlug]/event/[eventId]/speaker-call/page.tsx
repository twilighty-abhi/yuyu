import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClipboardCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EventManageHeader } from "@/components/dashboard/EventManageHeader";
import { HelpLink } from "@/components/help/HelpLink";
import { EventRegistrationFormEditor } from "@/components/registration/EventRegistrationFormEditor";
import { SpeakerCallManager } from "@/components/speaker-call/SpeakerCallManager";
import { StartSpeakerCall } from "@/components/speaker-call/StartSpeakerCall";
import { EmptyState, SectionHeading } from "@/components/ui/display";
import { loadSpeakerCallForOrganiser } from "@/lib/core/speakerCalls";
import { prisma } from "@/lib/db";
import { canManageEvents, requireOrgDashboardAccess } from "@/lib/permissions";
import { getRequestOrigin } from "@/lib/publicUrl";
import { speakerCallPath } from "@/lib/speakerCall";

export const metadata: Metadata = { title: "Call for speakers", robots: { index: false, follow: false } };

/**
 * `/dashboard/:orgSlug/event/:eventId/speaker-call`: the organiser side of
 * the call for speakers (docs/SPEAKER_CALL.md). Owners and admins only; the
 * layout runs the same check first.
 */
export default async function SpeakerCallPage({ params }: { params: Promise<{ orgSlug: string; eventId: string }> }) {
  const { orgSlug, eventId } = await params;
  const access = await requireOrgDashboardAccess(orgSlug);
  if (!canManageEvents(access.membership ?? null)) notFound();
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: access.organisation.id },
    select: { id: true, slug: true, title: true, status: true, privacyType: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true, page: { select: { accentColor: true, isPublished: true } } },
  });
  if (!event) notFound();
  const call = await loadSpeakerCallForOrganiser(event.id);
  const publicUrl = `${await getRequestOrigin()}${speakerCallPath(access.organisation.slug, event.slug)}`;
  return (
    <div className="flex flex-col gap-6">
      <EventManageHeader
        back={{ href: `/dashboard/${access.organisation.slug}/event/${event.id}?tab=page&sub=page`, label: "Back to event" }}
        event={{ title: event.title, status: event.status, privacyType: event.privacyType, startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: event.timezone, checkInDayStartMinute: event.checkInDayStartMinute, accentColor: event.page?.accentColor }}
      />
      <SectionHeading
        as="h2"
        title="Call for speakers"
        description="Collect talk proposals on a public page. Speakers get a receipt and can edit or withdraw while the call is open."
        action={
          <div className="flex flex-wrap items-center gap-2">
            {call && call.total > 0 ? (
              <Button asChild variant="secondary" size="sm">
                <Link href={`/dashboard/${access.organisation.slug}/event/${event.id}/proposals`}>
                  <ClipboardCheck aria-hidden className="size-4" />
                  Review proposals
                </Link>
              </Button>
            ) : null}
            <HelpLink article="event-page/call-for-speakers" />
          </div>
        }
      />
      {call ? (
        <>
          <SpeakerCallManager
            organisationSlug={access.organisation.slug}
            eventId={event.id}
            timeZone={event.timezone}
            publicUrl={publicUrl}
            eventPageLive={event.status === "PUBLISHED" && event.page?.isPublished === true}
            call={{
              status: call.status,
              phase: call.phase,
              opensAt: call.opensAt?.toISOString() ?? null,
              closesAt: call.closesAt?.toISOString() ?? null,
              intro: call.intro,
              anonymousReview: call.anonymousReview,
              maxProposalsPerPerson: call.maxProposalsPerPerson,
              formats: call.formats,
              submitted: call.counts.SUBMITTED,
              withdrawn: call.counts.WITHDRAWN,
              total: call.total,
            }}
          />
          <section aria-labelledby="speaker-call-questions" className="flex flex-col gap-3">
            <SectionHeading as="h2" title={<span id="speaker-call-questions">Questions</span>} description="Ask speakers anything else you need, with the same question builder as the registration form." />
            <EventRegistrationFormEditor organisationSlug={access.organisation.slug} speakerCallEventId={event.id} fields={call.fields} />
          </section>
        </>
      ) : (
        <EmptyState title="No call for speakers yet" action={<StartSpeakerCall organisationSlug={access.organisation.slug} eventId={event.id} />}>
          Start a call to collect talk proposals on a page of your event. It starts as a draft with three formats (talk, workshop, lightning talk) that you can change before opening it.
        </EmptyState>
      )}
    </div>
  );
}
