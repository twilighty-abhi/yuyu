import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));

vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit }));

import { proxy } from "@/proxy";

/** Every page carries a per-request CSP nonce, so none is stored (proxy.ts). */
const PAGE_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate, no-transform";

beforeEach(() => {
  mocks.checkRateLimit.mockResolvedValue(true);
  process.env.ALLOWED_EMBED_ORIGINS = "https://host.example.test";
});

describe("embedding response headers", () => {
  it("permits framing only on the dedicated embed route", async () => {
    const embedded = await proxy(new NextRequest("https://events.example.test/embed/acme/launch"));
    expect(embedded.headers.get("content-security-policy")).toContain("frame-ancestors https://host.example.test");
    expect(embedded.headers.get("x-frame-options")).toBeNull();

    const eventPage = await proxy(new NextRequest("https://events.example.test/acme/launch"));
    expect(eventPage.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(eventPage.headers.get("x-frame-options")).toBe("DENY");
    expect(eventPage.headers.get("cache-control")).toContain("no-transform");
  });
});

describe("capability page caching", () => {
  it("marks ticket, team, submission, and attendance confirmation pages no-store and leaves other pages alone", async () => {
    for (const path of ["/ticket/abc123", "/team/" + "t".repeat(43), "/acme/launch/team/" + "j".repeat(43), "/submit/" + "s".repeat(43), "/attend/" + "a".repeat(43), "/sponsor/" + "p".repeat(43), "/sponsor/booth/" + "b".repeat(22), "/out/sponsor/ckl2sponsor0000000000001", "/speaker/" + "k".repeat(43), "/email/preferences/u1." + "p".repeat(60), "/account/submissions/evt_123", "/account/speaking/spk_123"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("no-store");
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-transform");
    }
    for (const path of ["/acme/launch", "/acme/launch/team", "/acme/launch/schedule", "/acme/launch/results", "/acme/launch/projects", "/accounting", "/joined", "/acme/launch/attend", "/attendance", "/acme/launch/sponsor", "/sponsors", "/acme/launch/speakers", "/speakers", "/acme/email"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("marks the PIN venue check-in station no-store, and not the help article about it", async () => {
    for (const path of ["/acme/launch/check-in", "/acme/launch/check-in/"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-store");
    }
    for (const path of ["/help/check-in/door-station", "/acme/launch/check-in-guide"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("marks call-for-speakers manage links no-store but leaves the public call page alone", async () => {
    for (const path of ["/proposal/" + "p".repeat(43), "/proposal/" + "p".repeat(43) + "/"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-store");
    }
    for (const path of ["/acme/launch/call-for-speakers", "/proposals"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("marks \"Now and next\" display links no-store but leaves the public screen and its help alone", async () => {
    for (const path of ["/display/" + "d".repeat(43), "/display/" + "d".repeat(43) + "/"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-store");
    }
    for (const path of ["/acme/launch/now", "/help/event-page/now-and-next", "/displays"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("marks door registration links no-store but leaves the event page alone", async () => {
    for (const path of ["/acme/launch/door?k=" + "k".repeat(43), "/acme/launch/door/"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-store");
    }
    for (const path of ["/acme/launch", "/acme/doors", "/help/check-in/on-the-spot-registration"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("marks personal feedback and certificate-claim links no-store", async () => {
    for (const path of [
      "/acme/launch/feedback?t=" + "t".repeat(25),
      "/acme/launch/feedback/",
      "/acme/launch/feedback/certificate?c=signed.claim",
    ]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-store");
    }
    for (const path of ["/acme/launch/feedback-guide", "/help/feedback"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("marks signed-in areas, invitations, and reset/verify links no-store", async () => {
    for (const path of [
      "/dashboard/acme",
      "/dashboard",
      "/account",
      "/super-admin/users",
      "/super-admin-mfa",
      "/join/org/" + "o".repeat(43),
      "/join/event-collaborator/" + "c".repeat(43),
      "/reset-password?token=x",
      "/verify-email?token=x",
      "/login",
    ]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("private");
      expect(response.headers.get("cache-control"), path).toContain("no-store");
    }
  });

  it("marks any response no-store for a signed-in request, share images included", async () => {
    // Pages are never stored anyway; a share image is stored only without a session.
    const noStore = async (cookie: string) =>
      (await proxy(new NextRequest("https://events.example.test/acme/launch/opengraph-image", { headers: { cookie } }))).headers.get("cache-control")?.includes("no-store") ?? false;
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    for (const cookie of ["yuyu.session-token.v2=abc", "yuyu.session-token.v2.0=abc"]) expect(await noStore(cookie), cookie).toBe(true);
    // HTTPS deployments use only the __Host- name; a leftover unprefixed cookie is not a session.
    vi.stubEnv("AUTH_URL", "https://events.example.test");
    for (const cookie of ["__Host-yuyu.session-token.v2=abc", "__Host-yuyu.session-token.v2.1=abc"]) expect(await noStore(cookie), cookie).toBe(true);
    for (const cookie of ["yuyu.session-token.v2=abc", "__Secure-yuyu.session-token.v2.0=abc", "__Host-yuyu.session-token.v2.x=abc"]) expect(await noStore(cookie), cookie).toBe(false);
    vi.unstubAllEnvs();
    const other = await proxy(new NextRequest("https://events.example.test/acme/launch/opengraph-image", { headers: { cookie: "theme=dark" } }));
    expect(other.headers.get("cache-control")).toBeNull();
  });
});

describe("public page caching", () => {
  it("never stores a page that carries a CSP nonce: landing, discovery, help, event pages and not-found paths", async () => {
    for (const path of ["/", "/discover", "/help", "/help/check-in/door-station", "/acme", "/acme/launch", "/acme/g/science-weekend", "/no-such-page", "/acme/launch/nothing-here"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("content-security-policy"), path).toMatch(/'nonce-[^']+'/);
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("leaves the /.well-known/ files their own caching", async () => {
    for (const path of ["/.well-known/security.txt", "/.well-known/apple-app-site-association", "/.well-known/assetlinks.json", "/.well-known/oauth-authorization-server"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBeNull();
    }
  });
});

describe("caching of files and generated images", () => {
  it("never lets the service worker be cached after a deployment", async () => {
    const response = await proxy(new NextRequest("https://events.example.test/sw.js"));
    expect(response.headers.get("cache-control")).toBe("no-cache, no-store, must-revalidate, no-transform");
  });

  it("leaves Next's own caching on public files and share images", async () => {
    for (const path of ["/robots.txt", "/sitemap.xml", "/manifest.webmanifest", "/icon.svg", "/brand/email-lockup.png", "/landing/hero-cover-dots.svg", "/acme/launch/opengraph-image", "/acme/launch/twitter-image", "/acme/i/inst_1/opengraph-image"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBeNull();
    }
  });

  it("still marks them no-store for a signed-in request", async () => {
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    const response = await proxy(new NextRequest("https://events.example.test/acme/launch/opengraph-image", { headers: { cookie: "yuyu.session-token.v2=abc" } }));
    expect(response.headers.get("cache-control")).toContain("no-store");
    vi.unstubAllEnvs();
  });
});

describe("cross-origin isolation and content policy", () => {
  it("keeps pages out of other sites' windows and resource loads", async () => {
    const page = await proxy(new NextRequest("https://events.example.test/acme/launch"));
    expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(page.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("leaves the embed route, email images and share images loadable elsewhere", async () => {
    const embedded = await proxy(new NextRequest("https://events.example.test/embed/acme/launch"));
    expect(embedded.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(embedded.headers.get("cross-origin-resource-policy")).toBeNull();
    for (const path of ["/brand/email-lockup.png", "/acme/launch/opengraph-image"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cross-origin-resource-policy"), path).toBeNull();
    }
  });

  it("lets page scripts connect only to this origin", async () => {
    const page = await proxy(new NextRequest("https://events.example.test/acme/launch"));
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("connect-src 'self';");
    expect(csp).not.toMatch(/connect-src[^;]*https:/);
  });

  it("gives an organisation whose slug starts with api the page headers", async () => {
    const response = await proxy(new NextRequest("https://events.example.test/apidays/launch"));
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });
});
