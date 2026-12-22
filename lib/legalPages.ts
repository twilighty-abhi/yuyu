import type { LegalPageContent } from "@/components/legal/LegalPage";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { parseLegalMarkup } from "@/lib/legalMarkup";
import { PRIVACY_SETTINGS_SELECT, resolvePrivacyPolicy, type PrivacySettingsRow } from "@/lib/privacyPolicy";
import { BASE_TERMS_NOTICE, BASE_TERMS_SECTIONS, BASE_TERMS_UPDATED } from "@/lib/termsOfUse";

/**
 * Which text /privacy and /terms show. With nothing saved, each page is its
 * built-in text exactly. A saved body (Super admin -> Settings -> Legal
 * pages) replaces the whole built-in text and its "starting point" notice.
 * For the privacy page the custom body wins: the operator name, contact
 * email and children's section settings apply only to the built-in text.
 * Client-safe.
 */

export type LegalPageKey = "privacy" | "terms";

export const LEGAL_PAGE_TITLES: Record<LegalPageKey, string> = { privacy: "Privacy policy", terms: "Terms of use" };

/** "5 January 2027" in UTC, as the built-in dates are written. */
export function formatLegalDate(date: Date | number) {
  return cachedDateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(date);
}

/** A saved body as page content, or null when nothing usable is saved. */
export function resolveCustomLegalPage(body: string | null | undefined, updatedAt: Date | null | undefined, baseUpdated: string): LegalPageContent | null {
  if (!body?.trim()) return null;
  const document = parseLegalMarkup(body);
  if (document.intro.length === 0 && document.sections.length === 0) return null;
  return { updated: updatedAt ? formatLegalDate(updatedAt) : baseUpdated, intro: document.intro, sections: document.sections };
}

/* ---------- Terms ---------- */

export const TERMS_SETTINGS_SELECT = { termsBody: true, termsUpdatedAt: true } as const;
export type TermsSettingsRow = { termsBody: string | null; termsUpdatedAt: Date | null } | null;

export function resolveTermsPage(row: TermsSettingsRow): LegalPageContent {
  return resolveCustomLegalPage(row?.termsBody, row?.termsUpdatedAt, BASE_TERMS_UPDATED)
    ?? { updated: BASE_TERMS_UPDATED, notice: BASE_TERMS_NOTICE, sections: BASE_TERMS_SECTIONS.map((section) => ({ ...section })) };
}

/* ---------- Privacy ---------- */

export const PRIVACY_PAGE_SELECT = { ...PRIVACY_SETTINGS_SELECT, privacyPolicyBody: true, privacyPolicyBodyUpdatedAt: true } as const;
export type PrivacyPageRow = (NonNullable<PrivacySettingsRow> & { privacyPolicyBody: string | null; privacyPolicyBodyUpdatedAt: Date | null }) | null;

export function resolvePrivacyPage(row: PrivacyPageRow): LegalPageContent {
  const base = resolvePrivacyPolicy(row);
  return resolveCustomLegalPage(row?.privacyPolicyBody, row?.privacyPolicyBodyUpdatedAt, base.updated) ?? base;
}

