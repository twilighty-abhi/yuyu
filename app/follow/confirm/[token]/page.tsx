import type { Metadata } from "next";
import Link from "next/link";
import { peekFollowConfirmation } from "@/lib/core/followers";
import { isFollowTokenShape } from "@/lib/followers/rules";
import { FollowConfirmButton } from "@/components/followers/FollowConfirmButton";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/display";

type Props = { params: Promise<{ token: string }> };

// The confirmation link is a bearer capability (docs/FOLLOWERS.md): render
// per request, never store (proxy.ts), never index, and never leak the
// address through Referer (next.config.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Confirm following",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Confirms a follow requested by someone who was not signed in. Shows the
 * organisation's name only, never the address. A used, replaced, expired or
 * unknown link gets one answer.
 */
export default async function FollowConfirmPage({ params }: Props) {
  const { token } = await params;
  const raw = token?.trim() ?? "";
  const view = isFollowTokenShape(raw) ? await peekFollowConfirmation(raw) : null;

  if (!view) {
    return (
      <div className="mx-auto w-full max-w-[560px] py-6">
        <EmptyState
          title="This link has expired or has already been used"
          action={
            <Button asChild variant="secondary">
              <Link href="/discover">Find events</Link>
            </Button>
          }
        >
          Confirmation links work for 7 days and only once. To follow an organisation, open its page and press Follow again.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">Follow an organisation</p>
        <h1 className="text-h1 wrap-anywhere text-ink">Follow {view.organisation.name}?</h1>
        <p className="text-body-ui text-ink-secondary">
          You&rsquo;ll get an email when {view.organisation.name} announces a new event. You can stop at any time from the link in every email.
        </p>
      </header>
      <FollowConfirmButton token={raw} organisationName={view.organisation.name} organisationSlug={view.organisation.slug} />
    </div>
  );
}
