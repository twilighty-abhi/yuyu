import { beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";

/*
 * The event dashboard renders only the active tab's panel (audit 2026-12,
 * Y-07). Each panel is an async server component that loads its own data;
 * when the page passed every panel to the tab bar, every view of a large
 * hackathon ran the judging ranking and progress aggregates, the guest list,
 * check-in and analytics loaders, whichever tab was open. These tests pin
 * that a request builds exactly one panel, the one in `?tab=`.
 */

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  usesJudging: vi.fn(),
  counts: vi.fn(),
  capacity: vi.fn(),
}));

const { stub } = vi.hoisted(() => ({
  stub(name: string) {
    const component = () => null;
    Object.defineProperty(component, "name", { value: name });
    return component;
  },
}));

vi.mock("@/lib/eventDashboard/context", () => ({ loadEventDashboard: mocks.load }));
vi.mock("@/lib/eventDashboard/judging", () => ({ eventUsesJudging: mocks.usesJudging }));
vi.mock("@/lib/eventDashboard/data", () => ({ loadRsvpStatusCounts: mocks.counts, loadCapacityUsed: mocks.capacity }));
vi.mock("@/components/event-dashboard/panels/OverviewPanel", () => ({ OverviewPanel: stub("OverviewPanel") }));
vi.mock("@/components/event-dashboard/panels/GuestsPanel", () => ({ GuestsPanel: stub("GuestsPanel") }));
vi.mock("@/components/event-dashboard/panels/EventPagePanel", () => ({ EventPagePanel: stub("EventPagePanel") }));
vi.mock("@/components/event-dashboard/panels/EmailsPanel", () => ({ EmailsPanel: stub("EmailsPanel") }));
vi.mock("@/components/event-dashboard/panels/CheckInPanel", () => ({ CheckInPanel: stub("CheckInPanel") }));
vi.mock("@/components/event-dashboard/panels/FeedbackPanel", () => ({ FeedbackPanel: stub("FeedbackPanel") }));
vi.mock("@/components/event-dashboard/panels/AnalyticsPanel", () => ({ AnalyticsPanel: stub("AnalyticsPanel") }));
vi.mock("@/components/event-dashboard/panels/SettingsPanel", () => ({ SettingsPanel: stub("SettingsPanel") }));
vi.mock("@/components/event-dashboard/panels/JudgingPanel", () => ({ JudgingPanel: stub("JudgingPanel") }));
vi.mock("@/components/event-dashboard/judging/JudgeWorkspace", () => ({ JudgeWorkspace: stub("JudgeWorkspace") }));
vi.mock("@/components/event-dashboard/EventDashboardTabs", () => ({ EventDashboardTabs: stub("EventDashboardTabs") }));
vi.mock("@/components/dashboard/EventManageHeader", () => ({ EventManageHeader: stub("EventManageHeader") }));
vi.mock("@/components/reports/EventReportDownloadButton", () => ({ EventReportDownloadButton: stub("EventReportDownloadButton") }));
vi.mock("@/components/dashboard/home/CopyEventLink", () => ({ CopyEventLink: stub("CopyEventLink") }));
vi.mock("@/components/event-groups/EventGroupNotice", () => ({ EventGroupNotice: stub("EventGroupNotice") }));
vi.mock("@/components/proposal-review/ProposalReviewCard", () => ({ ProposalReviewCard: stub("ProposalReviewCard") }));

import EventManagePage from "@/app/dashboard/[orgSlug]/event/[eventId]/(overview)/page";
import { activeEventTab, resolveTab } from "@/lib/eventDashboard/tabs";

type TabsProps = { activeTab: string; hidden: string[]; panels: Record<string, ReactNode> };

function findByName(node: ReactNode, name: string): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByName(child, name);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (typeof node.type === "function" && node.type.name === name) return node;
  return findByName((node.props as { children?: ReactNode }).children, name);
}

async function tabsFor(query: Record<string, string>) {
  const page = (await EventManagePage({
    params: Promise.resolve({ orgSlug: "acme", eventId: "event_1" }),
    searchParams: Promise.resolve(query),
  })) as ReactElement;
  const tabs = findByName(page, "EventDashboardTabs");
  expect(tabs).not.toBeNull();
  const props = tabs!.props as TabsProps;
  const panelNames = Object.entries(props.panels).map(([key, element]) => [key, isValidElement(element) && typeof element.type === "function" ? element.type.name : null]);
  return { props, panelNames };
}

