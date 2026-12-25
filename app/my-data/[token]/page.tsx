import type { Metadata } from "next";
import Link from "next/link";
import { RsvpStatus } from "@prisma/client";
import { loadGuestDataView } from "@/lib/core/guestData";
import { isGuestDataTokenShape } from "@/lib/guestData/rules";
import { formatDayTime, formatTime } from "@/lib/format/datetime";
import { GuestDataList } from "@/components/guest-data/GuestDataList";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/display";

type Props = { params: Promise<{ token: string }> };

// The link is a bearer capability (docs/ACCOUNT_DELETION.md#guests-without-an-account):
// render per request, never store (proxy.ts), never index, and never leak it
// through Referer (next.config.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Your registrations",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

const STATUS_LABELS: Partial<Record<RsvpStatus, string>> = {
  [RsvpStatus.WAITLISTED]: "Waitlisted",
  [RsvpStatus.PENDING_APPROVAL]: "Waiting for approval",
  [RsvpStatus.REJECTED]: "Declined",
};

/**
 * The page the emailed link opens: the registrations and event-group
 * bookings made with the link's address without an account. Opening it
 * changes nothing; each change is a confirmed button.
 */
export default async function GuestDataPage({ params }: Props) {
  const { token } = await params;
  const raw = token?.trim() ?? "";
  const view = isGuestDataTokenShape(raw) ? await loadGuestDataView(raw) : null;

  if (!view) {
    return (
      <div className="mx-auto w-full max-w-[560px] py-6">
        <EmptyState
          title="This link has expired or doesn't work"
          action={
            <Button asChild variant="secondary">
              <Link href="/my-data">Get a new link</Link>
            </Button>
          }
        >
          Links to your registrations work for one hour. Ask for a new one with the same email address.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">Your data</p>
        <h1 className="text-h1 text-ink">Your registrations</h1>
        <p className="text-body-ui text-ink-secondary">
          Registrations made with <span className="font-semibold wrap-anywhere">{view.maskedAddress}</span> without an account. This link works until {formatTime(view.expiresAt, "UTC")} UTC; keep it private, because anyone with it can change these registrations.
        </p>
      </header>
      <GuestDataList
        token={raw}
        registrations={view.registrations.map((row) => ({
          id: row.id,
          title: row.title,
          organisationName: row.organisationName,
          when: formatDayTime(row.startsAt, row.timezone),
          statusLabel: STATUS_LABELS[row.status] ?? null,
          children: row.children,
          action: row.action,
        }))}
        bookings={view.bookings.map((row) => ({
          id: row.id,
          title: row.title,
          organisationName: row.organisationName,
          when: formatDayTime(row.startsAt, row.timezone),
          people: row.people,
          registrations: row.registrations,
          action: row.action,
        }))}
      />
    </div>
  );
}
