import { Mail } from "lucide-react";
import type { Metadata } from "next";
import { Callout } from "@/components/ui/display";
import { ConfirmEmailChangeForm } from "@/components/account/ConfirmEmailChangeForm";

export const metadata: Metadata = { title: "Confirm new email", robots: { index: false, follow: false }, referrer: "no-referrer" };

/** The link sent to a new account address (docs/ACCOUNT_DELETION.md, "Changing your email"). The button confirms; opening the page does not. */
export default async function ConfirmEmailChangePage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  const safeToken = typeof token === "string" ? token : "";
  return (
    <div className="flex w-full max-w-[440px] flex-col items-center gap-5 rounded-2xl border border-line bg-canvas p-6 text-center shadow-raised sm:p-8">
      <span aria-hidden className="flex size-14 items-center justify-center rounded-xl bg-tint-peach text-ink [&_svg]:size-6">
        <Mail />
      </span>
      <h1 className="text-h1 text-ink">Confirm your new email</h1>
      {safeToken ? (
        <ConfirmEmailChangeForm token={safeToken} />
      ) : (
        <Callout tone="danger" role="alert" className="w-full text-left">This link is invalid or has expired.</Callout>
      )}
    </div>
  );
}
