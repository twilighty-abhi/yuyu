import { beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement } from "react";

/*
 * Event-group passes on existing pages (docs/EVENT_GROUPS.md): a pass
 * registration's /ticket link opens its pass page, and the Emails panel
 * leaves out attendance confirmation for grouped events.
 */

const mocks = vi.hoisted(() => ({
  passViewToken: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  rsvpFind: vi.fn(),
  broadcasts: vi.fn(),
  eventFind: vi.fn(),
  counts: vi.fn(),
  draft: vi.fn(),
  attendanceCard: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect, notFound: mocks.notFound }));
vi.mock("@/lib/core/groupPasses", () => ({ passViewTokenForTicket: mocks.passViewToken }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/db", () => ({
  prisma: {
    rSVP: { findUnique: mocks.rsvpFind },
    eventBroadcast: { findMany: mocks.broadcasts },
    event: { findUnique: mocks.eventFind },
  },
}));
vi.mock("@/lib/eventDashboard/data", () => ({ loadRsvpStatusCounts: mocks.counts }));
vi.mock("@/lib/core/broadcasts", () => ({ loadEventBroadcastDraftForUser: mocks.draft }));
vi.mock("@/lib/eventDashboard/attendanceCheckCard", () => ({ loadAttendanceCheckCard: mocks.attendanceCard }));
vi.mock("@/components/broadcasts/EventBroadcastPanel", () => ({ EventBroadcastPanel: () => null }));
vi.mock("@/lib/core/followers", () => ({ canEmailFollowers: vi.fn(async () => false), loadFollowerAnnouncementState: vi.fn() }));
// Push notifications are off on this instance (docs/PUSH_NOTIFICATIONS.md).
vi.mock("@/lib/core/push", () => ({ countEventPushReachForUser: vi.fn(async () => ({ ok: false, error: "Push notifications are not available on this site." })), ticketPushOffer: vi.fn(async () => null) }));
vi.mock("@/lib/push/settings", () => ({ getWebPushPublicKey: vi.fn(async () => null) }));
vi.mock("@/lib/push/appSettings", () => ({ isPushEnabled: vi.fn(async () => false) }));
vi.mock("@/components/event-dashboard/emails/AttendanceCheckCard", () => ({ AttendanceCheckCard: function AttendanceCheckCard() { return null; } }));

import TicketPage from "@/app/ticket/[token]/page";
import { EmailsPanel } from "@/components/event-dashboard/panels/EmailsPanel";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ticket links for pass registrations", () => {
  it("redirects to the pass page before loading the ticket", async () => {
    mocks.passViewToken.mockResolvedValue("v".repeat(43));
    await expect(TicketPage({ params: Promise.resolve({ token: "ticket_token_123" }) })).rejects.toThrow(`NEXT_REDIRECT:/pass/${"v".repeat(43)}`);
    expect(mocks.passViewToken).toHaveBeenCalledWith("ticket_token_123");
    expect(mocks.rsvpFind).not.toHaveBeenCalled();
  });

  it("leaves ordinary tickets on the ticket page", async () => {
    mocks.passViewToken.mockResolvedValue(null);
    mocks.rsvpFind.mockResolvedValue(null);
    await expect(TicketPage({ params: Promise.resolve({ token: "ticket_token_123" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.rsvpFind).toHaveBeenCalled();
  });

  it("never looks up a malformed token", async () => {
    await expect(TicketPage({ params: Promise.resolve({ token: "../x" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.passViewToken).not.toHaveBeenCalled();
  });
});

describe("Emails panel on grouped events", () => {
  function ctx(eventGroupId: string | null): EventDashboardContext {
    return {
      organisation: { id: "org_1", slug: "acme", name: "Acme" },
      event: { id: "evt_1", timezone: "UTC", eventGroupId } as unknown as EventDashboardContext["event"],
      userId: "user_1",
      origin: "https://events.example.test",
      now: new Date("2035-01-01T00:00:00Z"),
      permissions: { canSendEmails: true } as unknown as EventDashboardContext["permissions"],
    };
  }

  beforeEach(() => {
    mocks.broadcasts.mockResolvedValue([]);
    mocks.counts.mockResolvedValue({ confirmed: 0, waitlisted: 0, pendingApproval: 0, rejected: 0 });
    mocks.eventFind.mockResolvedValue({ coverImageUrl: null, page: null });
    mocks.draft.mockResolvedValue({ ok: true, data: null });
    mocks.attendanceCard.mockResolvedValue({ card: true });
  });

  const cardsIn = (element: ReactElement) => {
    const children = (element.props as { children: unknown[] }).children;
    return children.filter((child) => isValidElement(child) && (child.type as { name?: string }).name === "AttendanceCheckCard");
  };

  it("shows attendance confirmation for an ordinary event", async () => {
    const element = (await EmailsPanel({ ctx: ctx(null) })) as ReactElement;
    expect(mocks.attendanceCard).toHaveBeenCalled();
    expect(cardsIn(element)).toHaveLength(1);
  });

  it("omits it, without loading it, for an event in a group", async () => {
    const element = (await EmailsPanel({ ctx: ctx("group_1") })) as ReactElement;
    expect(mocks.attendanceCard).not.toHaveBeenCalled();
    expect(cardsIn(element)).toHaveLength(0);
  });
});
