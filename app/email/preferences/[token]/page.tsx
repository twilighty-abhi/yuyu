import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadPreferencesForToken } from "@/lib/core/emailPreferences";
import { isUnsubscribeTokenShape } from "@/lib/email/unsubscribeToken";
import { EmailPreferencesForm } from "@/components/email/EmailPreferencesForm";

type Props = { params: Promise<{ token: string }> };

// The link in every non-essential email (docs/EMAIL_PREFERENCES.md). Its
// token is a bearer value: render per request, never cache (proxy.ts sends
// `private, no-store`), never index, and never leak the address through
// Referer (next.config.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Email preferences",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Email preferences for the address an email was sent to. No sign-in: the
 * token in the link says whose preferences these are and for which
 * organisation. Shows the organisation's and event's names only, never the
 * address. Opening it changes nothing; a malformed or unknown token, or one
 * whose organisation was deleted, is a plain 404.
 */
export default async function EmailPreferencesPage({ params }: Props) {
  const { token } = await params;
  const raw = token?.trim() ?? "";
  if (!isUnsubscribeTokenShape(raw)) notFound();
  const view = await loadPreferencesForToken(raw);
  if (!view) notFound();

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">{view.organisationName}</p>
        <h1 className="text-h1 wrap-anywhere text-ink">Email preferences</h1>
        <p className="text-body-ui text-ink-secondary">
          Choose which emails you get from {view.organisationName}. You don&apos;t need to sign in.
        </p>
      </header>
      <EmailPreferencesForm token={raw} initial={view} />
    </div>
  );
}
