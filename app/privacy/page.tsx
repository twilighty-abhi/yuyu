import type { Metadata } from "next";
import { LegalPage } from "@/components/legal/LegalPage";
import { getPrivacyPage } from "@/lib/privacySettings";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "What personal information this Yuyu instance collects, why, who can see it, how long it is kept and the choices you have.",
};

/** The operator's own text when saved; otherwise the built-in policy (lib/privacyPolicy.ts) plus the saved privacy settings. */
export default async function PrivacyPage() {
  const policy = await getPrivacyPage();
  return <LegalPage current="privacy" title="Privacy" {...policy} />;
}
