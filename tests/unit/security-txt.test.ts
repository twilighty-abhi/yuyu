import { describe, expect, it } from "vitest";
import { parseSecurityContact, securityTxt, SECURITY_CONTACT_URL } from "@/lib/securityTxt";
import { GET } from "@/app/.well-known/security.txt/route";

describe("/.well-known/security.txt", () => {
  const now = new Date("2026-12-29T15:30:00Z");

  it("names the repository's private vulnerability reporting, never an email address", () => {
    const text = securityTxt("https://events.example.test", now);
    expect(text).toContain(`Contact: ${SECURITY_CONTACT_URL}\n`);
    expect(SECURITY_CONTACT_URL).toBe("https://github.com/twilighty-abhi/yuyu/security/advisories/new");
    expect(text).not.toMatch(/mailto:|@[a-z0-9-]+\./i);
    expect(text).toContain("Preferred-Languages: en\n");
    expect(text).toContain("Policy: https://github.com/twilighty-abhi/yuyu/blob/main/CONTRIBUTING.md#security-issues\n");
  });

  it("expires within a year and is canonical on the public address", () => {
    const text = securityTxt("https://events.example.test/", now);
    const expires = new Date(/^Expires: (.+)$/m.exec(text)![1]!);
    expect(expires.getTime() - now.getTime()).toBeGreaterThan(300 * 24 * 60 * 60_000);
    expect(expires.getTime() - now.getTime()).toBeLessThan(365 * 24 * 60 * 60_000);
    expect(text).toMatch(/^Expires: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
    expect(text).toContain("Canonical: https://events.example.test/.well-known/security.txt\n");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("leaves Canonical out without a usable public address", () => {
    for (const base of [undefined, "", "not a url", "javascript:alert(1)", "http://events.example.test"]) expect(securityTxt(base, now)).not.toContain("Canonical:");
  });

  it("lets an operator publish their own contact, https or mailto only", () => {
    const own = securityTxt("https://events.example.test", now, " https://security.example.org/report ");
    expect(own).toContain("Contact: https://security.example.org/report\n");
    expect(own).not.toContain(SECURITY_CONTACT_URL);
    expect(own).not.toContain("Policy:");
    expect(securityTxt(undefined, now, "mailto:security@example.org")).toContain("Contact: mailto:security@example.org\n");
    for (const bad of ["", "   ", "http://security.example.org", "https://user:pw@example.org/", "javascript:alert(1)", "mailto:not an address", "security@example.org", "https://ex ample.org"]) {
      expect(parseSecurityContact(bad), bad).toBeNull();
      expect(securityTxt(undefined, now, bad)).toContain(`Contact: ${SECURITY_CONTACT_URL}\n`);
    }
  });

  it("is served as plain text", async () => {
    const response = GET();
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    await expect(response.text()).resolves.toContain("Contact: ");
  });
});
