import type { Metadata } from "next";
import Link from "next/link";
import { getManageView } from "@/lib/core/groupPasses";
import { groupPagePath, passPrintPath, passViewPath } from "@/lib/passTokens";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayTime, formatTime } from "@/lib/format/datetime";
import { EmptyState } from "@/components/ui/display";
import { ManageBooking } from "@/components/group-passes/ManageBooking";

type Props = { params: Promise<{ token: string }> };

export const dynamic = "force-dynamic";

/** The manage token is a capability: never index, cache or leak it through the referrer. */
export const metadata: Metadata = {
  title: "Manage your booking",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Booking manage page (docs/EVENT_GROUPS.md). Anyone with the link can add or
 * cancel events for everyone in the booking, so the page shows only what the
 * booking already holds and never the contact's email.
 */
export default async function ManageBookingPage({ params }: Props) {
  const { token } = await params;
  const view = await getManageView(token);
  if (!view) {
    return (
      <div className="mx-auto flex w-full max-w-[520px] flex-col gap-4 py-6">
        <EmptyState title="This link is no longer valid" mood="waiting">
          Links to manage a booking stop working once a newer one is used to change the booking, or 30 days after they were sent if nothing was changed with them. Use &ldquo;Lost your pass?&rdquo; on the event group&apos;s page to get a new link by email.
        </EmptyState>
      </div>
    );
  }
  const { group } = view;
  return (
    <div style={accentStyle(group.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[640px] flex-col gap-5 py-2 sm:py-6">
      <div className="flex flex-col gap-1">
        <Link href={groupPagePath(group.organisationSlug, group.slug)} className="self-start text-sm font-semibold text-ink-secondary underline-offset-4 hover:underline">
          {group.title}
        </Link>
        <h1 className="text-display-m text-ink">Your booking</h1>
        <p className="text-body-ui text-ink-muted">Booked by {view.contactName}. Keep this page private: anyone with its link can change the booking.</p>
      </div>
      <ManageBooking
        token={token}
        passes={view.passes.map((pass) => ({
          id: pass.id,
          name: pass.name,
          isChild: pass.isChild,
          isContact: pass.isContact,
          passHref: passViewPath(pass.viewToken),
          events: pass.events.map((event) => ({
            eventId: event.eventId,
            title: event.title,
            role: event.role,
            when: formatDayTime(event.startDateTime, event.timezone),
            startDateTime: event.startDateTime,
            endDateTime: event.endDateTime,
            status: event.status,
            checkedInLabel: event.checkedInAt ? `Checked in at ${formatTime(event.checkedInAt, event.timezone)}` : null,
          })),
        }))}
        printHref={view.passes.length > 1 ? passPrintPath(view.passes.map((pass) => pass.viewToken)) : null}
        openEvents={group.events.filter((event) => !event.noRegistration).map((event) => ({ id: event.id, title: event.title, role: event.role, when: formatDayTime(event.startDateTime, event.timezone), startDateTime: event.startDateTime, endDateTime: event.endDateTime, full: event.full }))}
      />
    </div>
  );
}
