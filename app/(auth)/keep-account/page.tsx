import { ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import { Callout } from "@/components/ui/display";
import { KeepAccountForm } from "@/components/account/KeepAccountForm";

export const metadata: Metadata = { title: "Keep your account", robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * The emailed Keep my account link (docs/ACCOUNT_DELETION.md). Opening the
 * page changes nothing, so a mail scanner following the link cannot cancel a
 * deletion; the button does.
 */
export default async function KeepAccountPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  const safeToken = typeof token === "string" ? token : "";
  return (
    <div className="flex w-full max-w-[440px] flex-col items-center gap-5 rounded-2xl border border-line bg-canvas p-6 text-center shadow-raised sm:p-8">
      <span aria-hidden className="flex size-14 items-center justify-center rounded-xl bg-tint-peach text-ink [&_svg]:size-6">
        <ShieldCheck />
      </span>
      <h1 className="text-h1 text-ink">Keep your account</h1>
      {safeToken ? (
        <KeepAccountForm token={safeToken} />
      ) : (
        <Callout tone="danger" role="alert" className="w-full text-left">This link is invalid or has expired.</Callout>
      )}
    </div>
  );
}
