import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireAuth } from "@/lib/permissions";
import { loadSpeakerPortalView } from "@/lib/core/speakerPortalPublic";
import { getRequestOrigin } from "@/lib/publicUrl";
import { SpeakerPortalBody } from "@/components/speaker-portal/SpeakerPortalBody";

type Props = { params: Promise<{ speakerId: string }> };

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Speaker portal",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * A signed-in speaker's portal, from Account → Speaking (docs/SPEAKER_PORTAL.md).
 * The speaker id alone grants nothing: it resolves only while this account's
 * verified address is the speaker's private address and the speaker's portal
 * link is on and open; anything else is a plain 404.
 */
export default async function AccountSpeakerPortalPage({ params }: Props) {
  const session = await requireAuth();
  const { speakerId } = await params;
  const view = await loadSpeakerPortalView({ kind: "account", userId: session.user.id, speakerId }, await getRequestOrigin());
  if (!view) notFound();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Link href="/account/speaking" className="inline-flex min-h-10 items-center gap-1.5 self-start text-[15px] font-semibold text-ink-secondary hover:text-ink">
        <ArrowLeft aria-hidden className="size-4" />
        Speaking
      </Link>
      <SpeakerPortalBody view={view} credential={{ speakerId: view.speakerId }} viaAccount />
    </div>
  );
}
