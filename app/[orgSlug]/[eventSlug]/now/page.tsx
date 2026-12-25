import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NowScreen } from "@/components/nowScreen/NowScreen";
import { nowScreenFilterQuery, parseNowScreenFilters } from "@/lib/nowScreen";
import { initialNowScreen, resolveNowScreenEvent } from "@/lib/nowScreenServer";
import { accentStyle } from "@/lib/theme/accent";

export const metadata: Metadata = { title: "Now and next", robots: { index: false, follow: false } };

type Props = {
  params: Promise<{ orgSlug: string; eventSlug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * `/{orgSlug}/{eventSlug}/now`: the read-only "Now and next" venue screen
 * (docs/FEATURES.md). Same visibility as the event page; runs as a kiosk
 * without the organiser chrome (components/chrome/OrganiserChrome.tsx) and
 * deliberately has no page-visit beacon, so screens are never counted.
 */
export default async function NowScreenPage({ params, searchParams }: Props) {
  const { orgSlug, eventSlug } = await params;
  const resolved = await resolveNowScreenEvent(orgSlug, eventSlug);
  if (!resolved) notFound();
  const filters = parseNowScreenFilters(await searchParams);
  const screen = await initialNowScreen(resolved.event.id, filters);
  if (!screen) notFound();
  const pollUrl = `/api/now/${encodeURIComponent(resolved.organisation.slug)}/${encodeURIComponent(resolved.event.slug)}${nowScreenFilterQuery(filters)}`;
  return (
    <div style={accentStyle(screen.accentColor)} className="yy-accent-scope flex flex-1 flex-col">
      <NowScreen initialData={screen.data} initialEtag={screen.etag} pollUrl={pollUrl} serverNow={screen.serverNow} />
    </div>
  );
}
