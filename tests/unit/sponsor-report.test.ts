import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  recordClick: vi.fn(),
  after: vi.fn(),
  auth: vi.fn(),
  loadPortalView: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("@/lib/sponsorOutTarget", () => ({ resolveSponsorOutTarget: mocks.resolve }));
vi.mock("@/lib/sponsorStats", () => ({ recordSponsorClick: mocks.recordClick }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound, useRouter: () => ({ refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/core/sponsorPortalPublic", () => ({ loadSponsorPortalView: mocks.loadPortalView }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("@/app/actions/sponsor-portal", () => ({ submitSponsorProfile: vi.fn(), submitSponsorDeliverable: vi.fn(), addSponsorStaff: vi.fn(), removeSponsorStaffFromPortal: vi.fn() }));
vi.mock("@/app/actions/sponsor-leads", () => ({ exportSponsorLeads: vi.fn() }));
vi.mock("@/components/feedback/ToastProvider", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

import { GET as outRoute, dynamic as outDynamic } from "@/app/out/sponsor/[id]/route";
import SponsorPortalPage from "@/app/sponsor/[token]/page";
import { SponsorReportFigures } from "@/components/sponsor-report/SponsorReportFigures";
import {
  SPONSOR_REPORT_MAX_DAYS,
  emptySponsorReport,
  formatReportDay,
  isSponsorOutId,
  mergeSponsorReportDays,
  setSponsorReportSharedSchema,
  sponsorOutPath,
  sponsorSectionViewSchema,
  type SponsorReport,
} from "@/lib/sponsorReport";

const SPONSOR_ID = "ckl2sponsor0000000000001";

function report(overrides: Partial<SponsorReport> = {}): SponsorReport {
  return {
    ...emptySponsorReport(),
    sectionViews: 1234,
    websiteClicks: 56,
    boothScans: 7,
    leads: { total: 3, withName: 2, withEmail: 3 },
    shareLink: { visits: 40, registrations: 5 },
    days: [{ day: "2031-05-14", sectionViews: 900, websiteClicks: 50, boothScans: 7 }],
    ...overrides,
  };
}

describe("sponsor report helpers", () => {
  it("accepts only cuid-shaped sponsor ids in the redirect path, and builds it", () => {
    expect(isSponsorOutId(SPONSOR_ID)).toBe(true);
    for (const value of ["short", `${SPONSOR_ID}!`, "A".repeat(25), "../../etc", "a".repeat(41), null, 42]) expect(isSponsorOutId(value)).toBe(false);
    expect(sponsorOutPath(SPONSOR_ID)).toBe(`/out/sponsor/${SPONSOR_ID}`);
  });

  it("validates the sharing switch strictly", () => {
    const base = { organisationSlug: "example-makers", eventId: "evt_1", sponsorId: "sp_1" };
    expect(setSponsorReportSharedSchema.safeParse({ ...base, shared: true }).success).toBe(true);
    expect(setSponsorReportSharedSchema.safeParse({ ...base, shared: "yes" }).success).toBe(false);
    expect(setSponsorReportSharedSchema.safeParse({ ...base }).success).toBe(false);
    expect(setSponsorReportSharedSchema.safeParse({ ...base, shared: true, extra: 1 }).success).toBe(false);
  });

  it("takes exactly an event id and k: sponsors as a section view", () => {
    expect(sponsorSectionViewSchema.safeParse({ e: SPONSOR_ID, k: "sponsors" }).success).toBe(true);
    expect(sponsorSectionViewSchema.safeParse({ e: SPONSOR_ID }).success).toBe(false);
    expect(sponsorSectionViewSchema.safeParse({ e: SPONSOR_ID, k: "speakers" }).success).toBe(false);
    expect(sponsorSectionViewSchema.safeParse({ e: SPONSOR_ID, k: "sponsors", h: "example.test" }).success).toBe(false);
    expect(sponsorSectionViewSchema.safeParse({ e: "NOT A CUID", k: "sponsors" }).success).toBe(false);
  });

  it("merges days newest first, drops empty days and negative values, and caps the list", () => {
    const { days, truncated } = mergeSponsorReportDays([
      { day: "2031-05-13", sectionViews: 4 },
      { day: "2031-05-14", sectionViews: 10 },
      { day: "2031-05-14", websiteClicks: 2, boothScans: 1 },
      { day: "2031-05-12", websiteClicks: 0, boothScans: 0 },
      { day: "2031-05-11", websiteClicks: -5 },
    ]);
    expect(days).toEqual([
      { day: "2031-05-14", sectionViews: 10, websiteClicks: 2, boothScans: 1 },
      { day: "2031-05-13", sectionViews: 4, websiteClicks: 0, boothScans: 0 },
    ]);
    expect(truncated).toBe(false);
    const many = Array.from({ length: SPONSOR_REPORT_MAX_DAYS + 5 }, (_, index) => ({ day: new Date(Date.UTC(2031, 0, 1 + index)).toISOString().slice(0, 10), websiteClicks: 1 }));
    const capped = mergeSponsorReportDays(many);
    expect(capped.days).toHaveLength(SPONSOR_REPORT_MAX_DAYS);
    expect(capped.truncated).toBe(true);
    expect(capped.days[0]!.day).toBe(many.at(-1)!.day);
  });

  it("formats UTC day keys", () => {
    expect(formatReportDay("2031-05-14")).toBe("Wed, 14 May 2031");
    expect(formatReportDay("not-a-day")).toBe("not-a-day");
  });
});

describe("GET /out/sponsor/:id", () => {
  beforeEach(() => {
    mocks.resolve.mockReset();
    mocks.recordClick.mockReset();
    mocks.after.mockReset();
    mocks.auth.mockReset();
    mocks.auth.mockResolvedValue(null);
  });

  const call = (id: string, headers: Record<string, string> = {}) =>
    outRoute(new Request(`https://events.example.test/out/sponsor/${id}`, { headers: { "user-agent": "Mozilla/5.0 (test browser)", ...headers } }), { params: Promise.resolve({ id }) });

  it("is dynamic", () => {
    expect(outDynamic).toBe("force-dynamic");
  });

  it("answers every refusal with the same empty, uncached, unindexed 404 and counts nothing", async () => {
    mocks.resolve.mockResolvedValue(null);
    const response = await call("anything");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("location")).toBeNull();
    expect(mocks.resolve).toHaveBeenCalledWith("anything", null);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("redirects to the sponsor's website and counts the click after the response", async () => {
    mocks.resolve.mockResolvedValue({ sponsorId: SPONSOR_ID, url: "https://acme.example.test/?ref=fair", countable: true });
    const response = await call(SPONSOR_ID);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://acme.example.test/?ref=fair");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(mocks.recordClick).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0]![0]();
    expect(mocks.recordClick).toHaveBeenCalledWith(SPONSOR_ID, expect.any(Headers));
    expect((mocks.recordClick.mock.calls[0]![1] as Headers).get("user-agent")).toBe("Mozilla/5.0 (test browser)");
  });

  it("passes the signed-in viewer on, and never counts an organiser's click", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.resolve.mockResolvedValue({ sponsorId: SPONSOR_ID, url: "https://acme.example.test/", countable: false });
    const response = await call(SPONSOR_ID);
    expect(response.status).toBe(302);
    expect(mocks.resolve).toHaveBeenCalledWith(SPONSOR_ID, "user_1");
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("answers a lookup failure with a 500 that names nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.resolve.mockRejectedValue(new Error("database is down at db.internal:5432"));
    const response = await call(SPONSOR_ID);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db.internal");
    error.mockRestore();
  });
});

describe("report figures", () => {
  it("shows the counts with notes for organisers, and the by-day table", () => {
    const html = renderToStaticMarkup(createElement(SponsorReportFigures, { report: report(), sponsorName: "Acme Robotics", audience: "organiser" }));
    for (const text of ["Partners section views", "1,234", "Website clicks", "56", "Booth scans", "Leads", "2 names, 3 email addresses", "Share link visits", "40", "Share link sign-ups", "Wed, 14 May 2031", "900"]) {
      expect(html).toContain(text);
    }
    expect(html).toContain("Acme Robotics&#x27;s website");
    expect(html).not.toContain("Counting page visits is turned off");
  });

  it("words the notes for the sponsor, says when counting is off and when nothing was counted by day", () => {
    const html = renderToStaticMarkup(createElement(SponsorReportFigures, { report: report({ days: [] }), sponsorName: "Acme Robotics", audience: "sponsor", countingOff: true }));
    expect(html).toContain("Visits to your website from the event page.");
    expect(html).toContain("Counting page visits is turned off");
    expect(html).toContain("Nothing has been counted by day yet.");
    expect(html).not.toContain("<table");
  });

  it("says when only the newest days are listed", () => {
    const html = renderToStaticMarkup(createElement(SponsorReportFigures, { report: report({ truncatedDays: true }), sponsorName: "Acme Robotics", audience: "sponsor" }));
    expect(html).toContain("Only the most recent days are listed");
  });
});

describe("the portal's report card", () => {
  const TOKEN = "S".repeat(43);
  function view(overrides: Record<string, unknown> = {}) {
    return {
      contactName: "Ada Lovelace",
      organisationName: "Example Makers",
      eventTitle: "Robot Day",
      eventStart: "2020-03-14T10:00:00.000Z",
      eventEnd: "2020-03-14T16:00:00.000Z",
      timezone: "Europe/London",
      accentColor: null,
      closesAt: "2020-06-12T16:00:00.000Z",
      sponsor: { name: "Acme Robotics", tier: "GOLD", logoUrl: null, description: "", websiteUrl: null, visibility: "PUBLISHED" },
      pending: null,
      lastDecision: null,
      deliverables: [],
      shareKit: null,
      staff: null,
      leads: null,
      report: null,
      eventEnded: true,
      ...overrides,
    };
  }
  const renderPortal = async () => renderToStaticMarkup((await SponsorPortalPage({ params: Promise.resolve({ token: TOKEN }) })) as ReactElement);

  it("is left out until the organisers share the report", async () => {
    mocks.loadPortalView.mockResolvedValue(view());
    expect(await renderPortal()).not.toContain("Your report");
  });

  it("shows the shared report after the event", async () => {
    mocks.loadPortalView.mockResolvedValue(view({ report: report() }));
    const html = await renderPortal();
    expect(html).toContain("Your report");
    expect(html).toContain("How guests found Acme Robotics at Robot Day.");
    expect(html).toContain("Visits to your website from the event page.");
    expect(html).toContain("1,234");
  });

  it("says the numbers are still growing before the event ends", async () => {
    mocks.loadPortalView.mockResolvedValue(view({ report: report(), eventEnded: false }));
    expect(await renderPortal()).toContain("How guests are finding Acme Robotics so far.");
  });
});
