import type { Metadata } from "next";
import { requireAuth } from "@/lib/permissions";
import { accountPageParam, accountSectionHref, loadAccountRegistrations, type AccountPages } from "@/lib/accountRegistrations";
import { AccountSection, CertificateList, RegistrationList, SectionPager } from "@/components/account/registrations/RegistrationSections";
import { DataExportCard } from "@/components/account/DataExportCard";
import { CalendarFeedCard } from "@/components/account/CalendarFeedCard";
import { loadPersonalCalendarFeedStatus } from "@/lib/core/calendarFeeds";
import { loadAccountAgendas } from "@/lib/core/agenda";
import { AgendaPanel } from "@/components/agenda/AgendaPanel";

export const metadata: Metadata = {
  title: "Your registrations",
  robots: { index: false, follow: false },
  // Rows link to opaque ticket URLs; never leak them through Referer.
  referrer: "no-referrer",
};

export const dynamic = "force-dynamic";

type Props = {
  searchParams: Promise<{ upcoming?: string | string[]; past?: string | string[]; certificates?: string | string[] }>;
};

export default async function AccountRegistrationsPage({ searchParams }: Props) {
  // The page authenticates itself; the account layout is not an authorization boundary.
  const session = await requireAuth();
  const sp = await searchParams;
  const requested: AccountPages = {
    upcoming: accountPageParam(sp.upcoming),
    past: accountPageParam(sp.past),
    certificates: accountPageParam(sp.certificates),
  };
  const [{ upcoming, past, certificates, pagination }, calendarFeed, agendas] = await Promise.all([
    loadAccountRegistrations(session.user.id, new Date(), requested),
    loadPersonalCalendarFeedStatus(session.user.id),
    loadAccountAgendas(session.user.id),
  ]);
  // Links use the pages actually shown (a page past the end is clamped).
  const pages: AccountPages = {
    upcoming: pagination.upcoming.page,
    past: pagination.past.page,
    certificates: pagination.certificates.page,
  };

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <AccountSection id="upcoming" title="Upcoming" description="Events you've registered for that haven't ended yet, soonest first.">
        <RegistrationList
          rows={upcoming}
          past={false}
          emptyTitle="Nothing coming up"
          emptyBody="When you register for an event, your ticket and the details will be here."
          footer={<SectionPager label="Upcoming pages" pagination={pagination.upcoming} hrefFor={(page) => accountSectionHref(pages, "upcoming", page)} />}
        />
      </AccountSection>

      {agendas.length > 0 ? (
        // Personal agendas (docs/FEATURES.md, "Personal agenda"): upcoming, live events with starred sessions.
        <AccountSection id="agenda" title="My agenda" description="Sessions you starred at upcoming events, at their live times, with any clashes.">
          <div className="flex flex-col gap-4">
            {agendas.map((agenda) => (
              <AgendaPanel
                key={agenda.eventId}
                holder={{ kind: "account" }}
                orgSlug={agenda.orgSlug}
                eventSlug={agenda.eventSlug}
                eventId={agenda.eventId}
                eventTitle={agenda.eventTitle}
                timeZone={agenda.timezone}
                programme={agenda.programme}
                initialStarredIds={agenda.starredIds}
                headingLevel="h3"
              />
            ))}
          </div>
        </AccountSection>
      ) : null}

      <CalendarFeedCard status={calendarFeed} />

      <AccountSection id="past" title="Past" description="Events you registered for that have already ended, most recent first.">
        <RegistrationList
          rows={past}
          past
          emptyTitle="No past events yet"
          emptyBody="Events you've attended or registered for will be kept here after they end."
          footer={<SectionPager label="Past pages" pagination={pagination.past} hrefFor={(page) => accountSectionHref(pages, "past", page)} />}
        />
      </AccountSection>

      <AccountSection id="certificates" title="Certificates" description="Certificates of participation from events you gave feedback on.">
        <CertificateList
          rows={certificates}
          footer={
            <SectionPager label="Certificate pages" pagination={pagination.certificates} hrefFor={(page) => accountSectionHref(pages, "certificates", page)} />
          }
        />
      </AccountSection>

      <DataExportCard />
    </div>
  );
}
