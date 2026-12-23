import { beforeEach, describe, expect, it } from "vitest";
import { cachedRender, clearRenderCaches, readRenderCache, renderCacheKey, withHeavyImageSlot, writeRenderCache } from "@/lib/imageWork";

beforeEach(() => clearRenderCaches());

describe("heavy image work", () => {
  it("runs at most two heavy jobs at once and runs every job", async () => {
    let running = 0;
    let peak = 0;
    const job = (value: number) => withHeavyImageSlot(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return value;
    });
    await expect(Promise.all(Array.from({ length: 8 }, (_, index) => job(index)))).resolves.toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBe(2);
  });

  it("frees the slot when a job fails", async () => {
    await expect(withHeavyImageSlot(async () => { throw new Error("bad image"); })).rejects.toThrow("bad image");
    await expect(Promise.all([withHeavyImageSlot(async () => 1), withHeavyImageSlot(async () => 2)])).resolves.toEqual([1, 2]);
  });

  it("renders once per key and evicts the least recently used entries beyond the bounds", async () => {
    const options = { maxEntries: 2, maxBytes: 1024, ttlMs: 60_000 };
    let renders = 0;
    const render = (text: string) => cachedRender("test", renderCacheKey({ text }), options, async () => { renders += 1; return Buffer.from(text); });
    await render("a");
    await render("a");
    expect(renders).toBe(1);
    await render("b");
    await render("a"); // a is now the most recent
    await render("c"); // evicts b
    expect(readRenderCache("test", renderCacheKey({ text: "a" }))).not.toBeNull();
    expect(readRenderCache("test", renderCacheKey({ text: "b" }))).toBeNull();
    writeRenderCache("test", "huge", Buffer.alloc(2048), options);
    expect(readRenderCache("test", "huge")).toBeNull();
  });

  it("keys on every input", () => {
    expect(renderCacheKey({ name: "Ada", template: null })).not.toBe(renderCacheKey({ name: "Ada", template: { v: 2 } }));
    expect(renderCacheKey({ name: "Ada" })).toBe(renderCacheKey({ name: "Ada" }));
  });
});
