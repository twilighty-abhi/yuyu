import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { requireAuth } from "@/lib/permissions";
import { listSpeakingForUser } from "@/lib/core/speakerPortalPublic";
import { accountSpeakingPath } from "@/lib/speakerPortal";
import { formatDayLong } from "@/lib/format/datetime";
import { safeTimeZone } from "@/lib/timeZone";
import { EmptyState } from "@/components/ui/display";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Speaking",
  robots: { index: false, follow: false },
};

/**
 * Account → Speaking (docs/SPEAKER_PORTAL.md): the events where the
 * signed-in person is a programme speaker with a portal link on, matched by
 * their verified email address. Each opens the same speaker portal as the
 * emailed link.
 */
export default async function AccountSpeakingPage() {
  // The page authenticates itself; the account layout is not an authorization boundary.
  const session = await requireAuth();
  const entries = await listSpeakingForUser(session.user.id);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-h2 text-ink">Speaking</h2>
        <p className="text-body-ui text-ink-secondary">Events whose organisers invited you to their speaker portal, at your verified email address.</p>
      </div>
      {entries.length === 0 ? (
        <EmptyState title="Nothing here yet">When organisers invite you to speak, the event appears here once your email address is verified.</EmptyState>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {entries.map((entry) => (
            <li key={entry.speakerId}>
              <Link href={accountSpeakingPath(entry.speakerId)} className="flex items-center gap-3.5 rounded-xl border border-line bg-canvas p-4 transition-colors hover:bg-subtle">
                <span className="min-w-0 flex-1">
                  <span className="block wrap-anywhere text-[16px] font-bold text-ink">{entry.eventTitle}</span>
                  <span className="block text-sm text-ink-muted">
                    {entry.organisationName} · {formatDayLong(new Date(entry.eventStart), safeTimeZone(entry.timezone))} · {entry.sessions === 1 ? "1 session" : `${entry.sessions} sessions`}
                  </span>
                </span>
                <ArrowRight aria-hidden className="size-4 text-ink-muted" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
