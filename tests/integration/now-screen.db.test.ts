import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { GET as getNow } from "@/app/api/now/[orgSlug]/[eventSlug]/route";
import { GET as getDisplay } from "@/app/api/display/[token]/route";
import { setNowScreenNotice } from "@/app/actions/nowScreen";
import { createDisplayLinkForUser, NOW_SCREEN_AUDIT, revokeDisplayLinkForUser } from "@/lib/core/nowScreen";
import { hashDisplayToken } from "@/lib/nowScreenToken";
import type { NowScreenData } from "@/lib/nowScreen";

const suffix = randomUUID().replace(/-/g, "");
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let scheduleId = "";
let editorId = "";
let invitedId = "";
let outsiderId = "";
let ownerBId = "";
const userIds: string[] = [];
let eventCounter = 0;

/** A minute-precise "now" well inside the event so sessions are running. */
const now = new Date();
const minutes = (offset: number) => new Date(now.getTime() + offset * 60_000);

async function makeEvent(organisationId: string, options: { status?: EventStatus; privacyType?: EventPrivacyType; released?: boolean } = {}) {
  eventCounter += 1;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Now screen event ${eventCounter}`,
      slug: `now-screen-${eventCounter}-${suffix}`,
      startDateTime: minutes(-120),
      endDateTime: minutes(240),
      timezone: "UTC",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
      page: { create: { isPublished: options.released ?? true } },
    },
  });
  const track = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Main Hall", sortOrder: 0 } });
  const workshop = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Workshop room", sortOrder: 1 } });
  const speaker = await prisma.eventSpeaker.create({ data: { eventId: event.id, name: "Ada Example", slug: `ada-${eventCounter}`, visibility: ContentVisibility.PUBLISHED } });
  const hiddenSpeaker = await prisma.eventSpeaker.create({ data: { eventId: event.id, name: "Hidden Speaker", slug: `hidden-${eventCounter}`, visibility: ContentVisibility.DRAFT } });
  const running = await prisma.eventSession.create({
    data: { eventId: event.id, trackId: track.id, title: "Opening keynote", slug: `keynote-${eventCounter}`, startDateTime: minutes(-30), endDateTime: minutes(30), visibility: ContentVisibility.PUBLISHED },
  });
  await prisma.eventSessionSpeaker.createMany({ data: [{ eventSessionId: running.id, speakerId: speaker.id }, { eventSessionId: running.id, speakerId: hiddenSpeaker.id, sortOrder: 1 }] });
  await prisma.eventSession.create({
    data: { eventId: event.id, trackId: track.id, title: "Next talk", slug: `next-${eventCounter}`, startDateTime: minutes(30), endDateTime: minutes(90), visibility: ContentVisibility.PUBLISHED },
  });
  await prisma.eventSession.create({
    data: { eventId: event.id, trackId: track.id, title: "Secret draft session", slug: `draft-${eventCounter}`, startDateTime: minutes(90), endDateTime: minutes(120), visibility: ContentVisibility.DRAFT },
  });
  await prisma.eventSession.create({
    data: { eventId: event.id, trackId: workshop.id, title: "Hands-on workshop", slug: `workshop-${eventCounter}`, startDateTime: minutes(-10), endDateTime: minutes(50), visibility: ContentVisibility.PUBLISHED },
  });
  return { ...event, trackId: track.id, workshopId: workshop.id };
}

function as(userId: string) {
  identity.id = userId;
}

function nowRequest(orgSlug: string, eventSlug: string, init?: RequestInit, query = "") {
  return getNow(new Request(`https://events.example.test/api/now/${orgSlug}/${eventSlug}${query}`, init), { params: Promise.resolve({ orgSlug, eventSlug }) });
}

function displayRequest(token: string, init?: RequestInit, query = "") {
  return getDisplay(new Request(`https://events.example.test/api/display/${token}${query}`, init), { params: Promise.resolve({ token }) });
}

