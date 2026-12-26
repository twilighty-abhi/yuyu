import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LegalPage } from "@/components/legal/LegalPage";
import {
  BASE_PRIVACY_NOTICE,
  BASE_PRIVACY_SECTIONS,
  BASE_PRIVACY_UPDATED,
  DEFAULT_PRIVACY_CHILDREN_TEXT,
  isPlainPrivacyName,
  isPlainPrivacyText,
  parsePrivacyContactEmail,
  privacyParagraphs,
  resolvePrivacyPolicy,
  type PrivacySettingsRow,
} from "@/lib/privacyPolicy";

const ORIGINAL_CHILDREN = "Yuyu is not designed for children. If you are below the age at which you can consent to the use of your personal information where you live, a parent or guardian should register for you. Organisers running events for children are responsible for obtaining any parental consent the law requires.";
const ORIGINAL_CONTACT = "For questions or requests about your information, contact the operator of this instance. For anything about a particular event, contact the organiser shown on the event page.";

const row = (overrides: Partial<NonNullable<PrivacySettingsRow>> = {}): PrivacySettingsRow => ({
  privacyOperatorName: null,
  privacyContactEmail: null,
  privacyChildrenEnabled: false,
  privacyChildrenText: null,
  privacyUpdatedAt: null,
  ...overrides,
});

const section = (policy: ReturnType<typeof resolvePrivacyPolicy>, id: string) => policy.sections.find((entry) => entry.id === id)!;
const render = (policy: ReturnType<typeof resolvePrivacyPolicy>) =>
  renderToStaticMarkup(createElement(LegalPage, { current: "privacy", title: "Privacy", updated: policy.updated, notice: policy.notice, sections: policy.sections }));

describe("privacy page with nothing saved", () => {
  it("keeps the built-in wording byte for byte (changing it must be deliberate)", () => {
    expect(createHash("sha256").update(JSON.stringify(BASE_PRIVACY_SECTIONS)).digest("hex")).toBe("3f8c53542550e53766ffc5952f1b051128ede6e1d87c26f4b83d06f9b8aaf0f2");
    expect(BASE_PRIVACY_UPDATED).toBe("26 December 2026");
  });

  it.each([
    ["no settings row", null],
    ["an untouched row", row()],
    ["blank values with the children's section off", row({ privacyOperatorName: "   ", privacyContactEmail: "", privacyChildrenText: "Ignored while off.", privacyUpdatedAt: new Date("2027-01-05T00:00:00Z") })],
    ["only unsafe saved values", row({ privacyOperatorName: "Line\nbreak", privacyContactEmail: "not-an-address" })],
  ])("is exactly today's policy with %s", (_label, settings) => {
    const policy = resolvePrivacyPolicy(settings);
    expect(policy).toEqual({ updated: BASE_PRIVACY_UPDATED, notice: BASE_PRIVACY_NOTICE, sections: BASE_PRIVACY_SECTIONS });
    expect(section(policy, "children").body).toBe(ORIGINAL_CHILDREN);
    expect(section(policy, "contact").body).toBe(ORIGINAL_CONTACT);
    const html = render(policy);
    expect(html).toContain("Yuyu is not designed for children.");
    expect(html).toContain("Last updated 26 December 2026");
  });

  it("never hands out the shared constant for mutation", () => {
    const policy = resolvePrivacyPolicy(null);
    policy.sections[0]!.title = "Changed";
    expect(BASE_PRIVACY_SECTIONS[0]!.title).toBe("Who is responsible");
  });
});

describe("privacy page with operator settings", () => {
  it("names the operator and the contact address", () => {
    const policy = resolvePrivacyPolicy(row({ privacyOperatorName: "Riverside Events Trust", privacyContactEmail: "Privacy@Riverside.example", privacyUpdatedAt: new Date("2027-01-05T10:00:00Z") }));
    expect(section(policy, "who-is-responsible").body).toEqual([
      (BASE_PRIVACY_SECTIONS[0]!.body as string[])[0],
      "This instance is run by Riverside Events Trust.",
      ...(BASE_PRIVACY_SECTIONS[0]!.body as string[]).slice(1),
    ]);
    expect(section(policy, "contact").body).toBe("For questions or requests about your information, contact the operator of this instance, Riverside Events Trust, at privacy@riverside.example. For anything about a particular event, contact the organiser shown on the event page.");
    expect(section(policy, "children").body).toBe(ORIGINAL_CHILDREN);
    expect(policy.updated).toBe("5 January 2027");
  });

  it("uses the contact address without a name", () => {
    const policy = resolvePrivacyPolicy(row({ privacyContactEmail: "dpo@example.org" }));
    expect(section(policy, "who-is-responsible")).toEqual(BASE_PRIVACY_SECTIONS[0]);
    expect(section(policy, "contact").body).toContain("contact the operator of this instance, at dpo@example.org.");
    expect(policy.updated).toBe(BASE_PRIVACY_UPDATED);
  });

  it("replaces the children's section with the built-in text when enabled without text", () => {
    const policy = resolvePrivacyPolicy(row({ privacyChildrenEnabled: true }));
    const body = section(policy, "children").body as string[];
    expect(body).toEqual(privacyParagraphs(DEFAULT_PRIVACY_CHILDREN_TEXT));
    expect(body.length).toBeGreaterThanOrEqual(4);
    const text = body.join(" ");
    for (const topic of ["guardian", "consent", "answers", "deleted", "check-ins", "age limit"]) expect(text).toContain(topic);
    expect(render(policy)).not.toContain("Yuyu is not designed for children.");
    // Everything else is unchanged.
    expect(policy.sections.filter((entry) => entry.id !== "children")).toEqual(BASE_PRIVACY_SECTIONS.filter((entry) => entry.id !== "children"));
  });

  it("uses the operator's own text as escaped plain-text paragraphs", () => {
    const policy = resolvePrivacyPolicy(row({ privacyChildrenEnabled: true, privacyChildrenText: "First line\ncontinues <b>here</b>.\r\n\r\nSecond & last." }));
    expect(section(policy, "children").body).toEqual(["First line continues <b>here</b>.", "Second & last."]);
    const html = render(policy);
    expect(html).toContain("First line continues &lt;b&gt;here&lt;/b&gt;.");
    expect(html).not.toContain("<b>here</b>");
  });

  it("escapes the operator name in the rendered page", () => {
    expect(render(resolvePrivacyPolicy(row({ privacyOperatorName: "<script>x</script>" })))).not.toContain("<script>x</script>");
  });

  it("shows the base date when the saved date is older", () => {
    expect(resolvePrivacyPolicy(row({ privacyOperatorName: "Example", privacyUpdatedAt: new Date("2020-01-01T00:00:00Z") })).updated).toBe(BASE_PRIVACY_UPDATED);
  });
});

describe("privacy setting validation", () => {
  it("accepts plain addresses only", () => {
    expect(parsePrivacyContactEmail(" Privacy@Example.org ")).toBe("privacy@example.org");
    for (const bad of ["", "no-at", "a@b", "Name <a@example.org>", "a b@example.org", "a@example.org\nBcc: x@example.org", `${"a".repeat(250)}@example.org`]) {
      expect(parsePrivacyContactEmail(bad)).toBeNull();
    }
  });

  it("refuses control characters in the name, and all but line breaks in the text", () => {
    expect(isPlainPrivacyName("Riverside Events Trust")).toBe(true);
    expect(isPlainPrivacyName("Two\nlines")).toBe(false);
    expect(isPlainPrivacyText("One.\n\nTwo.\r\n")).toBe(true);
    expect(isPlainPrivacyText("Bell\u0007")).toBe(false);
  });
});
