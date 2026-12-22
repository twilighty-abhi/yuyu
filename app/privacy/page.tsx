import type { Metadata } from "next";
import { LegalPage } from "@/components/legal/LegalPage";
import { getPrivacyPolicy } from "@/lib/privacySettings";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "What personal information this Yuyu instance collects, why, who can see it, how long it is kept and the choices you have.",
};

/** The built-in policy (lib/privacyPolicy.ts) plus the operator's saved privacy settings, if any. */
export default async function PrivacyPage() {
  const policy = await getPrivacyPolicy();
  return <LegalPage current="privacy" title="Privacy" updated={policy.updated} notice={policy.notice} sections={policy.sections} />;
}
