import type { Metadata } from "next";
import { LegalPage } from "@/components/legal/LegalPage";
import { getTermsPage } from "@/lib/termsSettings";

export const metadata: Metadata = {
  title: "Terms of Use",
  description: "The rules for organising, registering for and attending free events on this Yuyu instance.",
};

/** The built-in terms (lib/termsOfUse.ts), or the operator's own text when one is saved. */
export default async function TermsPage() {
  const terms = await getTermsPage();
  return <LegalPage current="terms" title="Terms of use" {...terms} />;
}
