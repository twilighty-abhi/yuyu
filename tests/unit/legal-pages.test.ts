import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LegalPage, type LegalPageContent } from "@/components/legal/LegalPage";
import { resolveCustomLegalPage, resolvePrivacyPage, resolveTermsPage, type PrivacyPageRow } from "@/lib/legalPages";
import { BASE_PRIVACY_NOTICE, BASE_PRIVACY_SECTIONS, BASE_PRIVACY_UPDATED, resolvePrivacyPolicy } from "@/lib/privacyPolicy";
import { BASE_TERMS_NOTICE, BASE_TERMS_SECTIONS, BASE_TERMS_UPDATED } from "@/lib/termsOfUse";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const render = (title: string, content: LegalPageContent) => renderToStaticMarkup(createElement(LegalPage, { title, ...content }));

const privacyRow = (overrides: Partial<NonNullable<PrivacyPageRow>> = {}): PrivacyPageRow => ({
  privacyOperatorName: null,
  privacyContactEmail: null,
  privacyChildrenEnabled: false,
  privacyChildrenText: null,
  privacyUpdatedAt: null,
  privacyPolicyBody: null,
  privacyPolicyBodyUpdatedAt: null,
  ...overrides,
});

describe("terms page with nothing saved", () => {
  it("keeps the built-in wording byte for byte (changing it must be deliberate)", () => {
    expect(sha(JSON.stringify(BASE_TERMS_SECTIONS))).toBe("071833971e6d478b2e63266fe59e72bfdb3e6b7eb8bfa8cb66d6202563f30f16");
    expect(BASE_TERMS_UPDATED).toBe("23 December 2026");
  });

  it.each([
    ["no settings row", null],
    ["an untouched row", { termsBody: null, termsUpdatedAt: null }],
    ["a blank body", { termsBody: "  \n\n ", termsUpdatedAt: new Date("2027-02-01T00:00:00Z") }],
  ])("is exactly today's page with %s", (_label, row) => {
    const page = resolveTermsPage(row);
    expect(page).toEqual({ updated: BASE_TERMS_UPDATED, notice: BASE_TERMS_NOTICE, sections: BASE_TERMS_SECTIONS });
    const html = render("Terms of use", page);
    expect(html).toContain("Last updated 23 December 2026");
    expect(html).toContain("These terms are a starting point for any Yuyu instance.");
  });

  it("never hands out the shared constant for mutation", () => {
    resolveTermsPage(null).sections[0]!.title = "Changed";
    expect(BASE_TERMS_SECTIONS[0]!.title).toBe("About these terms");
  });
});

describe("terms page with a saved body", () => {
  it("shows the operator's text, its date and no starting-point notice", () => {
    const page = resolveTermsPage({ termsBody: "Welcome.\n\n## Using the site\n\n- Be kind\n- [Ask for help](/help)", termsUpdatedAt: new Date("2027-01-05T22:30:00Z") });
    expect(page.updated).toBe("5 January 2027");
    expect(page.notice).toBeUndefined();
    const html = render("Terms of use", page);
    expect(html).toContain("Last updated 5 January 2027");
    expect(html).not.toContain("These terms are a starting point");
    expect(html).not.toContain("Free events only");
    expect(html).toContain('<section id="using-the-site" aria-labelledby="using-the-site-title"');
    expect(html).toContain("<p class=\"text-body text-ink-secondary\">Welcome.</p>");
    expect(html).toContain('<a href="/help"');
    // The table of contents lists the operator's sections.
    expect(html).toContain('href="#using-the-site"');
  });

  it("keeps the built-in date when the saved body has none", () => {
    expect(resolveTermsPage({ termsBody: "## Terms", termsUpdatedAt: null }).updated).toBe(BASE_TERMS_UPDATED);
  });

  it("escapes HTML in the saved body", () => {
    const html = render("Terms of use", resolveTermsPage({ termsBody: "## <script>alert(1)</script>\n\n<img src=x onerror=alert(1)>", termsUpdatedAt: null }));
    expect(html).not.toMatch(/<script>|<img/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("treats a body with nothing to show as unsaved", () => {
    expect(resolveCustomLegalPage("\n\n", new Date(), "x")).toBeNull();
    expect(resolveCustomLegalPage(null, null, "x")).toBeNull();
  });
});

describe("privacy page", () => {
  it("is the built-in policy, rendered exactly as before, with nothing saved", () => {
    for (const row of [null, privacyRow()]) {
      const page = resolvePrivacyPage(row);
      expect(page).toEqual({ updated: BASE_PRIVACY_UPDATED, notice: BASE_PRIVACY_NOTICE, sections: BASE_PRIVACY_SECTIONS });
      expect(render("Privacy", page)).toBe(render("Privacy", resolvePrivacyPolicy(null)));
    }
  });

  it("applies the privacy settings to the built-in policy while no body is saved", () => {
    const row = privacyRow({ privacyOperatorName: "Riverside Events Trust", privacyContactEmail: "privacy@riverside.example", privacyUpdatedAt: new Date("2027-01-05T10:00:00Z") });
    expect(resolvePrivacyPage(row)).toEqual(resolvePrivacyPolicy(row));
  });

  it("uses the saved body instead of the built-in policy and its settings", () => {
    const row = privacyRow({
      privacyOperatorName: "Riverside Events Trust",
      privacyChildrenEnabled: true,
      privacyUpdatedAt: new Date("2027-01-05T10:00:00Z"),
      privacyPolicyBody: "## Our policy\n\nWe keep very little. Contact [privacy@example.org](mailto:privacy@example.org).",
      privacyPolicyBodyUpdatedAt: new Date("2027-03-10T10:00:00Z"),
    });
    const page = resolvePrivacyPage(row);
    expect(page.updated).toBe("10 March 2027");
    expect(page.notice).toBeUndefined();
    expect(page.sections.map((section) => section.title)).toEqual(["Our policy"]);
    const html = render("Privacy", page);
    expect(html).not.toContain("Riverside Events Trust");
    expect(html).toContain('href="mailto:privacy@example.org"');
  });

  it("falls back to the settings' date when a body was saved as a minor correction without one", () => {
    const row = privacyRow({ privacyOperatorName: "Example", privacyUpdatedAt: new Date("2027-01-05T10:00:00Z"), privacyPolicyBody: "## Policy" });
    expect(resolvePrivacyPage(row).updated).toBe("5 January 2027");
  });
});
