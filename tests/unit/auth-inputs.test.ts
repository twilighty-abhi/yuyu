import { beforeEach, describe, expect, it, vi } from "vitest";
import { newPasswordSchema } from "@/lib/passwordPolicy";
import { safeAuthRedirect } from "@/lib/authRedirect";
const mocks = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
import { hasRecentAuthentication } from "@/lib/reauth";
beforeEach(() => vi.clearAllMocks());
describe("auth inputs", () => {
  it("requires stronger new passwords without restricting legacy sign-in", () => {
    expect(newPasswordSchema.safeParse("short-pass").success).toBe(false);
    expect(newPasswordSchema.safeParse("longer-passphrase").success).toBe(true);
  });
  it("enforces bcrypt's byte limit for ASCII and Unicode", () => {
    expect(newPasswordSchema.safeParse("a".repeat(72)).success).toBe(true);
    expect(newPasswordSchema.safeParse("a".repeat(73)).success).toBe(false);
    expect(newPasswordSchema.safeParse("😀".repeat(18)).success).toBe(true);
    expect(newPasswordSchema.safeParse("😀".repeat(19)).success).toBe(false);
  });
  it.each(["//evil.test", "/\\evil.test", "/\n/evil.test", "https://evil.test", "javascript:alert(1)"])("rejects redirect %j", (path) => {
    expect(safeAuthRedirect(path)).toBe("/dashboard");
  });
  it.each(["/.//evil.test", "/..//evil.test", "/x/..//evil.test/path?q=1", "/././/evil.test", "/%2e//evil.test", "/.%2E//evil.test", "/./%2e//evil.test/x"])(
    "rejects redirect %j, which dot-segment removal turns into a protocol-relative URL",
    (path) => {
      const result = safeAuthRedirect(path);
      expect(result).toBe("/dashboard");
      expect(new URL(result, "https://events.example.test/login").origin).toBe("https://events.example.test");
    },
  );
  it("keeps dot segments that stay on this site", () => {
    expect(safeAuthRedirect("/dashboard/acme/../other?tab=guests#top")).toBe("/dashboard/other?tab=guests#top");
  });
  it("preserves local invitation destinations", () => {
    expect(safeAuthRedirect("/join/org/example?from=login")).toBe("/join/org/example?from=login");
  });
  it.each([NaN, Infinity, Date.now() + 60_000, Date.now() - 601_000])("rejects invalid freshness %s", async (authenticatedAt) => {
    mocks.auth.mockResolvedValue({ user: { id: "u" }, authenticatedAt });
    expect(await hasRecentAuthentication()).toBe(false);
  });
  it("rejects anonymous sessions even with fresh timestamps", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "" }, authenticatedAt: Date.now() });
    expect(await hasRecentAuthentication()).toBe(false);
  });
});
