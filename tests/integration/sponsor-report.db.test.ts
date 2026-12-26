import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPageSectionType, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus, SponsorTier } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The sponsor report (docs/SPONSOR_PORTAL.md, "Report") against PostgreSQL:
 * the organiser's sharing switch and its refusals, the counted
 * /out/sponsor/:id redirect answering only when the event page would show
 * the link, clicks and booth scans counted once per browser in the repeat
 * window and never for opted-out visitors, crawlers or with counting off,
 * Partners section views through POST /api/visits and the scheduler flush,
 * the report's figures per sponsor (never another sponsor's or event's), the
 * portal showing it only once shared, concurrency, cascades and the CHECKs.
 */

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const identity = vi.hoisted(() => ({ id: "" }));
const pending = vi.hoisted(() => ({ tasks: [] as Promise<unknown>[] }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isTokenActionRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    pending.tasks.push(Promise.resolve(task()));
  },
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { addSponsorContact, inviteSponsorContact } from "@/app/actions/sponsor-portal";
import { setSponsorReportShared } from "@/app/actions/sponsor-report";
import { GET as outRoute } from "@/app/out/sponsor/[id]/route";
import { POST as visitPost } from "@/app/api/visits/route";
import { loadSponsorReport, loadSponsorReports } from "@/lib/core/sponsorReport";
import { loadSponsorPortalView } from "@/lib/core/sponsorPortalPublic";
import { loadSponsorPortalData } from "@/lib/eventDashboard/sponsorPortal";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { flushPageAnalytics } from "@/lib/pageAnalytics/flush";
import { invalidatePageAnalyticsCache } from "@/lib/pageAnalytics/record";
import { memoryStore, setCounterStoreForTests } from "@/lib/pageAnalytics/store";
import { shareKitCampaign } from "@/lib/shareKits";
import { resolveSponsorOutTarget } from "@/lib/sponsorOutTarget";
import { addSponsorCount, recordSponsorBoothScan, recordSponsorClick } from "@/lib/sponsorStats";
import { SPONSOR_PORTAL_INVITE_KIND } from "@/lib/sponsorPortalOutbox";

const ORIGIN = "https://yuyu.test";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const NO_PERMISSION = { ok: false, error: "You do not have permission to manage sponsors for this event." };
const userIds: string[] = [];
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let memberId = "";
let sponsorManagerId = "";
let otherGrantsId = "";
let ownerBId = "";
let inviteeId = "";
let counter = 0;
let ipCounter = 0;

const as = (userId: string) => {
  identity.id = userId;
};
/** A fresh client address per call, so the repeat window of one test never reaches another. */
const freshIp = () => `198.51.100.${(++ipCounter % 250) + 1}`;
const browserHeaders = (ip: string, extra: Record<string, string> = {}) => new Headers({ "user-agent": BROWSER, "x-real-ip": ip, ...extra });

async function makeEvent(options: { organisationId?: string; status?: EventStatus; released?: boolean; privacyType?: EventPrivacyType; sponsorsSection?: boolean | null } = {}) {
  counter += 1;
  const start = new Date(Date.now() + 7 * 86_400_000);
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? orgAId,
      title: `Report event ${counter}`,
      slug: `report-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 3_600_000),
      timezone: "Europe/London",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
    },
  });
  const page = await prisma.eventPage.create({ data: { eventId: event.id, isPublished: options.released ?? true } });
  const section = options.sponsorsSection === undefined ? true : options.sponsorsSection;
  if (section !== null) await prisma.eventPageSection.create({ data: { pageId: page.id, type: EventPageSectionType.SPONSORS, isVisible: section, sortOrder: 0 } });
  return event;
}

async function makeSponsor(eventId: string, options: { visibility?: ContentVisibility; websiteUrl?: string | null } = {}) {
  counter += 1;
  return prisma.eventSponsor.create({
    data: {
      eventId,
      name: `Acme ${counter}`,
      tier: SponsorTier.GOLD,
      visibility: options.visibility ?? ContentVisibility.PUBLISHED,
      websiteUrl: options.websiteUrl === undefined ? "https://acme.example.test/hello" : options.websiteUrl,
    },
  });
}

const target = (event: { id: string }, slug = orgASlug) => ({ organisationSlug: slug, eventId: event.id });

async function settle() {
  await Promise.all(pending.tasks.splice(0));
}

function out(id: string, headers: Headers) {
  return outRoute(new Request(`${ORIGIN}/out/sponsor/${id}`, { headers }), { params: Promise.resolve({ id }) });
}

const stats = (sponsorId: string) => prisma.eventSponsorDailyStat.findMany({ where: { sponsorId } });
const totals = async (sponsorId: string) => {
  const rows = await stats(sponsorId);
  return { clicks: rows.reduce((sum, row) => sum + row.websiteClicks, 0), scans: rows.reduce((sum, row) => sum + row.boothScans, 0) };
};

/** Add and invite a contact as the owner; returns the raw portal token read from the queued email. */
async function portalToken(event: { id: string }, sponsorId: string) {
  as(ownerId);
  const added = await addSponsorContact({ ...target(event), sponsorId, name: "Grace Contact", email: `contact-${++counter}-${suffix}@example.test` });
  if (!added.ok || !added.data) throw new Error("contact not added");
  expect((await inviteSponsorContact({ ...target(event), contactId: added.data.id })).ok).toBe(true);
  const message = await prisma.outboxMessage.findFirst({ where: { kind: SPONSOR_PORTAL_INVITE_KIND, payload: { path: ["contactId"], equals: added.data.id } }, orderBy: { createdAt: "desc" } });
  identity.id = "";
  return (message!.payload as { token: string }).token;
}

describe.sequential("sponsor report", () => {
  beforeAll(async () => {
    orgASlug = `report-a-${suffix}`;
    orgBSlug = `report-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "member", "sponsors", "other-grants", "owner-b", "invitee"].map((label) =>
        prisma.user.create({ data: { name: `Report ${label}`, email: `report-${label}-${suffix}@example.test`, emailVerified: new Date() } }),
      ),
    );
    [ownerId, memberId, sponsorManagerId, otherGrantsId, ownerBId, inviteeId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(async () => {
    identity.id = "";
    setCounterStoreForTests(memoryStore());
    await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID }, update: { pageAnalyticsEnabled: true } });
    invalidatePageAnalyticsCache();
  });

  afterAll(async () => {
    setCounterStoreForTests(null);
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } }).catch(() => undefined);
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("sharing the report with the sponsor", () => {
    it("is switched by MANAGE_SPONSORS holders only; everyone else gets the same refusal", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      await prisma.eventCollaborator.createMany({
        data: [
          { eventId: event.id, userId: sponsorManagerId, permissions: [EventPermission.MANAGE_SPONSORS] },
          { eventId: event.id, userId: otherGrantsId, permissions: Object.values(EventPermission).filter((permission) => permission !== EventPermission.MANAGE_SPONSORS) },
        ],
      });
      for (const userId of [memberId, otherGrantsId, ownerBId, ""]) {
        as(userId);
        expect(await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: true })).toEqual(NO_PERMISSION);
      }
      // Another organisation's owner naming their own slug with this event.
      as(ownerBId);
      expect(await setSponsorReportShared({ ...target(event, orgBSlug), sponsorId: sponsor.id, shared: true })).toEqual(NO_PERMISSION);
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).reportShared).toBe(false);

      as(sponsorManagerId);
      expect(await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: true })).toEqual({ ok: true, data: { shared: true } });
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).reportShared).toBe(true);
      // Pressing it again changes nothing and writes no second audit row.
      expect(await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: true })).toEqual({ ok: true, data: { shared: true } });
      as(ownerId);
      expect(await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: false })).toEqual({ ok: true, data: { shared: false } });
      const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgAId, action: "SPONSOR_REPORT_SHARING_SET", targetId: sponsor.id }, orderBy: { createdAt: "asc" } });
      expect(audits.map((audit) => audit.metadata)).toEqual([{ shared: true }, { shared: false }]);
      expect(audits.map((audit) => audit.actorUserId)).toEqual([sponsorManagerId, ownerId]);

      // A sponsor of another event is not reached through this event.
      const other = await makeEvent();
      const otherSponsor = await makeSponsor(other.id);
      expect(await setSponsorReportShared({ ...target(event), sponsorId: otherSponsor.id, shared: true })).toEqual({ ok: false, error: "That sponsor is no longer on this event." });
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: otherSponsor.id } })).reportShared).toBe(false);
      expect(await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: "yes" })).toEqual({ ok: false, error: "Invalid report setting." });
    });

    it("shows the report in the portal only while shared", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const token = await portalToken(event, sponsor.id);
      await addSponsorCount("click", sponsor.id);
      expect((await loadSponsorPortalView(token, ORIGIN))?.report).toBeNull();
      as(ownerId);
      expect((await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: true })).ok).toBe(true);
      expect((await loadSponsorPortalView(token, ORIGIN))?.report).toMatchObject({ websiteClicks: 1 });
      expect((await setSponsorReportShared({ ...target(event), sponsorId: sponsor.id, shared: false })).ok).toBe(true);
      expect((await loadSponsorPortalView(token, ORIGIN))?.report).toBeNull();
      // Organisers always see it.
      const dashboard = await loadSponsorPortalData(event.id, ORIGIN);
      expect(dashboard.sponsors[0]).toMatchObject({ reportShared: false, report: { websiteClicks: 1 } });
    });
  });

  describe("the counted redirect", () => {
    it("redirects to a live, published sponsor's website and counts the click once per browser in the window", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const ip = freshIp();
      const response = await out(sponsor.id, browserHeaders(ip));
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("https://acme.example.test/hello");
      expect(response.headers.get("cache-control")).toBe("no-store");
      await settle();
      expect(await totals(sponsor.id)).toEqual({ clicks: 1, scans: 0 });
      // The same browser again: still redirected, not counted again.
      expect((await out(sponsor.id, browserHeaders(ip))).status).toBe(302);
      await settle();
      expect(await totals(sponsor.id)).toEqual({ clicks: 1, scans: 0 });
      // Another browser counts.
      expect((await out(sponsor.id, browserHeaders(freshIp()))).status).toBe(302);
      await settle();
      expect(await totals(sponsor.id)).toEqual({ clicks: 2, scans: 0 });
      const rows = await stats(sponsor.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.day.toISOString().slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
    });

    it("redirects and counts on the default page layout, where no Partners section row was ever saved", async () => {
      // Events created, published or filled through the mobile or machine API
      // have no section rows until someone saves Event page -> Sections; the
      // public page shows the Partners section then, so the link must work.
      const event = await makeEvent({ sponsorsSection: null });
      expect(await prisma.eventPageSection.count({ where: { page: { eventId: event.id } } })).toBe(0);
      const sponsor = await makeSponsor(event.id);
      const response = await out(sponsor.id, browserHeaders(freshIp()));
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("https://acme.example.test/hello");
      await settle();
      expect(await totals(sponsor.id)).toEqual({ clicks: 1, scans: 0 });
    });

    it("answers one plain 404 whenever the event page would not show the link, and counts nothing", async () => {
      const live = await makeEvent();
      const cases = [
        ["malformed id", "not a cuid!"],
        ["unknown id", "ckl2unknown000000000000000"],
        ["hidden sponsor", (await makeSponsor(live.id, { visibility: ContentVisibility.DRAFT })).id],
        ["no website", (await makeSponsor(live.id, { websiteUrl: null })).id],
        ["unsafe website", (await makeSponsor(live.id, { websiteUrl: "javascript:alert(1)" })).id],
        ["draft event", (await makeSponsor((await makeEvent({ status: EventStatus.DRAFT })).id)).id],
        ["cancelled event", (await makeSponsor((await makeEvent({ status: EventStatus.CANCELLED })).id)).id],
        ["unreleased page", (await makeSponsor((await makeEvent({ released: false })).id)).id],
        ["Partners section off", (await makeSponsor((await makeEvent({ sponsorsSection: false })).id)).id],
        ["invite-only, signed out", (await makeSponsor((await makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY })).id)).id],
      ] as const;
      for (const [label, id] of cases) {
        const response = await out(id, browserHeaders(freshIp()));
        expect(response.status, label).toBe(404);
        expect(await response.text(), label).toBe("");
        expect(response.headers.get("location"), label).toBeNull();
      }
      await settle();
      expect(await prisma.eventSponsorDailyStat.count({ where: { sponsorId: { in: cases.map(([, id]) => id) } } })).toBe(0);
    });

    it("lets an invited guest through an invite-only event, refuses others, and never counts an organiser", async () => {
      const event = await makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY });
      const sponsor = await makeSponsor(event.id);
      const invitee = await prisma.user.findUniqueOrThrow({ where: { id: inviteeId } });
      await prisma.eventInvite.create({ data: { eventId: event.id, email: invitee.email! } });
      expect(await resolveSponsorOutTarget(sponsor.id, memberId)).toBeNull();
      expect(await resolveSponsorOutTarget(sponsor.id, inviteeId)).toEqual({ sponsorId: sponsor.id, url: "https://acme.example.test/hello", countable: true });
      // The owner can edit the page: redirected, never counted.
      expect(await resolveSponsorOutTarget(sponsor.id, ownerId)).toMatchObject({ countable: false });
      as(ownerId);
      expect((await out(sponsor.id, browserHeaders(freshIp()))).status).toBe(302);
      await settle();
      expect(await totals(sponsor.id)).toEqual({ clicks: 0, scans: 0 });
      // Another organisation's owner is just a visitor here, and not invited.
      expect(await resolveSponsorOutTarget(sponsor.id, ownerBId)).toBeNull();
    });

    it("never counts opted-out visitors or crawlers, nor anything while counting is off", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      expect(await recordSponsorClick(sponsor.id, browserHeaders(freshIp(), { "sec-gpc": "1" }))).toBe(false);
      expect(await recordSponsorClick(sponsor.id, browserHeaders(freshIp(), { dnt: "1" }))).toBe(false);
      expect(await recordSponsorClick(sponsor.id, new Headers({ "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)", "x-real-ip": freshIp() }))).toBe(false);
      await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: false } });
      invalidatePageAnalyticsCache();
      expect(await recordSponsorClick(sponsor.id, browserHeaders(freshIp()))).toBe(false);
      expect(await recordSponsorBoothScan(sponsor.id, browserHeaders(freshIp()))).toBe(false);
      expect(await totals(sponsor.id)).toEqual({ clicks: 0, scans: 0 });
    });

    it("counts booth scans apart from clicks, with their own repeat window", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const ip = freshIp();
      expect(await recordSponsorBoothScan(sponsor.id, browserHeaders(ip))).toBe(true);
      expect(await recordSponsorBoothScan(sponsor.id, browserHeaders(ip))).toBe(false);
      // A click from the same browser is a different thing and counts.
      expect(await recordSponsorClick(sponsor.id, browserHeaders(ip))).toBe(true);
      expect(await totals(sponsor.id)).toEqual({ clicks: 1, scans: 1 });
    });

    it("adds simultaneous counts without losing any, and drops counts for a deleted sponsor", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      await Promise.all(Array.from({ length: 12 }, (_, index) => addSponsorCount(index % 3 === 0 ? "scan" : "click", sponsor.id)));
      expect(await totals(sponsor.id)).toEqual({ clicks: 8, scans: 4 });
      expect(await stats(sponsor.id)).toHaveLength(1);
      await prisma.eventSponsor.delete({ where: { id: sponsor.id } });
      expect(await stats(sponsor.id)).toHaveLength(0);
      // A late count for the deleted sponsor is simply dropped.
      await expect(addSponsorCount("click", sponsor.id)).resolves.toBeUndefined();
      expect(await stats(sponsor.id)).toHaveLength(0);
    });

    it("refuses negative counts (CHECK constraints)", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      await expect(prisma.eventSponsorDailyStat.create({ data: { sponsorId: sponsor.id, day: new Date("2031-05-14T00:00:00Z"), websiteClicks: -1 } })).rejects.toThrow();
      await expect(prisma.eventPageDailyStat.create({ data: { eventId: event.id, day: new Date("2031-05-14T00:00:00Z"), sponsorSectionViews: -1 } })).rejects.toThrow();
    });
  });

  describe("Partners section views", () => {
    const sectionView = (body: unknown, extra: Record<string, string> = {}) =>
      visitPost(
        new Request(`${ORIGIN}/api/visits`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": BROWSER, "x-real-ip": freshIp(), ...extra },
          body: JSON.stringify(body),
        }),
      );

    it("are counted for live events through POST /api/visits and the scheduler flush, without counting a page view", async () => {
      const event = await makeEvent();
      const draft = await makeEvent({ status: EventStatus.DRAFT });
      for (let index = 0; index < 3; index += 1) expect((await sectionView({ e: event.id, k: "sponsors" })).status).toBe(204);
      expect((await sectionView({ e: event.id, k: "sponsors" }, { "sec-gpc": "1" })).status).toBe(204);
      expect((await sectionView({ e: draft.id, k: "sponsors" })).status).toBe(204);
      await settle();
      await flushPageAnalytics();
      const [day] = await prisma.eventPageDailyStat.findMany({ where: { eventId: event.id } });
      expect(day).toMatchObject({ sponsorSectionViews: 3, views: 0, visitors: 0 });
      expect(await prisma.eventPageDailyStat.count({ where: { eventId: draft.id } })).toBe(0);
      // A page view in the same day keeps the section views.
      expect((await sectionView({ e: event.id })).status).toBe(204);
      await flushPageAnalytics();
      expect((await prisma.eventPageDailyStat.findFirstOrThrow({ where: { eventId: event.id } }))).toMatchObject({ sponsorSectionViews: 3, views: 1 });
    });
  });

  describe("the figures", () => {
    it("adds up each sponsor's own counts, leads and share link, never another sponsor's or event's", async () => {
      const event = await makeEvent();
      const [mine, theirs] = await Promise.all([makeSponsor(event.id), makeSponsor(event.id)]);
      const otherEvent = await makeEvent({ organisationId: orgBId });
      const foreign = await makeSponsor(otherEvent.id);
      const monday = new Date("2031-05-12T00:00:00Z");
      const tuesday = new Date("2031-05-13T00:00:00Z");
      await prisma.eventPageDailyStat.createMany({
        data: [
          { eventId: event.id, day: monday, views: 50, sponsorSectionViews: 20 },
          { eventId: event.id, day: tuesday, views: 30, sponsorSectionViews: 5 },
          { eventId: otherEvent.id, day: monday, views: 99, sponsorSectionViews: 99 },
        ],
      });
      await prisma.eventSponsorDailyStat.createMany({
        data: [
          { sponsorId: mine.id, day: monday, websiteClicks: 4, boothScans: 2 },
          { sponsorId: mine.id, day: tuesday, websiteClicks: 1, boothScans: 0 },
          { sponsorId: theirs.id, day: monday, websiteClicks: 70, boothScans: 70 },
          { sponsorId: foreign.id, day: monday, websiteClicks: 80, boothScans: 80 },
        ],
      });
      const guests = await Promise.all(
        [1, 2, 3].map((index) => prisma.rSVP.create({ data: { eventId: event.id, guestEmail: `lead-${index}-${suffix}@example.test`, guestName: `Lead ${index}`, attendeeKey: `guest:lead-${index}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } })),
      );
      const consent = { consentAt: new Date(), consentVersion: "test" };
      await prisma.sponsorLead.createMany({
        data: [
          { sponsorId: mine.id, rsvpId: guests[0]!.id, sharesName: true, sharesEmail: true, ...consent },
          { sponsorId: mine.id, rsvpId: guests[1]!.id, sharesName: false, sharesEmail: true, ...consent },
          { sponsorId: theirs.id, rsvpId: guests[2]!.id, sharesName: true, sharesEmail: false, ...consent },
        ],
      });
      await prisma.eventTrafficSource.createMany({
        data: [
          { eventId: event.id, day: monday, source: "sponsor", medium: "social", campaign: shareKitCampaign("sponsor", mine.id), views: 9, registrations: 2 },
          { eventId: event.id, day: tuesday, source: "sponsor", medium: "social", campaign: shareKitCampaign("sponsor", mine.id), views: 1, registrations: 0 },
          { eventId: event.id, day: monday, source: "sponsor", medium: "social", campaign: shareKitCampaign("sponsor", theirs.id), views: 60, registrations: 6 },
          { eventId: event.id, day: monday, source: "newsletter", medium: "email", campaign: shareKitCampaign("sponsor", mine.id), views: 500, registrations: 50 },
        ],
      });

      const report = await loadSponsorReport(event.id, mine.id);
      expect(report).toEqual({
        sectionViews: 25,
        websiteClicks: 5,
        boothScans: 2,
        leads: { total: 2, withName: 1, withEmail: 2 },
        shareLink: { visits: 10, registrations: 2 },
        days: [
          { day: "2031-05-13", sectionViews: 5, websiteClicks: 1, boothScans: 0 },
          { day: "2031-05-12", sectionViews: 20, websiteClicks: 4, boothScans: 2 },
        ],
        truncatedDays: false,
      });
      // Another event's sponsor id gets nothing through this event.
      expect(await loadSponsorReport(event.id, foreign.id)).toBeNull();
      const both = await loadSponsorReports(event.id, [mine.id, theirs.id, foreign.id]);
      expect([...both.keys()].sort()).toEqual([mine.id, theirs.id].sort());
      expect(both.get(theirs.id)).toMatchObject({ sectionViews: 25, websiteClicks: 70, leads: { total: 1, withName: 1, withEmail: 0 }, shareLink: { visits: 60, registrations: 6 } });
      // Nothing in the report names a guest.
      expect(JSON.stringify(report)).not.toMatch(/lead-\d|Lead \d|@example\.test/);
    });

    it("counts in Super admin → Adoption once a report is shared", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      await prisma.eventSponsor.update({ where: { id: sponsor.id }, data: { reportShared: true } });
      const adoption = (await loadFeatureAdoption()).features.find((feature) => feature.key === "sponsorReports");
      expect(adoption).toMatchObject({ label: "Sponsor reports shared", group: "Organising" });
      expect(adoption!.organisations).toBeGreaterThanOrEqual(1);
    });
  });
});
