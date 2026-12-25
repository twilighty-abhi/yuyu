import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { resolveDoorPage } from "@/lib/core/standaloneWalkIns";
import { isDoorKeyShape } from "@/lib/doorRegistrationKey";
import { safeTimeZone } from "@/lib/timeZone";
import { formatDayLong, formatTime, formatTimeRange } from "@/lib/format/datetime";
import { Callout } from "@/components/ui/display";
import { DoorRegistrationForm } from "@/components/door/DoorRegistrationForm";

type Props = {
  params: Promise<{ orgSlug: string; eventSlug: string }>;
  searchParams: Promise<{ k?: string | string[] }>;
};

// The door registration link carries its key in the query string
// (docs/SECURITY.md): render per request, never cache (proxy.ts sends
// `private, no-store`), never index, and never leak it through Referer
// (next.config.ts and the meta tag below).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Register at the door",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Door registration (docs/FEATURES.md, "On-the-spot registration"): the page
 * behind an event's door QR. A guest registers on their phone and is shown
 * their ticket, to show at the desk. An unknown, malformed, replaced or
 * turned-off key, another event's key and an event that isn't live are a
 * plain 404, so the page never reveals an event to someone without the key.
 */
export default async function DoorRegistrationPage({ params, searchParams }: Props) {
  const [{ orgSlug, eventSlug }, query] = await Promise.all([params, searchParams]);
  const key = typeof query.k === "string" ? query.k.trim() : "";
  if (!isDoorKeyShape(key)) notFound();
  const view = await resolveDoorPage(decodeURIComponent(orgSlug), decodeURIComponent(eventSlug), key);
  if (view.state === "unknown") notFound();

  const timeZone = safeTimeZone(view.event.timezone);
  const when = `${formatDayLong(view.event.startDateTime, timeZone)} · ${formatTimeRange(view.event.startDateTime, view.event.endDateTime, timeZone)}`;

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">{view.event.organisationName}</p>
        <h1 className="text-h1 wrap-anywhere text-ink">{view.event.title}</h1>
        <p className="text-body-ui text-ink-secondary">{when}</p>
      </header>
      {view.state === "not-yet" ? (
        <Callout tone="info" title="Door registration hasn't opened yet">
          It opens at {formatTime(view.opensAt, timeZone)} on {formatDayLong(view.opensAt, timeZone)}. Scan the code again then.
        </Callout>
      ) : view.state === "ended" ? (
        <Callout tone="info" title="This event has ended">Door registration is closed.</Callout>
      ) : view.state === "full" ? (
        <Callout tone="warning" title="The event is full">Sorry, there are no places left. Ask at the desk.</Callout>
      ) : (
        <DoorRegistrationForm orgSlug={decodeURIComponent(orgSlug)} eventSlug={decodeURIComponent(eventSlug)} doorKey={key} questions={view.questions} />
      )}
    </div>
  );
}
