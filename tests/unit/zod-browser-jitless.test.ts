import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * In the browser, @/lib/zod turns off Zod's JIT so Zod never probes
 * `new Function("")`, which the strict CSP reports as a violation. On the
 * server (no CSP) the JIT stays on.
 */

afterEach(async () => {
  delete (globalThis as { window?: unknown }).window;
  // Zod's config is global to the zod package, which module resets may not reload.
  const { z } = await import("@/lib/zod");
  z.config({ jitless: undefined });
  vi.resetModules();
});

describe("@/lib/zod in the browser", () => {
  it("is jitless when loaded in a browser, and leaves the server default alone", async () => {
    vi.resetModules();
    const server = await import("@/lib/zod");
    expect(server.z.config().jitless).toBeFalsy();

    vi.resetModules();
    (globalThis as { window?: unknown }).window = {};
    const browser = await import("@/lib/zod");
    expect(browser.z.config().jitless).toBe(true);
    // Parsing still works without the JIT.
    expect(browser.z.object({ name: browser.z.string() }).parse({ name: "Ada" })).toEqual({ name: "Ada" });
  });
});
