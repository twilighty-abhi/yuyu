import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { HomePage } from "@/components/landing/HomePage";
import { getInstanceHomePath } from "@/lib/instanceBrandingSettings";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Yuyu — Host events people show up to",
  description:
    "Yuyu gives clubs, meetups and community groups everything to run free events: a beautiful event page, registrations and waitlists, tickets, check-in at the door and feedback afterwards.",
};

export default async function Page() {
  // A super-admin can send `/` to a page on this site instead (Super admin →
  // Settings). Only validated same-site paths come back, never `/` itself.
  const homePath = await getInstanceHomePath();
  if (homePath) redirect(homePath);

  const session = await auth();
  const getStartedHref = session?.user ? "/dashboard" : "/login";

  return <HomePage getStartedHref={getStartedHref} />;
}
