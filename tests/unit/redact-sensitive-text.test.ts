import { describe, expect, it } from "vitest";
import { describeOperationalError, redactSensitiveText } from "@/lib/redactSensitiveText";
import { cpuMs } from "../helpers/cpuTime";

describe("redactSensitiveText", () => {
  it("removes email addresses and URLs from operator-facing text", () => {
    const result = redactSensitiveText("SMTP rejected person@example.com; retry https://example.test/reset?token=secret");

    expect(result).not.toContain("person@example.com");
    expect(result).not.toContain("token=secret");
    expect(result).toContain("[redacted email]");
    expect(result).toContain("[redacted URL]");
  });

  it("redacts in linear time, even long runs that look like part of an address", () => {
    for (const value of ["a@" + "a.".repeat(20_000), ".".repeat(40_000) + "@", "x".repeat(40_000), "a@".repeat(20_000), ("a@" + "b.".repeat(50)).repeat(400)]) {
      redactSensitiveText(value);
      // CPU time, so a busy machine's scheduling delay is not counted as backtracking.
      expect(cpuMs(() => redactSensitiveText(value)), value.slice(0, 6)).toBeLessThan(50);
    }
  });

  it("cuts very long text where no address or link is split", () => {
    const long = `${"word ".repeat(5_000)}person@example.com ${"x".repeat(1_000)}`;
    const result = redactSensitiveText(long);
    expect(result.length).toBeLessThanOrEqual(20_001);
    expect(result).not.toMatch(/person@|example\.com/);
    expect(result.endsWith("…")).toBe(true);
    // A cut in the middle of an address drops the partial value instead of showing it.
    const atCut = `${"y".repeat(19_990)} someone@example.org`;
    expect(redactSensitiveText(atCut)).not.toContain("someone");
    expect(redactSensitiveText("short person@example.com")).toBe("short [redacted email]");
  });

  it("never persists exception message text in operational summaries", () => {
    const error = Object.assign(new Error("person@example.test https://example.test/reset?token=secret"), { code: "ECONNRESET" });
    expect(describeOperationalError(error)).toBe("Error (ECONNRESET)");
    expect(describeOperationalError("secret-token")).toBe("Operation failed");
  });
});
