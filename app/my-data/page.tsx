import type { Metadata } from "next";
import Link from "next/link";
import { GuestDataRequestForm } from "@/components/guest-data/GuestDataRequestForm";

export const metadata: Metadata = {
  title: "Your registrations without an account",
  description: "Get a link to the event registrations made with your email address without an account, to cancel them or remove your details.",
};

/**
 * Guests' data requests (docs/ACCOUNT_DELETION.md#guests-without-an-account):
 * someone who registered without an account asks for a one-hour link to the
 * registrations made with their address.
 */
export default function MyDataPage() {
  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">Your data</p>
        <h1 className="text-h1 text-ink">Your registrations without an account</h1>
        <p className="text-body-ui text-ink-secondary">
          Registered for events without signing in? Enter the email address you used and we&rsquo;ll send it a link that works for one hour. From there you can cancel upcoming registrations and remove your details from past ones.
        </p>
      </header>
      <GuestDataRequestForm />
      <p className="text-caption text-ink-muted">
        Have an account? <Link href="/account" className="underline underline-offset-4 hover:text-ink">Sign in</Link> to see your registrations, download your data or delete your account. See{" "}
        <Link href="/help/attending/your-registrations-without-an-account" className="underline underline-offset-4 hover:text-ink">the help article</Link> for what each option does.
      </p>
    </div>
  );
}
