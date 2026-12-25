import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  metrics: vi.fn(),
  occurrenceMetrics: vi.fn(),
  pdf: vi.fn(),
  membership: vi.fn(),
  audit: vi.fn(),
  eventFind: vi.fn(),
  instanceFind: vi.fn(),
  rateLimited: vi.fn(),
  available: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/permissions", async () => {
  const catalogue = await import("@/lib/permissionCatalogue");
  return { getMembership: mocks.membership, hasOrgPermission: catalogue.hasOrgPermission, orgPermissionsFor: catalogue.orgPermissionsFor, orgPermissionsCoverGrant: catalogue.orgPermissionsCoverGrant };
});
vi.mock("@/lib/actionRateLimit", () => ({ isUserRateLimited: mocks.rateLimited }));
vi.mock("@/lib/db", () => ({ prisma: { event: { findUnique: mocks.eventFind }, eventInstance: { findUnique: mocks.instanceFind } } }));
vi.mock("@/lib/eventReport", () => ({
  getEventReportMetrics: mocks.metrics,
  getOccurrenceReportMetrics: mocks.occurrenceMetrics,
  createEventReportPdf: mocks.pdf,
  isReportAvailable: mocks.available,
  reportFilename: () => "safe-report.pdf",
}));

import { GET } from "@/app/api/reports/event/[eventId]/route";
import { GET as GET_OCCURRENCE } from "@/app/api/reports/instance/[instanceId]/route";

const metrics = {
  targetId: "event_1",
  organisationId: "org_1",
  endDateTime: new Date("2030-01-01T00:00:00Z"),
};

const eventRequest = () => GET(new Request("https://events.example.test/api/reports/event/event_1"), { params: Promise.resolve({ eventId: "event_1" }) });
const occurrenceRequest = () => GET_OCCURRENCE(new Request("https://events.example.test/api/reports/instance/instance_1"), { params: Promise.resolve({ instanceId: "instance_1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
  mocks.eventFind.mockResolvedValue({ organisationId: "org_1", endDateTime: metrics.endDateTime });
  mocks.instanceFind.mockResolvedValue({ endDateTime: metrics.endDateTime, series: { organisationId: "org_1" } });
  mocks.metrics.mockResolvedValue(metrics);
  mocks.occurrenceMetrics.mockResolvedValue({ ...metrics, targetType: "occurrence", targetId: "instance_1" });
  mocks.membership.mockResolvedValue({ role: "MEMBER" });
  mocks.rateLimited.mockResolvedValue(false);
  mocks.available.mockReturnValue(true);
  mocks.pdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
});

describe("event report route", () => {
  it("returns a generic not-found response and never loads report data for a non-admin", async () => {
    const response = await eventRequest();
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.eventFind).toHaveBeenCalledWith({ where: { id: "event_1" }, select: { organisationId: true, endDateTime: true } });
    expect(mocks.metrics).not.toHaveBeenCalled();
    expect(mocks.pdf).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("never loads report data for a signed-in account outside the organisation", async () => {
    mocks.membership.mockResolvedValue(null);
    expect((await eventRequest()).status).toBe(404);
    expect((await occurrenceRequest()).status).toBe(404);
    expect(mocks.metrics).not.toHaveBeenCalled();
    expect(mocks.occurrenceMetrics).not.toHaveBeenCalled();
  });

  it("answers an unknown event or one that has not ended without loading metrics", async () => {
    mocks.membership.mockResolvedValue({ role: "ADMIN" });
    mocks.eventFind.mockResolvedValueOnce(null);
    expect((await eventRequest()).status).toBe(404);
    mocks.available.mockReturnValue(false);
    expect((await eventRequest()).status).toBe(404);
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it("limits report generation per admin before loading metrics", async () => {
    mocks.membership.mockResolvedValue({ role: "ADMIN" });
    mocks.rateLimited.mockResolvedValue(true);
    const response = await eventRequest();
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.rateLimited).toHaveBeenCalledWith("report", "user_1");
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it("serves an audited, non-cacheable attachment to an organisation admin", async () => {
    mocks.membership.mockResolvedValue({ role: "ADMIN" });
    const response = await eventRequest();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="safe-report.pdf"');
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EVENT_REPORT_DOWNLOADED", organisationId: "org_1" }));
  });
});

describe("occurrence report route", () => {
  it("authorises on the occurrence's series before loading metrics, then serves admins", async () => {
    expect((await occurrenceRequest()).status).toBe(404);
    expect(mocks.occurrenceMetrics).not.toHaveBeenCalled();

    mocks.membership.mockResolvedValue({ role: "ADMIN" });
    const response = await occurrenceRequest();
    expect(response.status).toBe(200);
    expect(mocks.membership).toHaveBeenCalledWith("user_1", "org_1");
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EVENT_OCCURRENCE_REPORT_DOWNLOADED", targetId: "instance_1" }));
  });
});
