import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadView: vi.fn(),
  loadSlides: vi.fn(),
  loadPublicSlides: vi.fn(),
  auth: vi.fn(),
  rateLimit: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound, useRouter: () => ({ refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/core/speakerPortalPublic", () => ({ loadSpeakerPortalView: mocks.loadView }));
vi.mock("@/lib/core/speakerPortal", () => ({ loadSpeakerSlidesForUser: mocks.loadSlides }));
vi.mock("@/lib/core/speakerSlidesPublic", () => ({ loadPublicSessionSlides: mocks.loadPublicSlides }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimitById: mocks.rateLimit, getClientIpFromHeaders: () => "203.0.113.9" }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("@/components/speaker-portal/SpeakerPortalBody", () => ({ SpeakerPortalBody: () => null }));

import SpeakerPortalPage, { dynamic, metadata } from "@/app/speaker/[token]/page";
import { GET as organiserSlides } from "@/app/api/events/[eventId]/speaker-slides/[resourceId]/route";
import { GET as publicSlides } from "@/app/api/session-resources/[resourceId]/route";

const TOKEN = "K".repeat(43);
const PDF = new TextEncoder().encode("%PDF-1.7 slides");

function expectAttachment(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("application/pdf");
  expect(response.headers.get("Content-Disposition")).toBe(`attachment; filename="talk (final).pdf"; filename*=UTF-8''talk%20(final).pdf`);
  expect(response.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Cache-Control")).toContain("no-store");
}

describe("/speaker/:token page", () => {
  beforeEach(() => {
    mocks.loadView.mockReset();
    mocks.notFound.mockClear();
  });

  it("is dynamic, never indexed and sends no referrer", () => {
    expect(dynamic).toBe("force-dynamic");
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe("no-referrer");
  });

  it("answers a malformed token with a 404 before any lookup", async () => {
    for (const token of ["short", `${"K".repeat(42)}!`, "K".repeat(44)]) {
      await expect(SpeakerPortalPage({ params: Promise.resolve({ token }) })).rejects.toThrow("NEXT_NOT_FOUND");
    }
    expect(mocks.loadView).not.toHaveBeenCalled();
  });

  it("answers an unknown, replaced, turned-off or closed link with a 404", async () => {
    mocks.loadView.mockResolvedValue(null);
    await expect(SpeakerPortalPage({ params: Promise.resolve({ token: TOKEN }) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.loadView).toHaveBeenCalledWith({ kind: "token", token: TOKEN }, "https://events.example.test");
  });
});

describe("slides downloads", () => {
  beforeEach(() => {
    mocks.loadSlides.mockReset();
    mocks.loadPublicSlides.mockReset();
    mocks.auth.mockReset();
    mocks.rateLimit.mockReset();
    mocks.rateLimit.mockResolvedValue(true);
  });

  it("gives organisers a sandboxed attachment and everyone else the same empty 404", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "u1" } });
    mocks.loadSlides.mockResolvedValueOnce({ body: PDF, contentType: "application/pdf", fileName: "talk (final).pdf" });
    const ok = await organiserSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ eventId: "e1", resourceId: "r1" }) });
    expectAttachment(ok);
    expect(mocks.loadSlides).toHaveBeenCalledWith("u1", "e1", "r1");

    mocks.auth.mockResolvedValue(null);
    mocks.loadSlides.mockResolvedValueOnce(null);
    const refused = await organiserSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ eventId: "e1", resourceId: "r1" }) });
    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe("");
    expect(mocks.loadSlides).toHaveBeenLastCalledWith(null, "e1", "r1");
  });

  it("serves shown slides publicly as a sandboxed attachment and hides everything else", async () => {
    mocks.loadPublicSlides.mockResolvedValueOnce({ body: PDF, fileName: "talk (final).pdf" });
    expectAttachment(await publicSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ resourceId: "r1" }) }));
    mocks.loadPublicSlides.mockResolvedValueOnce(null);
    const hidden = await publicSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ resourceId: "r2" }) });
    expect(hidden.status).toBe(404);
    expect(hidden.headers.get("Cache-Control")).toBe("no-store");
  });

  it("limits public downloads per client address before reading any file", async () => {
    mocks.rateLimit.mockResolvedValueOnce(false);
    const limited = await publicSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ resourceId: "r1" }) });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect(limited.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.rateLimit).toHaveBeenCalledWith("slidesDownload", "ip:203.0.113.9");
    expect(mocks.loadPublicSlides).not.toHaveBeenCalled();
  });

  it("sends the stored bytes unchanged, whole buffers and views alike", async () => {
    const backing = new Uint8Array([0, ...PDF, 0]);
    for (const body of [Uint8Array.from(PDF), backing.subarray(1, 1 + PDF.length)]) {
      mocks.loadPublicSlides.mockResolvedValueOnce({ body, fileName: "talk (final).pdf" });
      const response = await publicSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ resourceId: "r1" }) });
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF);
    }
  });

  it("answers a storage failure with a plain 500", async () => {
    mocks.loadPublicSlides.mockRejectedValueOnce(new Error("bucket down"));
    const failed = await publicSlides(new Request("https://events.example.test/x"), { params: Promise.resolve({ resourceId: "r3" }) });
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe("Internal Server Error");
  });
});
