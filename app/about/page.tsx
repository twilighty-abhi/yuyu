import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { AboutPage } from "@/components/landing/about/AboutPage";
import { getHostingCredit } from "@/lib/hostingCreditSettings";

export const metadata: Metadata = {
  title: "About",
  description: "Most event tools are built to sell tickets. Yuyu is built for free events run by communities: the meetup, the campus club, the NGO workshop.",
};

export default async function Page() {
  // auth() reads the request first, so the build never queries the database
  // for this dynamic page; the credit is cached per process anyway.
  const session = await auth();
  const hostingCredit = await getHostingCredit();
  return <AboutPage getStartedHref={session?.user ? "/dashboard" : "/login"} hostingCredit={hostingCredit} />;
}
