import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadSpeakerPortalView } from "@/lib/core/speakerPortalPublic";
import { isSpeakerPortalTokenShape } from "@/lib/speakerPortal";
import { getRequestOrigin } from "@/lib/publicUrl";
import { SpeakerPortalBody } from "@/components/speaker-portal/SpeakerPortalBody";

type Props = { params: Promise<{ token: string }> };

// The speaker portal link is a bearer capability (docs/SPEAKER_PORTAL.md):
// render per request, never cache (proxy.ts sends `private, no-store`), never
// index, and never leak the address through Referer (next.config.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Speaker portal",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * The speaker portal: one speaker's view of their own profile and sessions
 * on one event. An unknown, replaced, turned-off or closed link is a plain 404.
 */
export default async function SpeakerPortalPage({ params }: Props) {
  const { token } = await params;
  const raw = token?.trim() ?? "";
  if (!isSpeakerPortalTokenShape(raw)) notFound();
  const view = await loadSpeakerPortalView({ kind: "token", token: raw }, await getRequestOrigin());
  if (!view) notFound();
  return <SpeakerPortalBody view={view} credential={{ token: raw }} viaAccount={false} />;
}
