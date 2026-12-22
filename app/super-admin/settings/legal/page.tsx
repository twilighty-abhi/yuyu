import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { legalSectionsToMarkup } from "@/lib/legalMarkup";
import { LEGAL_PAGE_TITLES, PRIVACY_PAGE_SELECT, resolvePrivacyPage, resolveTermsPage, TERMS_SETTINGS_SELECT } from "@/lib/legalPages";
import { resolvePrivacyPolicy } from "@/lib/privacyPolicy";
import { BASE_TERMS_SECTIONS } from "@/lib/termsOfUse";
import { LegalPageEditor } from "@/components/super-admin/LegalPageEditor";
import { PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";

export const metadata: Metadata = { title: "Legal pages" };

export default async function SuperAdminLegalPagesPage() {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const settings = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { ...PRIVACY_PAGE_SELECT, ...TERMS_SETTINGS_SELECT },
  });
  const privacy = resolvePrivacyPage(settings);
  const terms = resolveTermsPage(settings);
  // The editors start from the built-in text, with today's privacy settings
  // (operator name, contact email, children's section) already applied.
  const privacyBuiltIn = legalSectionsToMarkup(resolvePrivacyPolicy(settings).sections);
  const termsBuiltIn = legalSectionsToMarkup(BASE_TERMS_SECTIONS);
  const privacySettingsUsed = Boolean(settings?.privacyOperatorName || settings?.privacyContactEmail || settings?.privacyChildrenEnabled);

  return (
    <div className="flex flex-col gap-6">
      <Link href="/super-admin/settings" className="inline-flex w-fit items-center gap-1.5 text-body-ui text-ink-muted hover:text-ink">
        <ArrowLeft aria-hidden className="size-4" /> Instance settings
      </Link>
      <PageHeader
        title="Legal pages"
        description="Write the full text of the public privacy policy and terms of use. Until you save your own text, each page shows Yuyu's built-in text. Have the final wording reviewed by a person who knows the law that applies to you."
        actions={<HelpLink article="instance/settings" />}
      />
      <LegalPageEditor
        page="privacy"
        title={LEGAL_PAGE_TITLES.privacy}
        href="/privacy"
        savedBody={settings?.privacyPolicyBody ?? ""}
        builtInBody={privacyBuiltIn}
        updated={privacy.updated}
        note={settings?.privacyPolicyBody
          ? "Your own text replaces the whole built-in policy, so the privacy page settings (operator name, contact email, children's section) do not change it. Reset to go back to the built-in policy with those settings."
          : privacySettingsUsed
            ? "The editor starts from the built-in policy with your privacy page settings already applied. Once you save your own text, those settings no longer change the page."
            : "The editor starts from the built-in policy. Once you save your own text, the privacy page settings (operator name, contact email, children's section) no longer change the page."}
      />
      <LegalPageEditor
        page="terms"
        title={LEGAL_PAGE_TITLES.terms}
        href="/terms"
        savedBody={settings?.termsBody ?? ""}
        builtInBody={termsBuiltIn}
        updated={terms.updated}
      />
    </div>
  );
}
