import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  loadBoothView: vi.fn(),
  boothStateForUser: vi.fn(),
  loadPortalView: vi.fn(),
  auth: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  after: vi.fn(),
  recordScan: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "Mozilla/5.0 (test browser)" }) }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("@/lib/sponsorStats", () => ({ recordSponsorBoothScan: mocks.recordScan }));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound, useRouter: () => ({ refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/core/sponsorLeads", () => ({ loadBoothView: mocks.loadBoothView, boothStateForUser: mocks.boothStateForUser }));
vi.mock("@/lib/core/sponsorPortalPublic", () => ({ loadSponsorPortalView: mocks.loadPortalView }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("@/app/actions/sponsor-leads", () => ({
  shareAtSponsorBooth: vi.fn(),
  shareWithSponsorOnTicket: vi.fn(),
  withdrawSponsorShare: vi.fn(),
  loadBoothTicketState: vi.fn(),
  exportSponsorLeads: vi.fn(),
}));
vi.mock("@/app/actions/sponsor-portal", () => ({ submitSponsorProfile: vi.fn(), submitSponsorDeliverable: vi.fn(), addSponsorStaff: vi.fn(), removeSponsorStaffFromPortal: vi.fn() }));
vi.mock("@/components/feedback/ToastProvider", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

import BoothPage, { dynamic, metadata } from "@/app/sponsor/booth/[code]/page";
import SponsorPortalPage from "@/app/sponsor/[token]/page";
import { generateSponsorBoothCode } from "@/lib/sponsorBoothCode";
import {
  SPONSOR_LEAD_CONSENT_VERSION,
  holderIdentity,
  isSponsorBoothCodeShape,
  maskLeadEmail,
  shareAtBoothSchema,
  shareFromTicketSchema,
  sharedFieldsLabel,
  sharedFieldsPhrase,
  sponsorBoothPath,
  sponsorBoothUrl,
  sponsorLeadConsentText,
  sponsorLeadsCloseAt,
  sponsorLeadsCsvRows,
  sponsorLeadsFilename,
  sponsorLeadsOpen,
} from "@/lib/sponsorLeads";
import { buildCsv } from "@/lib/csv";

const CODE = "B".repeat(22);

describe("booth codes", () => {
  it("are 128 random bits in base64url and never repeat", () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateSponsorBoothCode()));
    expect(codes.size).toBe(200);
    for (const code of codes) expect(isSponsorBoothCodeShape(code)).toBe(true);
  });

  it("are shape-checked before any lookup", () => {
    for (const value of ["", "short", "B".repeat(21), "B".repeat(23), `${"B".repeat(21)}!`, `${"B".repeat(21)}/`, null, 42]) expect(isSponsorBoothCodeShape(value)).toBe(false);
    expect(isSponsorBoothCodeShape(CODE)).toBe(true);
  });

  it("open a page under the reserved /sponsor/ prefix", () => {
    expect(sponsorBoothPath(CODE)).toBe(`/sponsor/booth/${CODE}`);
    expect(sponsorBoothUrl("https://events.example.test/", CODE)).toBe(`https://events.example.test/sponsor/booth/${CODE}`);
  });
});

describe("the sharing window", () => {
  const end = new Date("2030-03-14T18:00:00.000Z");
  it("is open for a live event until a day after it ends", () => {
    const live = { status: "PUBLISHED", endDateTime: end, pageReleased: true };
    expect(sponsorLeadsCloseAt(end).toISOString()).toBe("2030-03-15T18:00:00.000Z");
    expect(sponsorLeadsOpen(live, new Date("2030-03-01T00:00:00.000Z"))).toBe(true);
    expect(sponsorLeadsOpen(live, new Date("2030-03-15T18:00:00.000Z"))).toBe(true);
    expect(sponsorLeadsOpen(live, new Date("2030-03-15T18:00:01.000Z"))).toBe(false);
  });

  it("is closed for draft, hidden, cancelled and unreleased events", () => {
    const before = new Date("2030-03-01T00:00:00.000Z");
    for (const status of ["DRAFT", "HIDDEN", "CANCELLED"]) expect(sponsorLeadsOpen({ status, endDateTime: end, pageReleased: true }, before)).toBe(false);
    expect(sponsorLeadsOpen({ status: "PUBLISHED", endDateTime: end.toISOString(), pageReleased: false }, before)).toBe(false);
  });
});

describe("consent and fields", () => {
  it("names the sponsor, the organiser and withdrawal, and is versioned", () => {
    const text = sponsorLeadConsentText("Acme Robotics", "Example Makers").join(" ");
    expect(text).toContain("Acme Robotics will see what you tick here");
    expect(text).toContain("Example Makers and this site only pass on what you choose");
    expect(text).toContain("Your ticket and its code are never shared");
    expect(text).toContain("withdraw at any time from your ticket");
    expect(SPONSOR_LEAD_CONSENT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("describes what was shared", () => {
    expect(sharedFieldsPhrase({ shareName: true, shareEmail: true })).toBe("your name and email");
    expect(sharedFieldsPhrase({ shareName: true, shareEmail: false })).toBe("your name");
    expect(sharedFieldsPhrase({ shareName: false, shareEmail: true })).toBe("your email");
    expect(sharedFieldsLabel({ shareName: false, shareEmail: true })).toBe("Email");
    expect(sharedFieldsLabel({ shareName: true, shareEmail: true })).toBe("Name and email");
  });

  it("needs at least one field, a known shape and nothing extra", () => {
    const base = { boothCode: CODE, shareName: true, shareEmail: false, consentVersion: SPONSOR_LEAD_CONSENT_VERSION };
    expect(shareAtBoothSchema.safeParse(base).success).toBe(true);
    expect(shareAtBoothSchema.safeParse({ ...base, shareName: false }).success).toBe(false);
    expect(shareAtBoothSchema.safeParse({ ...base, boothCode: "short" }).success).toBe(false);
    expect(shareAtBoothSchema.safeParse({ ...base, rsvpId: "someone-else" }).success).toBe(false);
    expect(shareFromTicketSchema.safeParse({ sponsorId: "sp_1", shareName: false, shareEmail: true, consentVersion: "x" }).success).toBe(true);
    expect(shareFromTicketSchema.safeParse({ sponsorId: "sp_1", shareName: "yes", shareEmail: true, consentVersion: "x" }).success).toBe(false);
  });

  it("shares the account's details first, never an anonymised placeholder, and masks for ticket-link holders", () => {
    expect(holderIdentity({ guestName: "Guest", guestEmail: "guest@example.test", user: { name: "Ada", email: "ada@example.test" } })).toEqual({ name: "Ada", email: "ada@example.test" });
    expect(holderIdentity({ guestName: " Guest ", guestEmail: "guest@example.test", user: null })).toEqual({ name: "Guest", email: "guest@example.test" });
    expect(holderIdentity({ guestName: "Deleted person", guestEmail: "removed+abc@anonymised.invalid", user: null }).email).toBeNull();
    expect(maskLeadEmail("ada@example.test")).toBe("a•••@example.test");
    expect(maskLeadEmail("broken")).toBe("•••");
  });
});

describe("the sponsor's download", () => {
  it("leaves unshared fields blank and neutralises spreadsheet formulas", () => {
    const csv = buildCsv(sponsorLeadsCsvRows([
      { name: "=HYPERLINK(\"x\")", email: null, sharedAt: "2030-03-14T10:00:00.000Z" },
      { name: null, email: "ada@example.test", sharedAt: "2030-03-14T11:00:00.000Z" },
    ]));
    expect(csv.split("\n")).toEqual(["Name,Email,Shared at (UTC)", `"'=HYPERLINK(""x"")",,2030-03-14T10:00:00.000Z`, ",ada@example.test,2030-03-14T11:00:00.000Z"]);
  });

  it("names the file safely", () => {
    expect(sponsorLeadsFilename("Acme Robotics, Ltd.", "Robot Day / 2030", new Date("2030-03-15T09:00:00.000Z"))).toBe("leads-acme-robotics-ltd-robot-day-2030-2030-03-15.csv");
    expect(sponsorLeadsFilename("¿¿¿", "", new Date("2030-03-15T09:00:00.000Z"))).toBe("leads-2030-03-15.csv");
  });
});

function boothView(overrides: Record<string, unknown> = {}) {
  return {
    sponsor: { id: "sp_1", name: "Acme Robotics", tier: "GOLD", logoUrl: null },
    event: { id: "evt_1", title: "Robot Day", slug: "robot-day", orgSlug: "example-makers", orgName: "Example Makers", start: "2030-03-14T10:00:00.000Z", end: "2030-03-14T16:00:00.000Z", timezone: "Europe/London", accentColor: null },
    open: true,
    ...overrides,
  };
}

async function renderBooth(code: string) {
  return renderToStaticMarkup((await BoothPage({ params: Promise.resolve({ code }) })) as ReactElement);
}

describe("/sponsor/booth/:code page", () => {
  beforeEach(() => {
    mocks.loadBoothView.mockReset();
    mocks.boothStateForUser.mockReset();
    mocks.auth.mockReset();
    mocks.notFound.mockClear();
    mocks.after.mockReset();
    mocks.recordScan.mockReset();
  });

  it("is dynamic, never indexed and sends no referrer", () => {
    expect(dynamic).toBe("force-dynamic");
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe("no-referrer");
  });

  it("answers a malformed code with a 404 before any lookup, and an unknown one after", async () => {
    for (const code of ["short", `${"B".repeat(21)}!`, "B".repeat(23)]) await expect(renderBooth(code)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.loadBoothView).not.toHaveBeenCalled();
    mocks.loadBoothView.mockResolvedValue(null);
    await expect(renderBooth(CODE)).rejects.toThrow("NEXT_NOT_FOUND");
    // An unknown code is never counted as a booth scan.
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("counts a booth scan for the sponsor after the page is sent (the sponsor report)", async () => {
    mocks.loadBoothView.mockResolvedValue(boothView());
    mocks.auth.mockResolvedValue(null);
    await renderBooth(CODE);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(mocks.recordScan).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0]![0]();
    expect(mocks.recordScan).toHaveBeenCalledWith("sp_1", expect.any(Headers));
    // Only the sponsor id and the request headers: never the booth code.
    expect(JSON.stringify(mocks.recordScan.mock.calls[0])).not.toContain(CODE);
  });

  it("asks a signed-in guest what to share, showing their own details and the consent wording", async () => {
    mocks.loadBoothView.mockResolvedValue(boothView());
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.boothStateForUser.mockResolvedValue({ kind: "ready", name: "Ada Lovelace", email: "ada@example.test", lead: null });
    const html = await renderBooth(CODE);
    expect(html).toContain("Share your details with Acme Robotics?");
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("ada@example.test");
    expect(html).toContain("Acme Robotics will see what you tick here");
    // Nothing is pre-ticked: the guest must choose before anything can be shared.
    expect(html.match(/role="checkbox"/g)).toHaveLength(2);
    expect(html).not.toContain('aria-checked="true"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Choose what to share/);
    expect(html).not.toContain("Share your name and email");
    expect(mocks.boothStateForUser).toHaveBeenCalledWith("user_1", expect.objectContaining({ sponsor: expect.objectContaining({ id: "sp_1" }) }));
  });

  it("says when sharing has closed and shows a signed-out guest how to share", async () => {
    mocks.loadBoothView.mockResolvedValue(boothView({ open: false }));
    mocks.auth.mockResolvedValue(null);
    const html = await renderBooth(CODE);
    expect(html).toContain("Sharing with this event&#x27;s sponsors has closed.");
    expect(mocks.boothStateForUser).not.toHaveBeenCalled();
  });
});

describe("/sponsor/:token Leads card", () => {
  const portalView = {
    contactName: "Grace",
    organisationName: "Example Makers",
    eventTitle: "Robot Day",
    eventStart: "2030-03-14T10:00:00.000Z",
    eventEnd: "2030-03-14T16:00:00.000Z",
    timezone: "Europe/London",
    accentColor: null,
    closesAt: "2030-06-12T16:00:00.000Z",
    sponsor: { name: "Acme Robotics", tier: "GOLD", logoUrl: null, description: "", websiteUrl: null, visibility: "PUBLISHED" },
    pending: null,
    lastDecision: null,
    deliverables: [],
    shareKit: null,
    staff: null,
  };

  it("shows the booth link and only the fields each guest shared", async () => {
    mocks.loadPortalView.mockResolvedValue({
      ...portalView,
      leads: { boothCode: CODE, open: true, total: 2, leads: [{ id: "l1", name: "Ada", email: null, sharedAt: "2030-03-14T10:30:00.000Z" }, { id: "l2", name: null, email: "bo@example.test", sharedAt: "2030-03-14T11:30:00.000Z" }] },
    });
    const html = renderToStaticMarkup((await SponsorPortalPage({ params: Promise.resolve({ token: "S".repeat(43) }) })) as ReactElement);
    expect(html).toContain(`https://events.example.test/sponsor/booth/${CODE}`);
    expect(html).toContain("2 guests have shared their details.");
    expect(html).toContain("Email not shared");
    expect(html).toContain("Name not shared");
    expect(html).toContain("bo@example.test");
  });

  it("is left out while lead capture is off and nobody shared", async () => {
    mocks.loadPortalView.mockResolvedValue({ ...portalView, leads: null });
    const html = renderToStaticMarkup((await SponsorPortalPage({ params: Promise.resolve({ token: "S".repeat(43) }) })) as ReactElement);
    expect(html).not.toContain("portal-leads-title");
  });
});
