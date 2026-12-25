import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NowScreen } from "@/components/nowScreen/NowScreen";
import { nowScreenFilterQuery, parseNowScreenFilters } from "@/lib/nowScreen";
import { initialNowScreen, resolveDisplayLinkEvent } from "@/lib/nowScreenServer";
import { displayPath, isDisplayTokenShape } from "@/lib/nowScreenToken";
import { accentStyle } from "@/lib/theme/accent";

// A display link is a bearer capability: render per request, never cache or
// index it, and keep its URL out of Referer headers (next.config.ts, proxy.ts).
export const dynamic = "force-dynamic";

/** Deliberately generic: metadata never names the event. */
export const metadata: Metadata = {
  title: "Now and next",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type Props = {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * `/display/{token}`: the "Now and next" screen through an organiser's
 * revocable display link, for events whose page isn't public
 * (docs/FEATURES.md). Works only while the event is live; unknown, revoked,
 * replaced and malformed links share the generic 404.
 */
export default async function DisplayLinkPage({ params, searchParams }: Props) {
  const { token } = await params;
  if (!isDisplayTokenShape(token)) notFound();
  const resolved = await resolveDisplayLinkEvent(token);
  if (!resolved) notFound();
  const filters = parseNowScreenFilters(await searchParams);
  const screen = await initialNowScreen(resolved.event.id, filters);
  if (!screen) notFound();
  const pollUrl = `/api${displayPath(token)}${nowScreenFilterQuery(filters)}`;
  return (
    <main id="main-content" tabIndex={-1} style={accentStyle(screen.accentColor)} className="yy-accent-scope flex min-w-0 flex-1 flex-col focus:outline-none">
      <NowScreen initialData={screen.data} initialEtag={screen.etag} pollUrl={pollUrl} serverNow={screen.serverNow} />
    </main>
  );
}
