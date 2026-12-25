import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEVELOPER_DOCS_URL } from "@/lib/openSource";

describe("developer docs link", () => {
  it("is the fixed public developer wiki address, the same on every instance", () => {
    expect(DEVELOPER_DOCS_URL).toBe("https://yuyu-wiki.hi-480.workers.dev/");
    const url = new URL(DEVELOPER_DOCS_URL);
    expect(url.protocol).toBe("https:");
    // A constant, not a setting: nothing reads it from the environment.
    expect(readFileSync("lib/env.ts", "utf8")).not.toContain("DEVELOPER_DOCS");
  });

  it.each(["components/chrome/SiteFooter.tsx", "components/chrome/AppShell.tsx", "components/landing/about/AboutPage.tsx"])(
    "is linked from %s in a new tab without leaking the opener",
    (file) => {
      const source = readFileSync(file, "utf8");
      expect(source).toContain('href={DEVELOPER_DOCS_URL} target="_blank" rel="noopener noreferrer"');
    },
  );

  it("labels the footer and account menu links Developer docs", () => {
    for (const file of ["components/chrome/SiteFooter.tsx", "components/chrome/AppShell.tsx"]) {
      expect(readFileSync(file, "utf8")).toContain(">Developer docs</a>");
    }
  });
});
