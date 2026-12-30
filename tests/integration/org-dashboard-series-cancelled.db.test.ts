import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MembershipRole } from "@prisma/client";
import { prisma } from "@/lib/db";
import { loadAttendeeScope } from "@/lib/dashboardHome";
import { getOrgDashboard } from "@/lib/orgDashboard";
import type { OrgEventView } from "@/lib/orgDashboardQuery";

// lib/permissions imports the Auth.js entry point; the loaders under test take the user id directly.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));

/*
 * The organisation workspace (/dashboard/:orgSlug): the Series panel pages
 * six series at a time (members see only published and offline series), and
 * cancelled events have their own manager-only tab instead of vanishing.
 */

const suffix = randomUUID().replace(/-/g, "");
let organisation: { id: string; slug: string };
const users: Record<"owner" | "member", string> = { owner: "", member: "" };

async function overview(user: keyof typeof users, role: MembershipRole, input: { view?: OrgEventView; query?: string; seriesPage?: number } = {}) {
  return getOrgDashboard({
    organisation: { id: organisation.id, slug: organisation.slug, logoUrl: null, description: "" },
    canManage: role !== "MEMBER",
    scope: await loadAttendeeScope(users[user], [{ role, organisationId: organisation.id }]),
    view: input.view ?? "upcoming",
    query: input.query ?? "",
    pages: 1,
    seriesPage: input.seriesPage,
    month: undefined,
  });
}

describe.sequential("organisation workspace series paging and cancelled events", () => {
  beforeAll(async () => {
    const now = Date.now();
    const day = 86_400_000;
    const org = await prisma.organisation.create({ data: { name: "Workspace paging org", slug: `workspace-paging-${suffix}` } });
    organisation = { id: org.id, slug: org.slug };
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      const user = await prisma.user.create({ data: { name: `Paging ${key}`, email: `paging-${key}-${suffix}@example.test`, emailVerified: new Date() } });
      users[key] = user.id;
      await prisma.membership.create({ data: { userId: user.id, organisationId: org.id, role: key === "owner" ? "OWNER" : "MEMBER" } });
    }
    // Eight published series and one draft, created a minute apart so "newest first" is fixed.
    for (let index = 1; index <= 9; index += 1) {
      await prisma.eventSeries.create({
        data: {
          organisationId: org.id,
          title: `Paging series ${index}`,
          slug: `paging-series-${index}-${suffix}`,
          recurrenceRule: "FREQ=WEEKLY;COUNT=4",
          timezone: "UTC",
          status: index === 9 ? "DRAFT" : "PUBLISHED",
          createdAt: new Date(now - (10 - index) * 60_000),
        },
      });
    }
    const event = (title: string, status: "PUBLISHED" | "CANCELLED" | "DRAFT", start: number) =>
      prisma.event.create({
        data: { organisationId: org.id, title, slug: `${title.toLowerCase().replace(/\s+/g, "-")}-${suffix}`, status, privacyType: "PUBLIC", startDateTime: new Date(start), endDateTime: new Date(start + 2 * 3_600_000), timezone: "UTC" },
      });
    await event("Paging upcoming", "PUBLISHED", now + 2 * day);
    await event("Paging past", "PUBLISHED", now - 5 * day);
    await event("Called off soon", "CANCELLED", now + 3 * day);
    await event("Called off earlier", "CANCELLED", now - 10 * day);
  });

  afterAll(async () => {
    if (organisation) await prisma.organisation.deleteMany({ where: { id: organisation.id } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("pages series six at a time, newest first, for managers", async () => {
    const first = await overview("owner", "OWNER");
    expect(first.series).toMatchObject({ total: 9, page: 1, totalPages: 2 });
    expect(first.series.cards.map((card) => card.title)).toEqual([9, 8, 7, 6, 5, 4].map((index) => `Paging series ${index}`));
    const second = await overview("owner", "OWNER", { seriesPage: 2 });
    expect(second.series).toMatchObject({ page: 2, totalPages: 2 });
    expect(second.series.cards.map((card) => card.title)).toEqual([3, 2, 1].map((index) => `Paging series ${index}`));
  });

  it("clamps a page past the end to the last page", async () => {
    const data = await overview("owner", "OWNER", { seriesPage: 50 });
    expect(data.series.page).toBe(2);
    expect(data.series.cards).toHaveLength(3);
  });

  it("pages only published series for a plain member", async () => {
    const first = await overview("member", "MEMBER");
    expect(first.series).toMatchObject({ total: 8, page: 1, totalPages: 2 });
    expect(first.series.cards.some((card) => card.isDraft)).toBe(false);
    const second = await overview("member", "MEMBER", { seriesPage: 2 });
    expect(second.series.cards.map((card) => card.title)).toEqual(["Paging series 2", "Paging series 1"]);
  });

  it("lists cancelled events in their own tab for managers, latest first, and nowhere else", async () => {
    const cancelled = await overview("owner", "OWNER", { view: "cancelled" });
    expect(cancelled.events.view).toBe("cancelled");
    expect(cancelled.events.counts.cancelled).toBe(2);
    expect(cancelled.events.rows.map((row) => row.title)).toEqual(["Called off soon", "Called off earlier"]);
    for (const row of cancelled.events.rows) {
      expect(row.status).toEqual({ label: "Cancelled", tone: "neutral" });
      expect(row.fill).toBeNull();
      expect(row.checkInHref).toBeNull();
      expect(row.publicPath).toBeNull();
    }
    const upcoming = await overview("owner", "OWNER");
    const past = await overview("owner", "OWNER", { view: "past" });
    expect(upcoming.events.rows.map((row) => row.title)).toEqual(["Paging upcoming"]);
    expect(past.events.rows.map((row) => row.title)).toEqual(["Paging past"]);
  });

  it("searches within the cancelled tab", async () => {
    const data = await overview("owner", "OWNER", { view: "cancelled", query: "soon" });
    expect(data.events.view).toBe("cancelled");
    expect(data.events.rows.map((row) => row.title)).toEqual(["Called off soon"]);
    expect(data.events.total).toBe(1);
    const none = await overview("owner", "OWNER", { view: "cancelled", query: "Paging" });
    expect(none.events.rows).toEqual([]);
  });

  it("sends a plain member asking for cancelled events to Upcoming, with no cancelled count", async () => {
    const data = await overview("member", "MEMBER", { view: "cancelled" });
    expect(data.events.view).toBe("upcoming");
    expect(data.events.counts.cancelled).toBe(0);
    expect(data.events.rows.map((row) => row.title)).toEqual(["Paging upcoming"]);
  });
});