function tokenFrom(path: string) {
  return path.replace(/^\/display\//, "");
}

function audits(eventId: string) {
  return prisma.auditEvent.findMany({ where: { targetType: "Event", targetId: eventId, action: { in: Object.values(NOW_SCREEN_AUDIT) } }, orderBy: { createdAt: "asc" } });
}

describe.sequential("now and next screen", () => {
  beforeAll(async () => {
    orgASlug = `now-a-${suffix}`;
    orgBSlug = `now-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Now screen org A", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Now screen org B", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const labels = ["owner", "admin", "member", "schedule", "editor", "invited", "outsider", "owner-b"];
    const users = await Promise.all(labels.map((label) => prisma.user.create({ data: { name: `Now ${label}`, email: `now-${label}-${suffix}@example.test`, emailVerified: new Date() } })));
    [ownerId, adminId, memberId, scheduleId, editorId, invitedId, outsiderId, ownerBId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: adminId, organisationId: orgAId, role: MembershipRole.ADMIN },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { targetType: "Event", targetId: { in: events.map((event) => event.id) } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("the public screen data", () => {
    it("shows published sessions and speakers only, with a minimal DTO", async () => {
      const event = await makeEvent(orgAId);
      const response = await nowRequest(orgASlug, event.slug);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const text = await response.text();
      const data = JSON.parse(text) as NowScreenData;
      expect(data.event).toEqual({ title: event.title, timezone: "UTC", start: event.startDateTime.toISOString(), end: event.endDateTime.toISOString() });
      expect(data.tracks.map((track) => track.name)).toEqual(["Main Hall", "Workshop room"]);
      const main = data.tracks[0]!;
      expect(main.sessions.map((session) => session.title)).toEqual(["Opening keynote", "Next talk"]);
      expect(main.sessions[0]!.speakers).toEqual(["Ada Example"]);
      expect(text).not.toContain("Secret draft session");
      expect(text).not.toContain("Hidden Speaker");
      expect(text).not.toContain("@example.test");
      expect(text).not.toContain(orgAId);
    });

    it("answers 304 to a matching If-None-Match and 200 again once the programme changes", async () => {
      const event = await makeEvent(orgAId);
      const first = await nowRequest(orgASlug, event.slug);
      const etag = first.headers.get("etag")!;
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
      const same = await nowRequest(orgASlug, event.slug, { headers: { "If-None-Match": etag } });
      expect(same.status).toBe(304);

      await prisma.eventSession.updateMany({ where: { eventId: event.id, title: "Opening keynote" }, data: { delayMinutes: 10 } });
      const changed = await nowRequest(orgASlug, event.slug, { headers: { "If-None-Match": etag } });
      expect(changed.status).toBe(200);
      const data = (await changed.json()) as NowScreenData;
      expect(data.tracks[0]!.sessions[0]).toMatchObject({ title: "Opening keynote", overrunMinutes: 10, end: minutes(40).toISOString() });
      expect(data.tracks[0]!.sessions[1]).toMatchObject({ title: "Next talk", lateMinutes: 10, start: minutes(40).toISOString() });
    });

    it("narrows to one room with ?room= or ?track=", async () => {
      const event = await makeEvent(orgAId);
      const byRoom = (await (await nowRequest(orgASlug, event.slug, undefined, "?room=workshop%20ROOM")).json()) as NowScreenData;
      expect(byRoom.tracks.map((track) => track.name)).toEqual(["Workshop room"]);
      expect(byRoom.filtered).toBe(true);
      const byId = (await (await nowRequest(orgASlug, event.slug, undefined, `?track=${event.trackId}`)).json()) as NowScreenData;
      expect(byId.tracks.map((track) => track.name)).toEqual(["Main Hall"]);
    });

    it("is not found for drafts, hidden, cancelled and unreleased events, unless an organiser previews", async () => {
      for (const options of [{ status: EventStatus.DRAFT }, { status: EventStatus.HIDDEN }, { status: EventStatus.CANCELLED }, { released: false }]) {
        const event = await makeEvent(orgAId, options);
        expect((await nowRequest(orgASlug, event.slug)).status, JSON.stringify(options)).toBe(404);
        as(memberId);
        expect((await nowRequest(orgASlug, event.slug)).status, JSON.stringify(options)).toBe(404);
        as(ownerId);
        expect((await nowRequest(orgASlug, event.slug)).status, JSON.stringify(options)).toBe(200);
        as("");
      }
    });

    it("follows invite-only privacy: invited, signed-in guests only", async () => {
      const event = await makeEvent(orgAId, { privacyType: EventPrivacyType.INVITE_ONLY });
      await prisma.eventInvite.create({ data: { eventId: event.id, email: `now-invited-${suffix}@example.test` } });
      expect((await nowRequest(orgASlug, event.slug)).status).toBe(404);
      as(outsiderId);
      expect((await nowRequest(orgASlug, event.slug)).status).toBe(404);
      as(invitedId);
      expect((await nowRequest(orgASlug, event.slug)).status).toBe(200);
    });

    it("never resolves an event through another organisation's address", async () => {
      const event = await makeEvent(orgAId);
      expect((await nowRequest(orgBSlug, event.slug)).status).toBe(404);
      expect((await nowRequest(`missing-${suffix}`, event.slug)).status).toBe(404);
      as(ownerBId);
      expect((await nowRequest(orgBSlug, event.slug)).status).toBe(404);
    });
  });

  describe("the notice", () => {
    it("lets owners, admins and programme collaborators set it, and shows it on the screen", async () => {
      const event = await makeEvent(orgAId);
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: scheduleId, permissions: [EventPermission.PUBLISH_AND_SCHEDULE] } });
      for (const [userId, notice] of [[ownerId, "Lunch\nis served"], [adminId, "Doors close at 18:00"], [scheduleId, "Workshop moved to room 2"]] as const) {
        as(userId);
        const result = await setNowScreenNotice({ organisationSlug: orgASlug, eventId: event.id, notice });
        expect(result.ok, userId).toBe(true);
      }
      as("");
      const data = (await (await nowRequest(orgASlug, event.slug)).json()) as NowScreenData;
      expect(data.notice).toBe("Workshop moved to room 2");
      const stored = await prisma.eventNowScreen.findUniqueOrThrow({ where: { eventId: event.id } });
      expect(stored.notice).toBe("Workshop moved to room 2");

      const rows = await audits(event.id);
      expect(rows.map((row) => row.action)).toEqual([NOW_SCREEN_AUDIT.noticeSet, NOW_SCREEN_AUDIT.noticeSet, NOW_SCREEN_AUDIT.noticeSet]);
      expect(rows[0]!.metadata).toEqual({ cleared: false, length: "Lunch is served".length });
      for (const row of rows) expect(JSON.stringify(row.metadata)).not.toMatch(/Lunch|Doors|Workshop/);

      // Saving the same text again changes nothing and audits nothing.
      as(ownerId);
      expect((await setNowScreenNotice({ organisationSlug: orgASlug, eventId: event.id, notice: "Workshop moved to room 2" })).ok).toBe(true);
      expect(await audits(event.id)).toHaveLength(3);
      // Clearing it removes it from the screen.
      expect((await setNowScreenNotice({ organisationSlug: orgASlug, eventId: event.id, notice: "" })).ok).toBe(true);
      as("");
      expect(((await (await nowRequest(orgASlug, event.slug)).json()) as NowScreenData).notice).toBeNull();
    });

    it("refuses members, other grants, other organisations, signed-out callers and long notices", async () => {
      const event = await makeEvent(orgAId);
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: editorId, permissions: [EventPermission.EDIT_DETAILS, EventPermission.CHECK_IN, EventPermission.MANAGE_REGISTRATIONS] } });
      for (const userId of [memberId, editorId, outsiderId, ownerBId, ""]) {
        as(userId);
        const result = await setNowScreenNotice({ organisationSlug: orgASlug, eventId: event.id, notice: "Hello" });
        expect(result.ok, userId).toBe(false);
      }
      as(ownerBId);
      expect((await setNowScreenNotice({ organisationSlug: orgBSlug, eventId: event.id, notice: "Hello" })).ok).toBe(false);
      as(ownerId);
      const long = await setNowScreenNotice({ organisationSlug: orgASlug, eventId: event.id, notice: "x".repeat(201) });
      expect(long).toEqual({ ok: false, error: "Keep the notice to 200 characters." });
      expect(await prisma.eventNowScreen.findUnique({ where: { eventId: event.id } })).toBeNull();
      expect(await audits(event.id)).toHaveLength(0);
    });

    it("is held to one short line by the database as well", async () => {
      const event = await makeEvent(orgAId);
      await expect(prisma.eventNowScreen.create({ data: { eventId: event.id, notice: "a\nb" } })).rejects.toThrow();
      await expect(prisma.eventNowScreen.create({ data: { eventId: event.id, notice: "x".repeat(201) } })).rejects.toThrow();
      await expect(prisma.eventNowScreen.create({ data: { eventId: event.id, displayTokenHash: "not-a-digest", displayTokenCreatedAt: new Date() } })).rejects.toThrow();
      await expect(prisma.eventNowScreen.create({ data: { eventId: event.id, displayTokenHash: "a".repeat(64) } })).rejects.toThrow();
    });
  });

  describe("display links", () => {
    it("opens an invite-only event's screen without signing in, storing only the digest and auditing no token", async () => {
      const event = await makeEvent(orgAId, { privacyType: EventPrivacyType.INVITE_ONLY });
      const created = await createDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id });
      expect(created.ok).toBe(true);
      if (!created.ok || !created.data) return;
      expect(created.data.replaced).toBe(false);
      const token = tokenFrom(created.data.path);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const stored = await prisma.eventNowScreen.findUniqueOrThrow({ where: { eventId: event.id } });
      expect(stored.displayTokenHash).toBe(hashDisplayToken(token));
      expect(JSON.stringify(stored)).not.toContain(token);
      const rows = await audits(event.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: NOW_SCREEN_AUDIT.displayLinkCreated, actorUserId: ownerId, organisationId: orgAId });
      expect(JSON.stringify(rows[0]!.metadata)).not.toContain(token);
      expect(JSON.stringify(rows[0]!.metadata)).not.toContain(stored.displayTokenHash!);

      expect((await nowRequest(orgASlug, event.slug)).status).toBe(404);
      const response = await displayRequest(token);
      expect(response.status).toBe(200);
      const data = (await response.json()) as NowScreenData;
      expect(data.tracks[0]!.sessions[0]!.title).toBe("Opening keynote");
      const filtered = (await (await displayRequest(token, undefined, "?track=workshop%20room")).json()) as NowScreenData;
      expect(filtered.tracks.map((track) => track.name)).toEqual(["Workshop room"]);
      const etag = response.headers.get("etag")!;
      expect((await displayRequest(token, { headers: { "If-None-Match": etag } })).status).toBe(304);
    });

    it("stops the old link when it is replaced or turned off", async () => {
      const event = await makeEvent(orgAId, { privacyType: EventPrivacyType.INVITE_ONLY });
      const first = await createDisplayLinkForUser(adminId, { organisationSlug: orgASlug, eventId: event.id });
      const second = await createDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id });
      if (!first.ok || !first.data || !second.ok || !second.data) throw new Error("link creation failed");
      expect(second.data.replaced).toBe(true);
      expect((await displayRequest(tokenFrom(first.data.path))).status).toBe(404);
      expect((await displayRequest(tokenFrom(second.data.path))).status).toBe(200);

      expect((await revokeDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id })).ok).toBe(true);
      expect((await displayRequest(tokenFrom(second.data.path))).status).toBe(404);
      const stored = await prisma.eventNowScreen.findUniqueOrThrow({ where: { eventId: event.id } });
      expect(stored).toMatchObject({ displayTokenHash: null, displayTokenCreatedAt: null });
      // Turning off a link that is already off changes nothing and audits nothing.
      expect((await revokeDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id })).ok).toBe(true);
      const rows = await audits(event.id);
      expect(rows.map((row) => row.action)).toEqual([NOW_SCREEN_AUDIT.displayLinkCreated, NOW_SCREEN_AUDIT.displayLinkCreated, NOW_SCREEN_AUDIT.displayLinkRevoked]);
      expect(rows[1]!.metadata).toEqual({ replaced: true });
    });

    it("leaves exactly one working link when two admins create one at the same time", async () => {
      const event = await makeEvent(orgAId);
      const results = await Promise.all([
        createDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id }),
        createDisplayLinkForUser(adminId, { organisationSlug: orgASlug, eventId: event.id }),
      ]);
      const tokens = results.map((result) => (result.ok && result.data ? tokenFrom(result.data.path) : ""));
      expect(tokens.every(Boolean)).toBe(true);
      const statuses = await Promise.all(tokens.map(async (token) => (await displayRequest(token)).status));
      expect(statuses.sort()).toEqual([200, 404]);
      expect(await prisma.eventNowScreen.count({ where: { eventId: event.id } })).toBe(1);
    });

    it("works only while the event is live", async () => {
      const event = await makeEvent(orgAId, { privacyType: EventPrivacyType.INVITE_ONLY });
      const created = await createDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id });
      if (!created.ok || !created.data) throw new Error("link creation failed");
      const token = tokenFrom(created.data.path);
      for (const data of [{ status: EventStatus.DRAFT }, { status: EventStatus.HIDDEN }, { status: EventStatus.CANCELLED }]) {
        await prisma.event.update({ where: { id: event.id }, data });
        expect((await displayRequest(token)).status, data.status).toBe(404);
      }
      await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.PUBLISHED } });
      await prisma.eventPage.update({ where: { eventId: event.id }, data: { isPublished: false } });
      expect((await displayRequest(token)).status).toBe(404);
      await prisma.eventPage.update({ where: { eventId: event.id }, data: { isPublished: true } });
      expect((await displayRequest(token)).status).toBe(200);
    });

    it("refuses members, every collaborator grant, other organisations and signed-out callers", async () => {
      const event = await makeEvent(orgAId);
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: scheduleId, permissions: Object.values(EventPermission) } });
      for (const userId of [memberId, scheduleId, outsiderId, ownerBId, null]) {
        const created = await createDisplayLinkForUser(userId, { organisationSlug: orgASlug, eventId: event.id });
        expect(created.ok, String(userId)).toBe(false);
      }
      expect((await createDisplayLinkForUser(ownerBId, { organisationSlug: orgBSlug, eventId: event.id })).ok).toBe(false);
      const created = await createDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id });
      if (!created.ok || !created.data) throw new Error("link creation failed");
      for (const userId of [memberId, scheduleId, ownerBId, null]) {
        expect((await revokeDisplayLinkForUser(userId, { organisationSlug: orgASlug, eventId: event.id })).ok, String(userId)).toBe(false);
      }
      expect((await revokeDisplayLinkForUser(ownerBId, { organisationSlug: orgBSlug, eventId: event.id })).ok).toBe(false);
      expect((await displayRequest(tokenFrom(created.data.path))).status).toBe(200);
      expect(await audits(event.id)).toHaveLength(1);
    });

    it("treats unknown, malformed and altered tokens as the same not-found, and cascades with the event", async () => {
      const event = await makeEvent(orgAId);
      const created = await createDisplayLinkForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id });
      if (!created.ok || !created.data) throw new Error("link creation failed");
      const token = tokenFrom(created.data.path);
      const altered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
      for (const value of [altered, "a".repeat(43), "short", `${token}x`, hashDisplayToken(token)]) {
        const response = await displayRequest(value);
        expect(response.status, value).toBe(404);
        expect(await response.text()).not.toContain(event.title);
      }
      await prisma.event.delete({ where: { id: event.id } });
      expect(await prisma.eventNowScreen.findUnique({ where: { eventId: event.id } })).toBeNull();
      expect((await displayRequest(token)).status).toBe(404);
    });
  });
});
