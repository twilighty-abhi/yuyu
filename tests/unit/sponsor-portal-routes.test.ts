import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  loadView: vi.fn(),
  loadFile: vi.fn(),
  auth: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound, useRouter: () => ({ refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/core/sponsorPortalPublic", () => ({ loadSponsorPortalView: mocks.loadView }));
vi.mock("@/lib/core/sponsorPortal", () => ({ loadSponsorFileForUser: mocks.loadFile }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("@/app/actions/sponsor-portal", () => ({ submitSponsorProfile: vi.fn(), submitSponsorDeliverable: vi.fn() }));
vi.mock("@/components/feedback/ToastProvider", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

import SponsorPortalPage, { dynamic, metadata } from "@/app/sponsor/[token]/page";
import { GET as fileRoute } from "@/app/api/events/[eventId]/sponsor-files/[submissionId]/route";

const TOKEN = "S".repeat(43);

function view(overrides: Record<string, unknown> = {}) {
  return {
    contactName: "Ada Lovelace",
    organisationName: "Example Makers",
    eventTitle: "Robot Day",
    eventStart: "2030-03-14T10:00:00.000Z",
    eventEnd: "2030-03-14T16:00:00.000Z",
    timezone: "Europe/London",
    accentColor: null,
    closesAt: "2030-06-12T16:00:00.000Z",
    sponsor: { name: "Acme Robotics", tier: "GOLD", logoUrl: null, description: "We build robots.", websiteUrl: "https://acme.example.test", visibility: "PUBLISHED" },
    pending: null,
    lastDecision: null,
    deliverables: [
      { id: "d1", title: "Banner logo, vector", description: "For the stage banner", dueOn: "2030-01-10", requiresFile: true, state: "changes_requested", note: "", reviewNote: "Please send an SVG", file: { name: "logo.png", size: 2048 }, submittedAt: "2030-01-02T10:00:00.000Z" },
    ],
    shareKit: null,
    ...overrides,
  };
}

async function renderPage(token: string) {
  const element = (await SponsorPortalPage({ params: Promise.resolve({ token }) })) as ReactElement;
  return renderToStaticMarkup(element);
}

describe("/sponsor/:token page", () => {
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
    for (const token of ["short", `${"S".repeat(42)}!`, "S".repeat(44)]) {
      await expect(renderPage(token)).rejects.toThrow("NEXT_NOT_FOUND");
    }
    expect(mocks.loadView).not.toHaveBeenCalled();
  });

  it("answers an unknown, replaced, turned-off or closed link with a 404", async () => {
    mocks.loadView.mockResolvedValue(null);
    await expect(renderPage(TOKEN)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.loadView).toHaveBeenCalledWith(TOKEN, "https://events.example.test");
  });

  it("shows the contact their own sponsor, checklist and the organisers' note", async () => {
    mocks.loadView.mockResolvedValue(view());
    const html = await renderPage(TOKEN);
    expect(html).toContain("Acme Robotics at Robot Day");
    expect(html).toContain("Hello Ada Lovelace");
    expect(html).toContain("Banner logo, vector");
    expect(html).toContain("Please send an SVG");
    expect(html).toContain("0 of 1 done");
    expect(html).toContain("12 June 2030");
    expect(html).toContain("Your share kit appears here once");
    expect(html).not.toContain(TOKEN);
  });

  it("says a change is waiting and explains a declined one", async () => {
    mocks.loadView.mockResolvedValue(view({ pending: { logoUrl: null, description: "New text", websiteUrl: null, submittedAt: "2030-01-05T10:00:00.000Z" } }));
    expect(await renderPage(TOKEN)).toContain("Waiting for approval");
    mocks.loadView.mockResolvedValue(view({ lastDecision: { status: "REJECTED", note: "Logo too small", reviewedAt: "2030-01-06T10:00:00.000Z" } }));
    expect(await renderPage(TOKEN)).toContain("Logo too small");
  });
});

describe("GET /api/events/:eventId/sponsor-files/:submissionId", () => {
  const get = (eventId = "evt_1", submissionId = "sub_1") => fileRoute(new Request(`http://localhost/api/events/${eventId}/sponsor-files/${submissionId}`), { params: Promise.resolve({ eventId, submissionId }) });

  beforeEach(() => {
    mocks.loadFile.mockReset();
    mocks.auth.mockReset();
  });

  it("answers every refusal with the same empty, uncached 404", async () => {
    mocks.auth.mockResolvedValue(null);
    mocks.loadFile.mockResolvedValue(null);
    const response = await get();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.loadFile).toHaveBeenCalledWith(null, "evt_1", "sub_1");
  });

  it("serves the file only as a sandboxed, unsniffed, private attachment", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.loadFile.mockResolvedValue({ body: new TextEncoder().encode("<svg></svg>"), contentType: "image/svg+xml", fileName: "Logo (final).svg" });
    const response = await get();
    expect(response.status).toBe(200);
    expect(mocks.loadFile).toHaveBeenCalledWith("user_1", "evt_1", "sub_1");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="Logo (final).svg"; filename*=UTF-8''Logo%20(final).svg`);
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.text()).toBe("<svg></svg>");
  });

  it("does not reveal storage errors", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.loadFile.mockRejectedValue(new Error("s3 secret detail"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await get();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("s3");
    error.mockRestore();
  });
});
