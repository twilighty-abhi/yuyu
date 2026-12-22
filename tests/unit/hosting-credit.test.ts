import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOSTING_CREDIT,
  HOSTING_CREDIT_URL_MAX,
  isCustomHostingProviderName,
  parseHostingCreditUrl,
  resolveHostingCredit,
  type HostingCreditRow,
} from "@/lib/hostingCredit";

const row = (overrides: Partial<NonNullable<HostingCreditRow>> = {}): HostingCreditRow => ({
  hostingCreditEnabled: true,
  hostingCreditName: null,
  hostingCreditUrl: null,
  hostingCreditDescription: null,
  hostingCreditShowLogo: true,
  ...overrides,
});

const DEFAULT_RESOLVED = {
  enabled: true,
  name: DEFAULT_HOSTING_CREDIT.name,
  url: DEFAULT_HOSTING_CREDIT.url,
  logo: DEFAULT_HOSTING_CREDIT.logo,
  description: DEFAULT_HOSTING_CREDIT.description,
};

describe("resolveHostingCredit", () => {
  it("gives exactly the built-in credit when nothing is saved", () => {
    expect(resolveHostingCredit(null)).toEqual(DEFAULT_RESOLVED);
    // A saved row with only the column defaults (e.g. after other settings were saved) is the same.
    expect(resolveHostingCredit(row())).toEqual(DEFAULT_RESOLVED);
  });

  it("hides the credit when switched off, whatever else is saved", () => {
    expect(resolveHostingCredit(row({ hostingCreditEnabled: false, hostingCreditName: "Example Cloud" }))).toEqual({ enabled: false });
  });

  it("uses a custom provider's own name, link and a plain sentence, never the default link or logo", () => {
    expect(resolveHostingCredit(row({ hostingCreditName: "  Example Cloud  ", hostingCreditUrl: "https://cloud.example.org/" }))).toEqual({
      enabled: true,
      name: "Example Cloud",
      url: "https://cloud.example.org/",
      logo: null,
      description: ["This copy of Yuyu runs on Example Cloud."],
    });
    const noLink = resolveHostingCredit(row({ hostingCreditName: "Example Cloud" }));
    expect(noLink).toMatchObject({ name: "Example Cloud", url: null, logo: null });
  });

  it("keeps the default provider's logo only while the logo switch is on", () => {
    expect(resolveHostingCredit(row({ hostingCreditShowLogo: false }))).toMatchObject({ name: DEFAULT_HOSTING_CREDIT.name, logo: null });
    expect(resolveHostingCredit(row({ hostingCreditName: DEFAULT_HOSTING_CREDIT.name }))).toMatchObject({ logo: DEFAULT_HOSTING_CREDIT.logo });
  });

  it("uses a saved description and link for the default provider too", () => {
    expect(resolveHostingCredit(row({ hostingCreditDescription: "Run by our volunteers.", hostingCreditUrl: "https://example.org/hosting" }))).toMatchObject({
      name: DEFAULT_HOSTING_CREDIT.name,
      url: "https://example.org/hosting",
      description: ["Run by our volunteers."],
    });
  });

  it("drops unsafe saved values instead of rendering them", () => {
    const resolved = resolveHostingCredit(row({ hostingCreditName: "Example Cloud", hostingCreditUrl: "javascript:alert(1)", hostingCreditDescription: "line one\nline two" }));
    expect(resolved).toMatchObject({ name: "Example Cloud", url: null, description: ["This copy of Yuyu runs on Example Cloud."] });
    expect(resolveHostingCredit(row({ hostingCreditName: "Bad\u0000Name" }))).toEqual(DEFAULT_RESOLVED);
  });
});

describe("parseHostingCreditUrl", () => {
  it("accepts absolute https links and normalises them", () => {
    expect(parseHostingCreditUrl("https://example.org")).toBe("https://example.org/");
    expect(parseHostingCreditUrl("  HTTPS://Example.org/hosting?ref=yuyu  ")).toBe("https://example.org/hosting?ref=yuyu");
  });

  it("rejects other schemes, relative links, credentials and whitespace", () => {
    for (const value of [
      "http://example.org",
      "javascript:alert(1)",
      "data:text/html,hi",
      "//example.org",
      "/about",
      "example.org",
      "https://user:pass@example.org/",
      "https://exa mple.org/",
      "https://example.org/\u0000",
      "",
      null,
      undefined,
    ]) {
      expect(parseHostingCreditUrl(value), String(value)).toBeNull();
    }
    expect(parseHostingCreditUrl(`https://example.org/${"a".repeat(HOSTING_CREDIT_URL_MAX)}`)).toBeNull();
  });
});

describe("isCustomHostingProviderName", () => {
  it("treats blank and the default name as the default provider", () => {
    expect(isCustomHostingProviderName(null)).toBe(false);
    expect(isCustomHostingProviderName("   ")).toBe(false);
    expect(isCustomHostingProviderName(DEFAULT_HOSTING_CREDIT.name)).toBe(false);
    expect(isCustomHostingProviderName("Example Cloud")).toBe(true);
  });
});
