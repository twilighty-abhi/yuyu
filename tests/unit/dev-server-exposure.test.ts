import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("development server exposure", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("listens on the loopback interface unless asked otherwise", () => {
    const scripts = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts.dev).toMatch(/next dev -H 127\.0\.0\.1$/);
  });

  it("allows Cloudflare quick-tunnel hosts only when NEXT_DEV_ALLOWED_ORIGINS lists them", async () => {
    vi.stubEnv("NEXT_DEV_ALLOWED_ORIGINS", "");
    const plain = (await import("../../next.config")).default;
    expect(plain.allowedDevOrigins).toEqual(["127.0.0.1"]);

    vi.resetModules();
    vi.stubEnv("NEXT_DEV_ALLOWED_ORIGINS", "*.trycloudflare.com, 192.168.1.6");
    const tunnel = (await import("../../next.config")).default;
    expect(tunnel.allowedDevOrigins).toEqual(["127.0.0.1", "*.trycloudflare.com", "192.168.1.6"]);
  });
});
