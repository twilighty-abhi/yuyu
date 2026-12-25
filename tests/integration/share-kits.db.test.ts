import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const renders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<object>()), checkRateLimitById: async () => true }));
// The image itself is covered by tests/unit/share-kits.test.ts; here only who may get one matters.
vi.mock("next/og", () => ({
  ImageResponse: class {
    constructor() {
      renders.count += 1;
    }
    async arrayBuffer() {
      return new TextEncoder().encode("png-bytes").buffer;
    }
  },
}));

import { prisma } from "@/lib/db";
import { clearRenderCaches } from "@/lib/imageWork";
import { saveShareKitSettings } from "@/app/actions/shareKits";
import { loadAttendeeShareCard, loadSpeakerShareCard, loadSponsorShareCard, ownUploadKey, shareKitAvailability } from "@/lib/shareKitData";
import { loadShareKitReach } from "@/lib/eventDashboard/shareKitReach";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { shareKitCampaign } from "@/lib/shareKits";
import { GET as kitRoute } from "@/app/api/share-kit/[kind]/[id]/route";
import { GET as ticketRoute } from "@/app/api/ticket/[token]/share-card/route";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const userIds: string[] = [];
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let memberId = "";
let editorId = "";
let checkInOnlyId = "";
let ownerBId = "";
let counter = 0;

type EventOptions = { status?: EventStatus; privacyType?: EventPrivacyType; page?: { isPublished?: boolean; shareKitsEnabled?: boolean } | null; organisationId?: string; cover?: string | null };

async function makeEvent(options: EventOptions = {}) {
  counter += 1;
  const organisationId = options.organisationId ?? orgAId;
  const status = options.status ?? EventStatus.PUBLISHED;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Kit event ${counter}`,
      slug: `kit-${counter}-${suffix}`,
      startDateTime: new Date("2030-03-14T18:00:00.000Z"),
      endDateTime: new Date("2030-03-14T21:00:00.000Z"),
      timezone: "Europe/London",
      status,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
      coverImageUrl: options.cover ?? null,
    },
  });
  if (options.page !== null) {
    await prisma.eventPage.create({
      data: { eventId: event.id, isPublished: options.page?.isPublished ?? status === EventStatus.PUBLISHED, shareKitsEnabled: options.page?.shareKitsEnabled ?? true, accentColor: "#4b3fa8" },
    });
  }
  return event;
}

async function makeSpeaker(eventId: string, visibility: ContentVisibility = ContentVisibility.PUBLISHED, photoUrl: string | null = null) {
  counter += 1;
  return prisma.eventSpeaker.create({ data: { eventId, name: `Ada ${counter}`, slug: `ada-${counter}`, headline: "Engineer", visibility, photoUrl } });
}

async function makeSponsor(eventId: string, visibility: ContentVisibility = ContentVisibility.PUBLISHED) {
  counter += 1;
  return prisma.eventSponsor.create({ data: { eventId, name: `Acme ${counter}`, visibility } });
}

async function makeGuest(eventId: string, status: RsvpStatus = RsvpStatus.CONFIRMED, guestName: string | null = "Grace Hopper") {
  counter += 1;
  const email = `kit-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName, attendeeKey: `guest:${email}`, status } });
}

const kit = (kind: string, id: string) => kitRoute(new Request(`http://localhost/api/share-kit/${kind}/${id}`), { params: Promise.resolve({ kind, id }) } as never);
const ticketCard = (token: string, query = "") =>
  ticketRoute(new Request(`http://localhost/api/ticket/${token}/share-card${query}`), { params: Promise.resolve({ token }) } as never);

function as(userId: string) {
  identity.id = userId;
}

