import { Mail } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { auth } from "@/lib/auth";
import { safeAuthRedirect } from "@/lib/authRedirect";
import { isLinkTokenShape } from "@/lib/core/accountDeletion";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { ConfirmEmailChangeForm } from "@/components/account/ConfirmEmailChangeForm";

export const metadata: Metadata = { title: "Confirm new email", robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * The link sent to a new account address (docs/ACCOUNT_DELETION.md, "Changing
 * your email"). The link proves the mailbox; the account that asked must also
 * be signed in here, so a signed-out visitor is sent to sign in and comes
 * back. Opening the page changes nothing and never looks the link up: the
 * button does, and the server checks the link against the session then.
 */
export default async function ConfirmEmailChangePage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  const safeToken = isLinkTokenShape(token) ? token : "";
  const session = safeToken ? await auth() : null;
  // Back to this page after signing in; only ever an application-local path.
  const loginHref = `/login?callbackUrl=${encodeURIComponent(safeAuthRedirect(`/confirm-email?token=${encodeURIComponent(safeToken)}`))}`;
  return (
    <div className="flex w-full max-w-[440px] flex-col items-center gap-5 rounded-2xl border border-line bg-canvas p-6 text-center shadow-raised sm:p-8">
      <span aria-hidden className="flex size-14 items-center justify-center rounded-xl bg-tint-peach text-ink [&_svg]:size-6">
        <Mail />
      </span>
      <h1 className="text-h1 text-ink">Confirm your new email</h1>
      {!safeToken ? (
        <Callout tone="danger" role="alert" className="w-full text-left">This link is invalid or has expired.</Callout>
      ) : session?.user?.id ? (
        <ConfirmEmailChangeForm token={safeToken} signedInAs={session.user.email ?? null} loginHref={loginHref} />
      ) : (
        <div className="flex w-full flex-col gap-5">
          <p className="text-body-ui text-ink-secondary">
            Sign in to the account that asked for this change, with its current email address. You&apos;ll come back here to confirm the new one.
          </p>
          <Button asChild variant="primary" size="lg" fullWidth>
            <Link href={loginHref}>Sign in to continue</Link>
          </Button>
          <p className="text-caption text-ink-muted">
            If you did not ask to change an account&apos;s email address, close this page. Nothing changes.
          </p>
        </div>
      )}
    </div>
  );
}
