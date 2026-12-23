import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findSetting: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { instanceSetting: { findUnique: mocks.findSetting } } }));

import {
  DEFAULT_INSTANCE_BRANDING,
  instanceLogoFromKey,
  parseHomePath,
  parseInstanceName,
  peekInstanceBranding,
  resolveInstanceBranding,
} from "@/lib/instanceBranding";
import { getInstanceBranding, getInstanceHomePath, invalidateInstanceBranding } from "@/lib/instanceBrandingSettings";
import { emailBrandHeader, emailFooterHtml, emailSenderName } from "@/lib/email/brand";
import { isPublicDerivativeKey } from "@/lib/storage";

const uuid = "123e4567-e89b-42d3-a456-426614174000";
const logoKey = `instance/instance-logos/${uuid}.webp`;

beforeEach(() => {
  vi.clearAllMocks();
  invalidateInstanceBranding();
});

describe("parseHomePath", () => {
  it.each([
    "/example-org",
    "/example-org/spring-meetup",
    "/discover",
    "/example-org?ref=home",
    "/example-org#programme",
    "/caf%C3%A9-club",
    "  /example-org  ",
  ])("accepts the same-site path %s", (value) => {
    expect(parseHomePath(value)).toBe(value.trim());
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["the home page itself", "/"],
    ["the home page with a query", "/?x=1"],
    ["the home page with a fragment", "/#top"],
    ["protocol-relative", "//example.com"],
    ["protocol-relative with path", "//example.com/path"],
    ["backslash host", "/\\example.com"],
    ["leading backslash", "\\\\example.com"],
    ["backslash inside", "/a\\b"],
    ["absolute https URL", "https://example.com/"],
    ["javascript scheme", "javascript:alert(1)"],
    ["data scheme", "data:text/html,hi"],
    ["relative path", "example-org"],
    ["encoded slash makes //", "/%2F/example.com"],
    ["encoded slash at start", "/%2fexample.com"],
    ["encoded backslash", "/%5Cexample.com"],
    ["double-encoded slash", "/%252F/example.com"],
    ["encoded newline", "/a%0Ab"],
    ["encoded null", "/a%00"],
    ["malformed escape", "/100%"],
    ["space", "/a b"],
    ["tab", "/a\tb"],
    ["dot segment", "/../example-org"],
    ["encoded dot segment", "/%2e%2e/example-org"],
    ["single dot segment", "/./example-org"],
    ["API route", "/api/health"],
    ["API root", "/api"],
    ["Next assets", "/_next/static/x.js"],
    ["non-ASCII raw", "/café"],
    ["angle brackets", "/<script>"],
    ["too long", `/${"a".repeat(600)}`],
  ])("refuses %s", (_label, value) => {
    expect(parseHomePath(value)).toBeNull();
  });

  it("refuses null and undefined", () => {
    expect(parseHomePath(null)).toBeNull();
    expect(parseHomePath(undefined)).toBeNull();
  });
});

describe("parseInstanceName", () => {
  it("trims plain text and refuses control characters, bidi overrides and over-long names", () => {
    expect(parseInstanceName("  Example Events  ")).toBe("Example Events");
    expect(parseInstanceName("<b>Example</b> & Co")).toBe("<b>Example</b> & Co");
    expect(parseInstanceName("Line\nbreak")).toBeNull();
    expect(parseInstanceName("Evil‮eman")).toBeNull();
    expect(parseInstanceName("a".repeat(61))).toBeNull();
    expect(parseInstanceName("")).toBeNull();
  });
});

describe("resolveInstanceBranding", () => {
  it("is exactly Yuyu's branding with nothing saved", () => {
    expect(resolveInstanceBranding(null)).toEqual({ name: "Yuyu", custom: false, customName: false, logo: null, homePath: null });
    expect(resolveInstanceBranding({ instanceName: null, instanceLogoKey: null, instanceHomePath: null })).toEqual(DEFAULT_INSTANCE_BRANDING);
  });

  it("uses saved values", () => {
    expect(resolveInstanceBranding({ instanceName: "Example Events", instanceLogoKey: logoKey, instanceHomePath: "/example-org" })).toEqual({
      name: "Example Events",
      custom: true,
      customName: true,
      logo: { src: `/api/uploads/${logoKey}`, pngPath: `/api/instance-logo/${uuid}.png` },
      homePath: "/example-org",
    });
  });

  it("drops unsafe saved values instead of rendering them", () => {
    expect(resolveInstanceBranding({ instanceName: "Bad\u0007name", instanceLogoKey: "https://example.com/logo.png", instanceHomePath: "//example.com" })).toEqual(DEFAULT_INSTANCE_BRANDING);
    expect(instanceLogoFromKey(`organisations/org_1/organisation-logos/${uuid}.webp`)).toBeNull();
    expect(instanceLogoFromKey(`instance/instance-logos/../${uuid}.webp`)).toBeNull();
  });

  it("is custom with only a logo, keeping the Yuyu name", () => {
    expect(resolveInstanceBranding({ instanceName: null, instanceLogoKey: logoKey, instanceHomePath: null })).toMatchObject({ name: "Yuyu", custom: true, customName: false });
  });
});

