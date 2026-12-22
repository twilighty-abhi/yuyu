import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { AboutPage } from "@/components/landing/about/AboutPage";
import { getHostingCredit } from "@/lib/hostingCreditSettings";

export const metadata: Metadata = {
  title: "About",
  description: "Most event tools are built to sell tickets. Yuyu is built for free events run by communities: the meetup, the campus club, the NGO workshop.",
};

export default async function Page() {
  const [session, hostingCredit] = await Promise.all([auth(), getHostingCredit()]);
  return <AboutPage getStartedHref={session?.user ? "/dashboard" : "/login"} hostingCredit={hostingCredit} />;
}