describe.sequential("share kits", () => {
  beforeAll(async () => {
    orgASlug = `kits-a-${suffix}`;
    orgBSlug = `kits-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "member", "editor", "checkin", "owner-b"].map((label) => prisma.user.create({ data: { name: `Kit ${label}`, email: `kit-${label}-${suffix}@example.test` } })),
    );
    [ownerId, memberId, editorId, checkInOnlyId, ownerBId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
    renders.count = 0;
    clearRenderCaches();
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    const eventIds = events.map((event) => event.id);
    // Sessions restrict their track's deletion, so they go first.
    await prisma.eventSession.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { targetType: "Event", targetId: { in: eventIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("who and what may be shared", () => {
    it("serves a published speaker of a public, published event, with their first published session", async () => {
      const event = await makeEvent();
      const speaker = await makeSpeaker(event.id, ContentVisibility.PUBLISHED, `/api/uploads/organisations/${orgAId}/event-speakers/${randomUUID()}.webp`);
      const track = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Main" } });
      const sessionData = (title: string, hour: number, visibility: ContentVisibility) => ({
        eventId: event.id,
        trackId: track.id,
        title,
        slug: `${title.toLowerCase().replace(/\W+/g, "-")}-${counter}`,
        startDateTime: new Date(`2030-03-14T${hour}:00:00.000Z`),
        endDateTime: new Date(`2030-03-14T${hour}:30:00.000Z`),
        visibility,
      });
      const [late, early, draft] = await Promise.all([
        prisma.eventSession.create({ data: sessionData("Late talk", 20, ContentVisibility.PUBLISHED) }),
        prisma.eventSession.create({ data: sessionData("Early talk", 19, ContentVisibility.PUBLISHED) }),
        prisma.eventSession.create({ data: sessionData("Secret talk", 18, ContentVisibility.DRAFT) }),
      ]);
      await prisma.eventSessionSpeaker.createMany({ data: [late, early, draft].map((session) => ({ eventSessionId: session.id, speakerId: speaker.id })) });

      const card = await loadSpeakerShareCard(speaker.id);
      expect(card).toMatchObject({
        kind: "speaker",
        eventId: event.id,
        orgSlug: orgASlug,
        eventTitle: event.title,
        organisationName: "Example Makers",
        personName: speaker.name,
        personDetail: "Early talk",
        accent: "#4B3FA8",
        background: "ink",
        dateLine: "Thursday, 14 March 2030",
      });
      expect(card?.imageKey).toMatch(new RegExp(`^organisations/${orgAId}/event-speakers/`));

      const response = await kit("speaker", speaker.id);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
    });

    it("refuses draft and hidden speakers and sponsors with the same 404 as an unknown id", async () => {
      const event = await makeEvent();
      const [draftSpeaker, hiddenSpeaker, draftSponsor] = await Promise.all([
        makeSpeaker(event.id, ContentVisibility.DRAFT),
        makeSpeaker(event.id, ContentVisibility.HIDDEN),
        makeSponsor(event.id, ContentVisibility.DRAFT),
      ]);
      expect(await loadSpeakerShareCard(draftSpeaker.id)).toBeNull();
      expect(await loadSpeakerShareCard(hiddenSpeaker.id)).toBeNull();
      expect(await loadSponsorShareCard(draftSponsor.id)).toBeNull();
      const responses = await Promise.all([kit("speaker", draftSpeaker.id), kit("speaker", hiddenSpeaker.id), kit("sponsor", draftSponsor.id), kit("speaker", "ckunknown0000000000000000")]);
      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).toBe("");
      }
      expect(renders.count).toBe(0);
    });

    it("refuses every event that is not public and published, or has kits turned off", async () => {
      const events = await Promise.all([
        makeEvent({ status: EventStatus.DRAFT }),
        makeEvent({ status: EventStatus.HIDDEN }),
        makeEvent({ status: EventStatus.CANCELLED }),
        makeEvent({ page: { isPublished: false } }),
        makeEvent({ page: null }),
        makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY }),
        makeEvent({ page: { shareKitsEnabled: false } }),
      ]);
      for (const event of events) {
        const [speaker, sponsor] = await Promise.all([makeSpeaker(event.id), makeSponsor(event.id)]);
        expect(await loadSpeakerShareCard(speaker.id), event.slug).toBeNull();
        expect(await loadSponsorShareCard(sponsor.id), event.slug).toBeNull();
        expect((await kit("speaker", speaker.id)).status).toBe(404);
        expect((await kit("sponsor", sponsor.id)).status).toBe(404);
      }
      expect(renders.count).toBe(0);
    });

    it("starts with kits off, so nothing is served until an organiser turns them on", async () => {
      const event = await makeEvent({ page: null });
      // A page row created without naming the switch, as every existing and new event page is.
      const page = await prisma.eventPage.create({ data: { eventId: event.id, isPublished: true } });
      expect(page.shareKitsEnabled).toBe(false);
      expect(shareKitAvailability({ status: event.status, privacyType: event.privacyType, page })).toEqual({ available: false, reason: "Share kits are turned off for this event." });
      expect(shareKitAvailability({ status: event.status, privacyType: event.privacyType, page: null })).toMatchObject({ available: false });
      const [speaker, sponsor, guest] = await Promise.all([makeSpeaker(event.id), makeSponsor(event.id), makeGuest(event.id)]);
      expect(await loadSpeakerShareCard(speaker.id)).toBeNull();
      expect(await loadSponsorShareCard(sponsor.id)).toBeNull();
      expect(await loadAttendeeShareCard(guest.checkInToken, false)).toBeNull();
      expect((await kit("speaker", speaker.id)).status).toBe(404);
      expect((await ticketCard(guest.checkInToken)).status).toBe(404);
      expect(renders.count).toBe(0);

      as(ownerId);
      expect(await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: true, background: "ink" })).toEqual({ ok: true });
      expect(await loadSpeakerShareCard(speaker.id)).toMatchObject({ kind: "speaker" });
      expect(await loadAttendeeShareCard(guest.checkInToken, false)).toMatchObject({ kind: "attendee" });
    });

    it("serves unlisted and approval-only events, whose pages are public to anyone with the link", async () => {
      const approval = await makeEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      const sponsor = await makeSponsor(approval.id);
      expect(await loadSponsorShareCard(sponsor.id)).toMatchObject({ kind: "sponsor", personName: sponsor.name, personDetail: null });
    });

    it("never embeds an image that is not the organisation's own upload", async () => {
      const event = await makeEvent({ cover: `/api/uploads/organisations/${orgBId}/event-covers/${randomUUID()}.webp` });
      const foreign = await makeSpeaker(event.id, ContentVisibility.PUBLISHED, `https://elsewhere.example.org/api/uploads/organisations/${orgBId}/event-speakers/${randomUUID()}.webp`);
      const card = await loadSpeakerShareCard(foreign.id);
      expect(card?.imageKey).toBeNull();
      expect(card?.coverKey).toBeNull();
      expect(ownUploadKey("https://old.example.org/api/uploads/organisations/org1/event-covers/a.webp", "org1", "event-covers")).toBe("organisations/org1/event-covers/a.webp");
      expect(ownUploadKey("/api/uploads/organisations/org1/event-covers/../x.webp", "org1", "event-covers")).toBeNull();
      expect(ownUploadKey("/api/uploads/organisations/org1/event-speakers/a.webp", "org1", "event-covers")).toBeNull();
    });
  });

  describe("guest cards", () => {
    it("gives a confirmed guest a card without their name unless they ask", async () => {
      const event = await makeEvent();
      const guest = await makeGuest(event.id);
      expect(await loadAttendeeShareCard(guest.checkInToken, false)).toMatchObject({ kind: "attendee", personName: null, imageKey: null });
      expect(await loadAttendeeShareCard(guest.checkInToken, true)).toMatchObject({ personName: "Grace Hopper" });
      const unnamed = await makeGuest(event.id, RsvpStatus.CONFIRMED, null);
      // No name made up from the email address.
      expect((await loadAttendeeShareCard(unnamed.checkInToken, true))?.personName).toBeNull();

      const response = await ticketCard(guest.checkInToken, "?name=1");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    });

    it("gives nothing to a guest who is not confirmed, or when the event may not be shared", async () => {
      const event = await makeEvent();
      const waiting = await Promise.all([makeGuest(event.id, RsvpStatus.WAITLISTED), makeGuest(event.id, RsvpStatus.PENDING_APPROVAL), makeGuest(event.id, RsvpStatus.REJECTED)]);
      const blocked = await Promise.all([makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY }), makeEvent({ page: { shareKitsEnabled: false } }), makeEvent({ status: EventStatus.DRAFT })]);
      const blockedGuests = await Promise.all(blocked.map((row) => makeGuest(row.id)));
      for (const guest of [...waiting, ...blockedGuests]) {
        expect(await loadAttendeeShareCard(guest.checkInToken, true)).toBeNull();
        const response = await ticketCard(guest.checkInToken);
        expect(response.status).toBe(404);
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      }
      expect(await loadAttendeeShareCard("unknownTicketToken123", false)).toBeNull();
      expect(renders.count).toBe(0);
    });
  });

  describe("settings", () => {
    it("lets an owner turn kits off and choose a background, audited without anything secret", async () => {
      const event = await makeEvent();
      const speaker = await makeSpeaker(event.id);
      as(ownerId);
      expect(await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: false, background: "cover" })).toEqual({ ok: true });
      expect(await prisma.eventPage.findUniqueOrThrow({ where: { eventId: event.id }, select: { shareKitsEnabled: true, shareKitBackground: true, isPublished: true } })).toEqual({
        shareKitsEnabled: false,
        shareKitBackground: "cover",
        isPublished: true,
      });
      expect(await loadSpeakerShareCard(speaker.id)).toBeNull();
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { targetType: "Event", targetId: event.id, action: "EVENT_SHARE_KITS_UPDATED" } });
      expect(audit).toMatchObject({ actorUserId: ownerId, organisationId: orgAId, metadata: { enabled: false, background: "cover" } });

      expect(await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: true, background: "light" })).toEqual({ ok: true });
      expect(await loadSpeakerShareCard(speaker.id)).toMatchObject({ background: "light" });
    });

    it("lets a co-organiser with Edit details change them, and nobody without it", async () => {
      const event = await makeEvent();
      await prisma.eventCollaborator.createMany({
        data: [
          { eventId: event.id, userId: editorId, permissions: [EventPermission.EDIT_DETAILS] },
          { eventId: event.id, userId: checkInOnlyId, permissions: [EventPermission.CHECK_IN] },
        ],
      });
      as(editorId);
      expect(await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: true, background: "accent" })).toEqual({ ok: true });
      for (const userId of [memberId, checkInOnlyId, ownerBId, ""]) {
        as(userId);
        const result = await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: false, background: "ink" });
        expect(result.ok, userId || "signed out").toBe(false);
      }
      expect(await prisma.eventPage.findUniqueOrThrow({ where: { eventId: event.id }, select: { shareKitsEnabled: true, shareKitBackground: true } })).toEqual({ shareKitsEnabled: true, shareKitBackground: "accent" });
    });

    it("refuses another organisation's event even under the caller's own organisation", async () => {
      const event = await makeEvent();
      as(ownerBId);
      const result = await saveShareKitSettings({ organisationSlug: orgBSlug, eventId: event.id, enabled: false, background: "ink" });
      expect(result.ok).toBe(false);
      expect((await prisma.eventPage.findUniqueOrThrow({ where: { eventId: event.id } })).shareKitsEnabled).toBe(true);
    });

    it("refuses unknown backgrounds and extra fields", async () => {
      const event = await makeEvent();
      as(ownerId);
      expect((await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: true, background: "neon" })).ok).toBe(false);
      expect((await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: true, background: "ink", isPublished: true })).ok).toBe(false);
      await expect(prisma.eventPage.update({ where: { eventId: event.id }, data: { shareKitBackground: "neon" } })).rejects.toThrow(/EventPage_share_kit_background_known/);
    });

    it("creates a missing page row that follows the event's published status", async () => {
      const draft = await makeEvent({ status: EventStatus.DRAFT, page: null });
      const live = await makeEvent({ page: null });
      as(ownerId);
      for (const event of [draft, live]) {
        expect(await saveShareKitSettings({ organisationSlug: orgASlug, eventId: event.id, enabled: true, background: "ink" })).toEqual({ ok: true });
      }
      expect((await prisma.eventPage.findUniqueOrThrow({ where: { eventId: draft.id } })).isPublished).toBe(false);
      expect((await prisma.eventPage.findUniqueOrThrow({ where: { eventId: live.id } })).isPublished).toBe(true);
    });
  });

  describe("analytics", () => {
    it("adds up visits and sign-ups per speaker, sponsor and guest links, counts only", async () => {
      const event = await makeEvent();
      const other = await makeEvent();
      const [speaker, sponsor, otherSpeaker] = await Promise.all([makeSpeaker(event.id), makeSponsor(event.id), makeSpeaker(other.id)]);
      const day = (d: number) => new Date(Date.UTC(2030, 2, d));
      await prisma.eventTrafficSource.createMany({
        data: [
          { eventId: event.id, day: day(1), source: "speaker", medium: "social", campaign: shareKitCampaign("speaker", speaker.id), views: 10, registrations: 2 },
          { eventId: event.id, day: day(2), source: "speaker", medium: "social", campaign: shareKitCampaign("speaker", speaker.id), views: 5, registrations: 1 },
          { eventId: event.id, day: day(1), source: "sponsor", medium: "social", campaign: shareKitCampaign("sponsor", sponsor.id), views: 7, registrations: 4 },
          { eventId: event.id, day: day(1), source: "attendee", medium: "social", campaign: "", views: 3, registrations: 1 },
          // Another event's speaker id is not named here, and other sources are not kits.
          { eventId: event.id, day: day(1), source: "speaker", medium: "social", campaign: shareKitCampaign("speaker", otherSpeaker.id), views: 1, registrations: 0 },
          { eventId: event.id, day: day(1), source: "speaker", medium: "email", campaign: shareKitCampaign("speaker", speaker.id), views: 50, registrations: 50 },
          { eventId: event.id, day: day(1), source: "yuyu", medium: "email", campaign: "b-x", views: 50, registrations: 50 },
          { eventId: other.id, day: day(1), source: "speaker", medium: "social", campaign: shareKitCampaign("speaker", otherSpeaker.id), views: 99, registrations: 99 },
        ],
      });
      const reach = await loadShareKitReach(event.id);
      expect(reach).toEqual({
        visits: 26,
        registrations: 8,
        rows: [
          { kind: "sponsor", id: sponsor.id, name: sponsor.name, removed: false, visits: 7, registrations: 4 },
          { kind: "speaker", id: speaker.id, name: speaker.name, removed: false, visits: 15, registrations: 3 },
          { kind: "attendee", id: null, name: "Guests sharing that they’re going", removed: false, visits: 3, registrations: 1 },
          { kind: "speaker", id: otherSpeaker.id, name: "Removed speaker", removed: true, visits: 1, registrations: 0 },
        ],
      });
      const empty = await makeEvent();
      expect(await loadShareKitReach(empty.id)).toBeNull();
    });

    it("counts organisations whose events had share kit visits on the Adoption page", async () => {
      const shareKits = (data: Awaited<ReturnType<typeof loadFeatureAdoption>>) => data.features.find((row) => row.key === "shareKits")!;
      const before = await loadFeatureAdoption();
      expect(shareKits(before)).toMatchObject({ label: "Share kit links visited", group: "Organising" });
      const [withKits, emailOnly] = await Promise.all([makeEvent({ organisationId: orgBId }), makeEvent({ organisationId: orgBId })]);
      await prisma.eventTrafficSource.createMany({
        data: [
          { eventId: withKits.id, day: new Date(Date.UTC(2030, 2, 1)), source: "attendee", medium: "social", campaign: "", views: 1 },
          { eventId: emailOnly.id, day: new Date(Date.UTC(2030, 2, 1)), source: "yuyu", medium: "email", campaign: "b-x", views: 1 },
        ],
      });
      const after = await loadFeatureAdoption();
      expect(shareKits(after).organisations - shareKits(before).organisations).toBe(1);
    });
  });
});
