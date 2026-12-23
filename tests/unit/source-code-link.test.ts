import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventFooterLinks } from "@/components/chrome/SiteFooter";
import { SourceCodeUrlProvider, useSourceCodeUrl } from "@/components/chrome/SourceCodeLink";
import { validateRuntimeEnvironment } from "@/lib/env";
import { resolveHostingCredit } from "@/lib/hostingCredit";
import { GITHUB_URL, parseSourceCodeUrl, resolveSourceCodeUrl } from "@/lib/openSource";

describe("source code link (AGPL-3.0 section 13)", () => {
  it("defaults to the official repository when SOURCE_CODE_URL is unset or blank", () => {
    expect(GITHUB_URL).toBe("https://github.com/twilighty-abhi/yuyu");
    expect(resolveSourceCodeUrl(undefined)).toBe(GITHUB_URL);
    expect(resolveSourceCodeUrl("   ")).toBe(GITHUB_URL);
  });

  it("uses an operator's absolute https address", () => {
    expect(resolveSourceCodeUrl("  https://git.example.org/club/yuyu  ")).toBe("https://git.example.org/club/yuyu");
    expect(parseSourceCodeUrl("https://example.org/releases/yuyu-1.0.tar.gz")).toBe("https://example.org/releases/yuyu-1.0.tar.gz");
  });

  it.each([
    "http://git.example.org/yuyu",
    "javascript:alert(1)",
    "data:text/html,hi",
    "//git.example.org/yuyu",
    "/source",
    "https://user:pass@git.example.org/yuyu",
    "https://git.example.org/yu yu",
    "https://git.example.org/\nyuyu",
    `https://example.org/${"a".repeat(2100)}`,
  ])("refuses %j", (value) => {
    expect(parseSourceCodeUrl(value)).toBeNull();
    expect(resolveSourceCodeUrl(value)).toBe(GITHUB_URL);
  });

  it("is offered in the event footer, separately from the hosting credit", () => {
    const html = renderToStaticMarkup(createElement(EventFooterLinks, { credit: { enabled: false }, sourceCodeUrl: "https://git.example.org/club/yuyu" }));
    expect(html).toContain('<a href="https://git.example.org/club/yuyu" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain(">Source code</a>");
    const fallback = renderToStaticMarkup(createElement(EventFooterLinks, { credit: resolveHostingCredit(null) }));
    expect(fallback).toContain(`<a href="${GITHUB_URL}" target="_blank" rel="noopener noreferrer"`);
  });

  it("reaches client components through the provider, and falls back to the repository without one", () => {
    function Probe() {
      return createElement("span", null, useSourceCodeUrl());
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe(`<span>${GITHUB_URL}</span>`);
    expect(renderToStaticMarkup(createElement(SourceCodeUrlProvider, { value: "https://git.example.org/x", children: createElement(Probe) }))).toBe("<span>https://git.example.org/x</span>");
  });

  it("is wired into the root layout from the runtime variable, the site footer and the account menu", () => {
    const layout = readFileSync("app/layout.tsx", "utf8");
    expect(layout).toContain("resolveSourceCodeUrl(process.env.SOURCE_CODE_URL)");
    expect(layout).toContain("<SourceCodeUrlProvider value={sourceCodeUrl}>");
    expect(layout).not.toContain("NEXT_PUBLIC_SOURCE_CODE_URL");
    for (const file of ["components/chrome/SiteFooter.tsx", "components/chrome/AppShell.tsx"]) {
      const source = readFileSync(file, "utf8");
      expect(source).toContain("useSourceCodeUrl()");
      expect(source).toMatch(/<a href=\{sourceCodeUrl\}[^>]*>Source code<\/a>/);
    }
  });
});

describe("SOURCE_CODE_URL in production", () => {
  const original = { ...process.env };
  beforeEach(() => {
    const generated = () => randomBytes(32).toString("base64");
    Object.assign(process.env, {
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://user:pass@db.example.test/yuyu?sslmode=require&sslaccept=strict",
      AUTH_SECRET: generated(), CRON_SECRET: generated(), HEALTHCHECK_SECRET: generated(),
      NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: generated(), MFA_ENCRYPTION_KEY: generated(),
      AUTH_URL: "https://events.example.test", NEXT_PUBLIC_BASE_URL: "https://events.example.test",
      REDIS_URL: "rediss://redis.example.test", TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
      S3_BUCKET: "private-assets", S3_REGION: "us-east-1",
    });
    delete process.env.CI;
    delete process.env.ALLOW_INSECURE_PRODUCTION_TESTS;
  });
  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
    Object.assign(process.env, original);
  });

  it("is optional, and accepts a blank value or an https address", () => {
    delete process.env.SOURCE_CODE_URL;
    expect(validateRuntimeEnvironment).not.toThrow();
    process.env.SOURCE_CODE_URL = "";
    expect(validateRuntimeEnvironment).not.toThrow();
    process.env.SOURCE_CODE_URL = "https://git.example.org/club/yuyu";
    expect(validateRuntimeEnvironment).not.toThrow();
  });

  it("refuses to start with an address the footer would not link", () => {
    process.env.SOURCE_CODE_URL = "http://git.example.org/club/yuyu";
    expect(validateRuntimeEnvironment).toThrow(/SOURCE_CODE_URL/);
  });
});