function context(permissions: Record<string, boolean> = {}) {
  return {
    organisation: { id: "org_1", slug: "acme" },
    event: {
      id: "event_1",
      slug: "launch",
      title: "Launch",
      status: "PUBLISHED",
      privacyType: "PUBLIC",
      startDateTime: new Date("2030-01-01T10:00:00Z"),
      endDateTime: new Date("2030-01-01T12:00:00Z"),
      timezone: "UTC",
      location: null,
      isOnline: false,
      registrationMode: "INDIVIDUAL",
      capacity: null,
      eventGroupId: null,
      page: null,
    },
    now: new Date("2029-12-01T00:00:00Z"),
    permissions: {
      isJudgeOnly: false,
      canManageRegistrations: true,
      canManageJudging: true,
      canJudge: false,
      canDownloadReports: true,
      canCheckIn: true,
      canEditRegistrationForm: true,
      ...permissions,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue(context());
  mocks.usesJudging.mockResolvedValue(true);
  mocks.counts.mockResolvedValue({ confirmed: 1, waitlisted: 0, pendingApproval: 0, checkedIn: 0, crew: 0 });
  mocks.capacity.mockResolvedValue(1);
});

describe("event dashboard renders only the active tab", () => {
  it("builds only the Overview panel by default, never the judging panel", async () => {
    const { props, panelNames } = await tabsFor({});
    expect(props.activeTab).toBe("overview");
    expect(panelNames).toEqual([["overview", "OverviewPanel"]]);
  });

  it.each([
    ["guests", "GuestsPanel"],
    ["page", "EventPagePanel"],
    ["emails", "EmailsPanel"],
    ["check-in", "CheckInPanel"],
    ["judging", "JudgingPanel"],
    ["feedback", "FeedbackPanel"],
    ["analytics", "AnalyticsPanel"],
    ["settings", "SettingsPanel"],
  ])("?tab=%s builds only %s", async (tab, panel) => {
    const { props, panelNames } = await tabsFor({ tab });
    expect(props.activeTab).toBe(tab);
    expect(panelNames).toEqual([[tab, panel]]);
  });

  it("opens Overview for a hidden judging tab and for unknown values", async () => {
    mocks.usesJudging.mockResolvedValue(false);
    expect((await tabsFor({ tab: "judging" })).panelNames).toEqual([["overview", "OverviewPanel"]]);
    expect((await tabsFor({ tab: "constructor" })).panelNames).toEqual([["overview", "OverviewPanel"]]);
  });

  it("maps legacy tab ids to their new tab", async () => {
    expect((await tabsFor({ tab: "invites" })).panelNames).toEqual([["guests", "GuestsPanel"]]);
  });
});

describe("isolated grants (docs/HACKATHON.md, docs/SPEAKER_CALL.md)", () => {
  async function render(permissions: Record<string, boolean>) {
    mocks.load.mockResolvedValue(context(permissions));
    return (await EventManagePage({ params: Promise.resolve({ orgSlug: "acme", eventId: "event_1" }), searchParams: Promise.resolve({ tab: "guests" }) })) as ReactElement;
  }

  it("gives a REVIEW_PROPOSALS-only collaborator the review link and nothing else", async () => {
    const page = await render({ isReviewerOnly: true, canReviewProposals: true, canManageRegistrations: false, canManageJudging: false, canDownloadReports: false, canCheckIn: false, canEditRegistrationForm: false });
    expect(findByName(page, "ProposalReviewCard")).not.toBeNull();
    expect(findByName(page, "EventDashboardTabs")).toBeNull();
    expect(findByName(page, "JudgeWorkspace")).toBeNull();
    expect(mocks.counts).not.toHaveBeenCalled();
  });

  it("shows both isolated workspaces to a judge who also reviews", async () => {
    const page = await render({ isJudgeOnly: true, isReviewerOnly: true, canJudge: true, canReviewProposals: true, canManageRegistrations: false, canManageJudging: false });
    expect(findByName(page, "ProposalReviewCard")).not.toBeNull();
    expect(findByName(page, "JudgeWorkspace")).not.toBeNull();
    expect(findByName(page, "EventDashboardTabs")).toBeNull();
  });

  it("adds the review link above the tabs for a member who reviews, never for admins", async () => {
    expect(findByName(await render({ canReviewProposals: true, isAdmin: false }), "ProposalReviewCard")).not.toBeNull();
    expect(findByName(await render({ canReviewProposals: true, isAdmin: true }), "ProposalReviewCard")).toBeNull();
    expect(findByName(await render({}), "ProposalReviewCard")).toBeNull();
  });
});

describe("tab resolution", () => {
  it("resolves legacy ids, ignores prototype keys and hides tabs", () => {
    expect(resolveTab("details")).toEqual({ tab: "page", sub: "details" });
    expect(resolveTab("toString")).toEqual({ tab: "overview", sub: null });
    expect(activeEventTab(["guests", "page"], [])).toBe("overview");
    expect(activeEventTab("judging", ["judging"])).toBe("overview");
    expect(activeEventTab("judging", [])).toBe("judging");
  });
});