describe("instance logo storage keys", () => {
  it("accepts only generated instance logo derivatives", () => {
    expect(isPublicDerivativeKey(logoKey)).toBe(true);
    expect(isPublicDerivativeKey(`instance/instance-logos/${uuid}.png`)).toBe(false);
    expect(isPublicDerivativeKey(`instance/other/${uuid}.webp`)).toBe(false);
    expect(isPublicDerivativeKey(`instance/instance-logos/../${uuid}.webp`)).toBe(false);
  });
});

describe("getInstanceBranding", () => {
  it("reads only the branding columns and caches until invalidated", async () => {
    mocks.findSetting.mockResolvedValue({ instanceName: "Example Events", instanceLogoKey: null, instanceHomePath: null });
    expect(await getInstanceBranding()).toMatchObject({ name: "Example Events", custom: true });
    await getInstanceBranding();
    expect(mocks.findSetting).toHaveBeenCalledTimes(1);
    expect(Object.keys(mocks.findSetting.mock.calls[0]![0].select).sort()).toEqual(["instanceHomePath", "instanceLogoKey", "instanceName"]);
    expect(peekInstanceBranding().name).toBe("Example Events");

    mocks.findSetting.mockResolvedValue(null);
    invalidateInstanceBranding();
    expect(await getInstanceBranding()).toEqual(DEFAULT_INSTANCE_BRANDING);
    expect(mocks.findSetting).toHaveBeenCalledTimes(2);
  });

  it("falls back to the default when the database cannot be read, and never throws", async () => {
    mocks.findSetting.mockRejectedValue(new Error("connection refused"));
    expect(await getInstanceBranding()).toEqual(DEFAULT_INSTANCE_BRANDING);
  });

  it("keeps the last known branding when a later read fails", async () => {
    mocks.findSetting.mockResolvedValueOnce({ instanceName: "Example Events", instanceLogoKey: null, instanceHomePath: null });
    await getInstanceBranding();
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(61_000);
      mocks.findSetting.mockRejectedValue(new Error("connection refused"));
      expect((await getInstanceBranding()).name).toBe("Example Events");
    } finally {
      vi.useRealTimers();
    }
  });

  it("peeks the default before anything is loaded", () => {
    expect(peekInstanceBranding()).toEqual(DEFAULT_INSTANCE_BRANDING);
  });
});

describe("getInstanceHomePath", () => {
  it("reads fresh each time and validates the saved path", async () => {
    mocks.findSetting.mockResolvedValue({ instanceHomePath: "/example-org" });
    expect(await getInstanceHomePath()).toBe("/example-org");
    mocks.findSetting.mockResolvedValue({ instanceHomePath: "//example.com" });
    expect(await getInstanceHomePath()).toBeNull();
    mocks.findSetting.mockResolvedValue(null);
    expect(await getInstanceHomePath()).toBeNull();
    mocks.findSetting.mockRejectedValue(new Error("down"));
    expect(await getInstanceHomePath()).toBeNull();
    expect(mocks.findSetting).toHaveBeenCalledTimes(4);
  });
});

describe("email branding", () => {
  const originalBase = process.env.NEXT_PUBLIC_BASE_URL;
  afterEach(() => {
    if (originalBase === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
    else process.env.NEXT_PUBLIC_BASE_URL = originalBase;
  });

  it("is Yuyu's header, footer and sign-off with nothing saved", () => {
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
    expect(emailBrandHeader()).toContain('src="https://events.example.test/brand/email-lockup.png"');
    expect(emailBrandHeader()).toContain('alt="Yuyu"');
    expect(emailFooterHtml()).toContain("This email was sent by Yuyu Events.");
    expect(emailFooterHtml()).toContain("Yuyu is free software under the GNU AGPL v3.0 only.");
    expect(emailFooterHtml()).not.toContain("All rights reserved");
    expect(emailSenderName()).toBe("Yuyu Events");
  });

  it("uses the instance name and PNG logo with an absolute address, escapes the name, and keeps the Yuyu credit", () => {
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test/";
    const branding = resolveInstanceBranding({ instanceName: "Example <Events> & \"Co\"", instanceLogoKey: logoKey, instanceHomePath: null });
    const header = emailBrandHeader(branding);
    expect(header).toContain(`src="https://events.example.test/api/instance-logo/${uuid}.png"`);
    expect(header).toContain('alt="Example &lt;Events&gt; &amp; &quot;Co&quot;"');
    expect(header).not.toContain("<Events>");
    const footer = emailFooterHtml(branding);
    expect(footer).toContain("This email was sent by Example &lt;Events&gt; &amp; &quot;Co&quot;.");
    expect(footer).toContain("Powered by Yuyu.");
    expect(emailSenderName(branding)).toBe("Example <Events> & \"Co\"");
  });

  it("never sends a custom logo with a localhost link: without a public address the name is shown", () => {
    delete process.env.NEXT_PUBLIC_BASE_URL;
    const branding = resolveInstanceBranding({ instanceName: "Example Events", instanceLogoKey: logoKey, instanceHomePath: null });
    const header = emailBrandHeader(branding);
    expect(header).not.toContain("<img");
    expect(header).toContain("Example Events");
  });
});
