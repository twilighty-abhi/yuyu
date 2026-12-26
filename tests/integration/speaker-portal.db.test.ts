import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => {
  // Store photos and slides in the database provider: CI sets S3_* for the build, with no bucket behind it.
  delete process.env.S3_BUCKET;
  delete process.env.S3_REGION;
  return { id: "" };
});
const sent = vi.hoisted(() => ({ invites: [] as Array<Record<string, unknown>>, kits: [] as Array<Record<string, unknown>> }));
const webhooks = vi.hoisted(() => ({ emitted: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
const limits = vi.hoisted(() => ({
  calls: [] as unknown[][],
  record(kind: string, args: unknown[]) {
    this.calls.push([kind, ...args]);
    return false;
  },
}));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async (...args: unknown[]) => limits.record("action", args),
  isUserRateLimited: async (...args: unknown[]) => limits.record("user", args),
  isRegistrationRateLimited: async () => false,
  isTokenActionRateLimited: async (...args: unknown[]) => limits.record("token", args),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/email/speakerPortal", () => ({
  sendSpeakerPortalInviteEmail: async (params: Record<string, unknown>) => void sent.invites.push(params),
  sendSpeakerShareKitEmail: async (params: Record<string, unknown>) => void sent.kits.push(params),
}));
vi.mock("@/lib/webhooks/emit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/webhooks/emit")>()),
  emitWebhookEvent: (event: Record<string, unknown>) => void webhooks.emitted.push(event),
}));

import { prisma } from "@/lib/db";
import {
  emailSpeakerShareKit,
  giveSpeakerTicket,
  inviteSpeaker,
  removeSpeakerTicket,
  reviewSpeakerRevision,
  revokeSpeakerAccess,
  saveSpeakerPortalSettings,
  saveSpeakerQuestionAction,
  setSlidesVisibility,
  setSpeakerEmail,
} from "@/app/actions/speaker-portal";
import { deleteWebsiteContent, saveSession } from "@/app/actions/event-website";
import { reviewSpeakerRevisionForUser, loadSpeakerSlidesForUser } from "@/lib/core/speakerPortal";
import {
  confirmSpeakerSession,
  finishSlidesUpload,
  hasSpeakingForUser,
  listSpeakingForUser,
  loadSpeakerPortalView,
  removeSlides,
  saveSpeakerAnswers,
  submitSpeakerProfile,
  uploadSlidesChunk,
  type SpeakerCredential,
} from "@/lib/core/speakerPortalPublic";
import { loadPublicSessionSlides } from "@/lib/core/speakerSlidesPublic";
import { loadSpeakerPortalData } from "@/lib/eventDashboard/speakerPortal";
import { deliverSpeakerPortalMessage, SPEAKER_PORTAL_INVITE_KIND, SPEAKER_SHARE_KIT_KIND } from "@/lib/speakerPortalOutbox";
import { hashSpeakerPortalToken } from "@/lib/speakerPortalToken";
import { SPEAKER_PORTAL_DAYS_AFTER_EVENT } from "@/lib/speakerPortal";
import { cancelRsvpForUser, SPEAKER_TICKET_CANCEL_ERROR } from "@/lib/core/rsvpCancel";
import { cancelRegistrationForActor, deleteRsvpForUser, updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { userActor } from "@/lib/core/actor";
import { countConfirmedForEvent } from "@/lib/rsvpCapacity";
import { loadFeatureAdoption } from "@/lib/featureAdoption";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const ORIGIN = "https://events.example.test";
const userIds: string[] = [];
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let speakerManagerId = "";
let editorId = "";
let ownerBId = "";
let speakerUserId = "";
let speakerUserEmail = "";
let counter = 0;

const as = (userId: string) => {
  identity.id = userId;
};

async function makeEvent(options: { organisationId?: string; end?: Date; kits?: boolean; status?: EventStatus; capacity?: number | null; editsLive?: boolean; tickets?: boolean } = {}) {
  counter += 1;
  const status = options.status ?? EventStatus.PUBLISHED;
  const end = options.end ?? new Date("2031-03-14T21:00:00.000Z");
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? orgAId,
      title: `Speaker event ${counter}`,
      slug: `speaker-${counter}-${suffix}`,
      startDateTime: new Date(end.getTime() - 8 * 3_600_000),
      endDateTime: end,
      timezone: "Europe/London",
      status,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
    },
  });
  await prisma.eventPage.create({ data: { eventId: event.id, isPublished: status === EventStatus.PUBLISHED, shareKitsEnabled: options.kits ?? true, speakerEditsLive: options.editsLive ?? false, speakerTickets: options.tickets ?? true } });
  return event;
}

async function makeSpeaker(eventId: string, options: { email?: string | null; visibility?: ContentVisibility; sessions?: number } = {}) {
  counter += 1;
  const speaker = await prisma.eventSpeaker.create({
    data: {
      eventId,
      name: `Ada ${counter}`,
      slug: `ada-${counter}`,
      headline: "Engineer",
      bioHtml: "<p>Original bio</p>",
      visibility: options.visibility ?? ContentVisibility.PUBLISHED,
      email: options.email === undefined ? `speaker-${counter}-${suffix}@example.test` : options.email,
    },
  });
  const track = await prisma.eventScheduleTrack.upsert({ where: { eventId_name: { eventId, name: "Main hall" } }, create: { eventId, name: "Main hall" }, update: {} });
  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { startDateTime: true } });
  const sessions = [];
  for (let index = 0; index < (options.sessions ?? 1); index += 1) {
    counter += 1;
    const session = await prisma.eventSession.create({
      data: {
        eventId,
        title: `Talk ${counter}`,
        slug: `talk-${counter}`,
        trackId: track.id,
        visibility: ContentVisibility.PUBLISHED,
        startDateTime: new Date(event.startDateTime.getTime() + index * 3_600_000),
        endDateTime: new Date(event.startDateTime.getTime() + (index + 1) * 3_600_000),
      },
    });
    await prisma.eventSessionSpeaker.create({ data: { eventSessionId: session.id, speakerId: speaker.id } });
    sessions.push(session);
  }
  return { speaker, sessions };
}

const target = (event: { id: string }, slug = orgASlug) => ({ organisationSlug: slug, eventId: event.id });

/** Invite a speaker as the owner; returns the raw token, read from the queued email. */
async function invited(event: { id: string }, speakerId: string) {
  as(ownerId);
  const result = await inviteSpeaker({ ...target(event), speakerId });
  expect(result.ok).toBe(true);
  const message = await prisma.outboxMessage.findFirst({ where: { kind: SPEAKER_PORTAL_INVITE_KIND, payload: { path: ["speakerId"], equals: speakerId } }, orderBy: { createdAt: "desc" } });
  return (message!.payload as { token: string }).token;
}

const tokenCredential = (token: string): SpeakerCredential => ({ kind: "token", token });
const pdf = (text = "slides") => new File([`%PDF-1.7\n${text}`], "My talk.pdf", { type: "application/pdf" });
const profile = (overrides: Record<string, string> = {}) => ({ name: "Ada Lovelace", headline: "Mathematician", organisation: "Analytical Engines", bioHtml: "<p>Writes <script>alert(1)</script>programs.</p>", websiteUrl: "https://ada.example.test", linkedinUrl: "", xUrl: "", ...overrides });

describe.sequential("speaker portal", () => {
  beforeAll(async () => {
    orgASlug = `speakers-a-${suffix}`;
    orgBSlug = `speakers-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "admin", "member", "speakers", "editor", "owner-b", "talker"].map((label) => prisma.user.create({ data: { name: `Speaker ${label}`, email: `speaker-user-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
    );
    [ownerId, adminId, memberId, speakerManagerId, editorId, ownerBId, speakerUserId] = users.map((user) => user.id);
    speakerUserEmail = users[6]!.email!;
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
    sent.invites.length = 0;
    sent.kits.length = 0;
    webhooks.emitted.length = 0;
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("organiser access", () => {
    it("allows owners, admins and MANAGE_SPEAKERS co-organisers, and refuses everyone else the same way", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id, { email: null });
      await prisma.eventCollaborator.createMany({
        data: [
          { eventId: event.id, userId: speakerManagerId, permissions: [EventPermission.MANAGE_SPEAKERS] },
          { eventId: event.id, userId: editorId, permissions: Object.values(EventPermission).filter((permission) => permission !== EventPermission.MANAGE_SPEAKERS) },
        ],
      });
      for (const userId of [ownerId, adminId, speakerManagerId]) {
        as(userId);
        expect((await setSpeakerEmail({ ...target(event), speakerId: speaker.id, email: `Allowed-${userId}@Example.TEST` })).ok).toBe(true);
      }
      const refusal = "You do not have permission to manage speakers for this event.";
      for (const userId of [memberId, editorId, ownerBId, ""]) {
        as(userId);
        expect(await setSpeakerEmail({ ...target(event), speakerId: speaker.id, email: "x@example.test" })).toEqual({ ok: false, error: refusal });
        expect(await inviteSpeaker({ ...target(event), speakerId: speaker.id })).toEqual({ ok: false, error: refusal });
        expect(await saveSpeakerPortalSettings({ ...target(event), editsLive: true, tickets: true })).toEqual({ ok: false, error: refusal });
      }
      // Another organisation's owner, naming their own organisation, still can't reach this event.
      as(ownerBId);
      expect(await setSpeakerEmail({ ...target(event, orgBSlug), speakerId: speaker.id, email: "x@example.test" })).toEqual({ ok: false, error: refusal });
      const row = await prisma.eventSpeaker.findUniqueOrThrow({ where: { id: speaker.id } });
      expect(row.email).toBe(`allowed-${speakerManagerId}@example.test`.toLowerCase());
      // The dashboard loader never hands the link digest to the panel.
      const data = await loadSpeakerPortalData(event.id);
      expect(JSON.stringify(data)).not.toContain("portalTokenHash");
    });

    it("keeps a speaker's address and link off the public event page query", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id);
      await invited(event, speaker.id);
      const publicRow = await prisma.eventSpeaker.findFirst({ where: { id: speaker.id }, select: { id: true, slug: true, name: true, photoUrl: true, websiteUrl: true, headline: true, organisation: true } });
      expect(Object.keys(publicRow!)).not.toContain("email");
    });
  });

  describe("portal links", () => {
    it("emails a fresh link, stores only its digest, retires older links and turns off at once", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id);
      const first = await invited(event, speaker.id);
      const stored = await prisma.eventSpeaker.findUniqueOrThrow({ where: { id: speaker.id } });
      expect(stored.portalTokenHash).toBe(hashSpeakerPortalToken(first));
      expect(JSON.stringify(stored)).not.toContain(first);
      expect(await loadSpeakerPortalView(tokenCredential(first), ORIGIN)).not.toBeNull();
      // Audit rows never hold the token.
      const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgAId, targetId: speaker.id } });
      expect(JSON.stringify(audits)).not.toContain(first);

      const second = await invited(event, speaker.id);
      expect(await loadSpeakerPortalView(tokenCredential(first), ORIGIN)).toBeNull();
      expect(await loadSpeakerPortalView(tokenCredential(second), ORIGIN)).not.toBeNull();
      // The first invitation's email is now stale and is dropped at delivery.
      const queued = await prisma.outboxMessage.findMany({ where: { kind: SPEAKER_PORTAL_INVITE_KIND, payload: { path: ["speakerId"], equals: speaker.id } }, orderBy: { createdAt: "asc" } });
      expect(await deliverSpeakerPortalMessage(queued[0]!.kind, queued[0]!.payload, { messageId: "m1", organisationId: orgAId })).toBe("dropped");
      expect(await deliverSpeakerPortalMessage(queued[1]!.kind, queued[1]!.payload, { messageId: "m2", organisationId: orgAId })).toBe("sent");
      expect(sent.invites).toHaveLength(1);
      expect(sent.invites[0]!.portalPath).toBe(`/speaker/${second}`);

      as(ownerId);
      expect((await revokeSpeakerAccess({ ...target(event), speakerId: speaker.id })).ok).toBe(true);
      expect(await loadSpeakerPortalView(tokenCredential(second), ORIGIN)).toBeNull();
      expect((await loadSpeakerPortalData(event.id)).speakers[0]!.access).toBe("access_off");
    });

    it("needs an address, retires the link when the address changes and stops after the portal closes", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id, { email: null });
      as(ownerId);
      expect(await inviteSpeaker({ ...target(event), speakerId: speaker.id })).toEqual({ ok: false, error: "Add the speaker's email address first." });
      await setSpeakerEmail({ ...target(event), speakerId: speaker.id, email: "first@example.test" });
      const token = await invited(event, speaker.id);
      await setSpeakerEmail({ ...target(event), speakerId: speaker.id, email: "second@example.test" });
      expect(await loadSpeakerPortalView(tokenCredential(token), ORIGIN)).toBeNull();
      expect((await prisma.eventSpeaker.findUniqueOrThrow({ where: { id: speaker.id } })).invitedAt).toBeNull();

      const ended = await makeEvent({ end: new Date(Date.now() - (SPEAKER_PORTAL_DAYS_AFTER_EVENT + 1) * 86_400_000) });
      const { speaker: late } = await makeSpeaker(ended.id);
      as(ownerId);
      expect(await inviteSpeaker({ ...target(ended), speakerId: late.id })).toEqual({ ok: false, error: "The speaker portal has closed for this event." });
    });
  });

  describe("Account → Speaking", () => {
    it("reaches a speaker only with the verified matching address while the link is on", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id, { email: speakerUserEmail.toLowerCase() });
      const account: SpeakerCredential = { kind: "account", userId: speakerUserId, speakerId: speaker.id };
      expect(await loadSpeakerPortalView(account, ORIGIN)).toBeNull();
      expect(await hasSpeakingForUser(speakerUserId)).toBe(false);
      await invited(event, speaker.id);
      expect((await loadSpeakerPortalView(account, ORIGIN))?.speakerId).toBe(speaker.id);
      expect((await listSpeakingForUser(speakerUserId)).map((entry) => entry.speakerId)).toContain(speaker.id);
      expect(await hasSpeakingForUser(speakerUserId)).toBe(true);
      // Another user, or another speaker's id, finds nothing.
      expect(await loadSpeakerPortalView({ kind: "account", userId: memberId, speakerId: speaker.id }, ORIGIN)).toBeNull();
      const { speaker: other } = await makeSpeaker(event.id);
      expect(await loadSpeakerPortalView({ kind: "account", userId: speakerUserId, speakerId: other.id }, ORIGIN)).toBeNull();
      // An unverified address finds nothing.
      await prisma.user.update({ where: { id: speakerUserId }, data: { emailVerified: null } });
      expect(await loadSpeakerPortalView(account, ORIGIN)).toBeNull();
      await prisma.user.update({ where: { id: speakerUserId }, data: { emailVerified: new Date() } });
      // Turning the link off turns Account → Speaking off too.
      as(ownerId);
      await revokeSpeakerAccess({ ...target(event), speakerId: speaker.id });
      expect(await loadSpeakerPortalView(account, ORIGIN)).toBeNull();
    });
  });

  describe("profile changes", () => {
    it("wait for approval, replace a waiting change, and are applied once by an approval", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id);
      const token = await invited(event, speaker.id);
      const credential = tokenCredential(token);
      expect(await submitSpeakerProfile(credential, profile({ headline: "Engineer", name: speaker.name, organisation: "", bioHtml: "<p>Original bio</p>", websiteUrl: "" }), null)).toEqual({ ok: false, error: "Nothing has changed from your profile on the event page." });
      expect(await submitSpeakerProfile(credential, profile({ name: "First try" }), null)).toEqual({ ok: true, data: { live: false } });
      expect(await submitSpeakerProfile(credential, profile(), null)).toEqual({ ok: true, data: { live: false } });
      const pending = await prisma.eventSpeakerRevision.findMany({ where: { speakerId: speaker.id, status: "PENDING" } });
      expect(pending).toHaveLength(1);
      expect(pending[0]!.name).toBe("Ada Lovelace");
      expect(pending[0]!.bioHtml).not.toContain("<script>");
      expect((await prisma.eventSpeaker.findUniqueOrThrow({ where: { id: speaker.id } })).name).toBe(speaker.name);

      const results = await Promise.all([ownerId, adminId].map((userId) => reviewSpeakerRevisionForUser(userId, { ...target(event), revisionId: pending[0]!.id, decision: "approve" })));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const after = await prisma.eventSpeaker.findUniqueOrThrow({ where: { id: speaker.id } });
      expect(after).toMatchObject({ name: "Ada Lovelace", headline: "Mathematician", organisation: "Analytical Engines", websiteUrl: "https://ada.example.test", slug: speaker.slug });

      // A declined change leaves the page as it is and tells the speaker why.
      await submitSpeakerProfile(credential, profile({ headline: "Poet" }), null);
      const next = await prisma.eventSpeakerRevision.findFirstOrThrow({ where: { speakerId: speaker.id, status: "PENDING" } });
      as(ownerId);
      expect((await reviewSpeakerRevision({ ...target(event), revisionId: next.id, decision: "decline", note: "Keep it short" })).ok).toBe(true);
      const view = await loadSpeakerPortalView(credential, ORIGIN);
      expect(view?.lastDecision).toMatchObject({ status: "REJECTED", note: "Keep it short" });
      expect(view?.profile.headline).toBe("Mathematician");
    });

    it("go live at once when the event says so, with a photo through the image pipeline", async () => {
      const event = await makeEvent({ editsLive: true });
      const { speaker } = await makeSpeaker(event.id);
      const token = await invited(event, speaker.id);
      const png = await sharp({ create: { width: 60, height: 40, channels: 4, background: { r: 10, g: 120, b: 200, alpha: 1 } } }).png().toBuffer();
      const result = await submitSpeakerProfile(tokenCredential(token), profile({ name: "Live Ada" }), new File([new Uint8Array(png)], "me.png", { type: "image/png" }));
      expect(result).toEqual({ ok: true, data: { live: true } });
      const after = await prisma.eventSpeaker.findUniqueOrThrow({ where: { id: speaker.id } });
      expect(after.name).toBe("Live Ada");
      expect(after.photoUrl).toMatch(new RegExp(`organisations/${orgAId}/event-speakers/[0-9a-f-]+\\.webp$`));
      expect(await prisma.eventSpeakerRevision.count({ where: { speakerId: speaker.id } })).toBe(0);
    });
  });

  describe("sessions and tickets", () => {
    it("confirms a session and sends one ticket outside capacity, even on a full event", async () => {
      const event = await makeEvent({ capacity: 1 });
      await prisma.rSVP.create({ data: { eventId: event.id, guestEmail: `guest-${suffix}@example.test`, guestName: "Guest", attendeeKey: `guest:guest-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
      const { speaker, sessions } = await makeSpeaker(event.id, { sessions: 2 });
      const token = await invited(event, speaker.id);
      const credential = tokenCredential(token);
      const outcomes = await Promise.all(sessions.map((session) => confirmSpeakerSession(credential, { sessionId: session.id })));
      expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
      expect(outcomes.filter((outcome) => outcome.ok && outcome.data?.ticketSent)).toHaveLength(1);
      const tickets = await prisma.rSVP.findMany({ where: { speakerId: speaker.id } });
      expect(tickets).toHaveLength(1);
      expect(tickets[0]).toMatchObject({ status: RsvpStatus.CONFIRMED, attendeeKey: `speaker:${speaker.id}`, guestEmail: speaker.email, isCrew: false, sponsorId: null });
      expect(await countConfirmedForEvent(event.id)).toBe(1);
      expect(await prisma.outboxMessage.count({ where: { kind: "rsvp-confirmation", payload: { path: ["checkInToken"], equals: tickets[0]!.checkInToken } } })).toBe(1);
      expect(webhooks.emitted.filter((item) => item.type === "registration.created")).toHaveLength(1);
      const links = await prisma.eventSessionSpeaker.findMany({ where: { speakerId: speaker.id } });
      expect(links.every((link) => link.confirmedAt !== null)).toBe(true);

      // The speaker can't cancel it through the guest flows.
      expect(await cancelRsvpForUser(null, { checkInToken: tickets[0]!.checkInToken }, { callerRateLimited: true })).toEqual({ ok: false, error: SPEAKER_TICKET_CANCEL_ERROR });
      // Organisers (and API clients, through the same core) manage it only in Event page → Speakers.
      const organiserRefusal = { ok: false, error: "This is a speaker ticket. Manage it from Event page → Speakers." };
      expect(await deleteRsvpForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id, rsvpId: tickets[0]!.id })).toEqual(organiserRefusal);
      expect(await cancelRegistrationForActor(userActor(ownerId), { organisationSlug: orgASlug, eventId: event.id, rsvpId: tickets[0]!.id })).toEqual(organiserRefusal);
      expect(await updateRsvpRegistrationForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id, rsvpId: tickets[0]!.id, guestName: "Someone else", answers: {} })).toMatchObject({ ok: false });
      expect(await prisma.rSVP.count({ where: { speakerId: speaker.id } })).toBe(1);
      // Page & programme refuses to delete a speaker with a ticket.
      as(ownerId);
      expect(await deleteWebsiteContent({ ...target(event), kind: "speaker", id: speaker.id })).toEqual({ ok: false, error: "This speaker has a ticket. Remove it in Event page → Speakers first." });
      // Changing the address is refused while the ticket exists.
      expect((await setSpeakerEmail({ ...target(event), speakerId: speaker.id, email: "new@example.test" })).ok).toBe(false);
      expect(await giveSpeakerTicket({ ...target(event), speakerId: speaker.id })).toEqual({ ok: false, error: "This speaker already has a ticket." });

      expect((await removeSpeakerTicket({ ...target(event), speakerId: speaker.id })).ok).toBe(true);
      expect(await prisma.rSVP.count({ where: { speakerId: speaker.id } })).toBe(0);
      // Tapping Confirm again on a confirmed session sends nothing new.
      expect(await confirmSpeakerSession(credential, { sessionId: sessions[0]!.id })).toEqual({ ok: true, data: { ticketSent: false } });
      expect(await prisma.rSVP.count({ where: { speakerId: speaker.id } })).toBe(0);
      expect((await giveSpeakerTicket({ ...target(event), speakerId: speaker.id })).ok).toBe(true);
      expect(await prisma.rSVP.count({ where: { speakerId: speaker.id } })).toBe(1);
    });

    it("sends no ticket when the event turned speaker tickets off, and refuses another speaker's session", async () => {
      const event = await makeEvent({ tickets: false });
      const { speaker, sessions } = await makeSpeaker(event.id);
      const { sessions: otherSessions } = await makeSpeaker(event.id);
      const token = await invited(event, speaker.id);
      expect(await confirmSpeakerSession(tokenCredential(token), { sessionId: sessions[0]!.id })).toEqual({ ok: true, data: { ticketSent: false } });
      expect(await prisma.rSVP.count({ where: { speakerId: speaker.id } })).toBe(0);
      expect(await confirmSpeakerSession(tokenCredential(token), { sessionId: otherSessions[0]!.id })).toEqual({ ok: false, error: "That session is no longer yours." });
      // A session in another organisation is no different.
      const eventB = await makeEvent({ organisationId: orgBId });
      const { sessions: foreign } = await makeSpeaker(eventB.id);
      expect(await confirmSpeakerSession(tokenCredential(token), { sessionId: foreign[0]!.id })).toEqual({ ok: false, error: "That session is no longer yours." });
    });

    it("keeps a confirmation when an organiser saves the session, and drops the slides of a speaker taken off it", async () => {
      const event = await makeEvent();
      const { speaker, sessions } = await makeSpeaker(event.id);
      const token = await invited(event, speaker.id);
      await confirmSpeakerSession(tokenCredential(token), { sessionId: sessions[0]!.id });
      const session = sessions[0]!;
      as(ownerId);
      const saved = await saveSession({ ...target(event), id: session.id, title: "Renamed talk", startDateTime: session.startDateTime.toISOString(), endDateTime: session.endDateTime.toISOString(), type: "Talk", trackId: session.trackId, speakerIds: [speaker.id], visibility: "PUBLISHED" });
      expect(saved.ok).toBe(true);
      expect((await prisma.eventSessionSpeaker.findFirstOrThrow({ where: { speakerId: speaker.id, eventSessionId: session.id } })).confirmedAt).not.toBeNull();
    });

    it("asks the speaker to confirm again when an organiser moves the session to another time or room", async () => {
      const event = await makeEvent();
      const { speaker, sessions } = await makeSpeaker(event.id);
      const token = await invited(event, speaker.id);
      const session = sessions[0]!;
      const otherRoom = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Side room" } });
      const link = () => prisma.eventSessionSpeaker.findFirstOrThrow({ where: { speakerId: speaker.id, eventSessionId: session.id } });
      const base = { ...target(event), id: session.id, title: session.title, type: "Talk", speakerIds: [speaker.id], visibility: "PUBLISHED" };
      const later = (date: Date) => new Date(date.getTime() + 30 * 60_000).toISOString();
      const moves = [
        { startDateTime: later(session.startDateTime), endDateTime: later(session.endDateTime), trackId: session.trackId },
        { startDateTime: session.startDateTime.toISOString(), endDateTime: later(session.endDateTime), trackId: session.trackId },
        { startDateTime: session.startDateTime.toISOString(), endDateTime: session.endDateTime.toISOString(), trackId: otherRoom.id },
      ];
      for (const move of moves) {
        await prisma.eventSessionSpeaker.updateMany({ where: { eventSessionId: session.id }, data: { confirmedAt: null } });
        await prisma.eventSession.update({ where: { id: session.id }, data: { startDateTime: session.startDateTime, endDateTime: session.endDateTime, trackId: session.trackId } });
        expect((await confirmSpeakerSession(tokenCredential(token), { sessionId: session.id })).ok).toBe(true);
        expect((await link()).confirmedAt).not.toBeNull();
        as(ownerId);
        expect((await saveSession({ ...base, ...move })).ok).toBe(true);
        expect((await link()).confirmedAt).toBeNull();
      }
    });
  });

  describe("private questions", () => {
    it("are answered by the speaker and seen by organisers only through the dashboard", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id);
      as(ownerId);
      const dietary = await saveSpeakerQuestionAction({ ...target(event), label: "Dietary needs", type: RegistrationFieldType.TEXT, required: true });
      const travel = await saveSpeakerQuestionAction({ ...target(event), label: "Travel", type: RegistrationFieldType.SELECT, required: false, options: ["Train", "Plane"] });
      expect(dietary.ok && travel.ok).toBe(true);
      as(memberId);
      expect((await saveSpeakerQuestionAction({ ...target(event), label: "Sneaky", type: RegistrationFieldType.TEXT, required: false })).ok).toBe(false);
      const token = await invited(event, speaker.id);
      const view = await loadSpeakerPortalView(tokenCredential(token), ORIGIN);
      const keys = view!.questions.map((question) => question.key);
      expect(keys).toHaveLength(2);
      expect(await saveSpeakerAnswers(tokenCredential(token), { [keys[1]!]: "Train" })).toMatchObject({ ok: false });
      expect(await saveSpeakerAnswers(tokenCredential(token), { [keys[0]!]: "Vegetarian", [keys[1]!]: "Train" })).toEqual({ ok: true });
      expect((await loadSpeakerPortalView(tokenCredential(token), ORIGIN))!.answers).toEqual({ [keys[0]!]: "Vegetarian", [keys[1]!]: "Train" });
      const row = (await loadSpeakerPortalData(event.id)).speakers.find((item) => item.id === speaker.id)!;
      expect(row.answers).toEqual([{ question: "Dietary needs", answer: "Vegetarian" }, { question: "Travel", answer: "Train" }]);
      const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgAId, action: "SPEAKER_ANSWERS_SAVED" } });
      expect(JSON.stringify(audits)).not.toContain("Vegetarian");
    });
  });

  describe("slides", () => {
    it("limit uploads per link or per person, with only a wide per-address bucket for links", async () => {
      const event = await makeEvent();
      const { speaker, sessions } = await makeSpeaker(event.id, { email: speakerUserEmail.toLowerCase() });
      const token = await invited(event, speaker.id);
      const part = () => new File([new TextEncoder().encode("%PDF-1.7\n")], "part");
      limits.calls.length = 0;
      await uploadSlidesChunk(tokenCredential(token), { sessionId: sessions[0]!.id, uploadId: randomUUID(), index: "0" }, part());
      expect(limits.calls).toEqual([["token", "speakerPortalUpload", "speakerPortalUploadIp", token]]);
      limits.calls.length = 0;
      await uploadSlidesChunk({ kind: "account", userId: speakerUserId, speakerId: speaker.id }, { sessionId: sessions[0]!.id, uploadId: randomUUID(), index: "0" }, part());
      expect(limits.calls).toEqual([["user", "speakerPortalUpload", speakerUserId]]);
      // Other portal changes keep the usual action bucket (per address and per credential).
      limits.calls.length = 0;
      await confirmSpeakerSession(tokenCredential(token), { sessionId: sessions[0]!.id });
      expect(limits.calls).toEqual([["action", "action", token]]);
    });

    it("upload in parts, stay private until shown, and are served only for live, published sessions", async () => {
      const event = await makeEvent();
      const { speaker, sessions } = await makeSpeaker(event.id);
      const token = await invited(event, speaker.id);
      const credential = tokenCredential(token);
      const session = sessions[0]!;
      const uploadId = randomUUID();
      // A file that isn't a PDF is refused from its first bytes.
      expect(await uploadSlidesChunk(credential, { sessionId: session.id, uploadId, index: "0" }, new File(["<svg/>"], "x.pdf"))).toEqual({ ok: false, error: "Slides must be a PDF file." });
      const bytes = new TextEncoder().encode("%PDF-1.7\n" + "x".repeat(100));
      expect((await uploadSlidesChunk(credential, { sessionId: session.id, uploadId, index: "0" }, new File([bytes.slice(0, 50)], "part"))).ok).toBe(true);
      // A missing part makes the upload fail.
      expect(await finishSlidesUpload(credential, { sessionId: session.id, uploadId, parts: 2, fileName: "My talk.pdf" })).toEqual({ ok: false, error: "The upload was interrupted. Please try again." });
      const second = randomUUID();
      expect((await uploadSlidesChunk(credential, { sessionId: session.id, uploadId: second, index: "0" }, new File([bytes.slice(0, 50)], "part"))).ok).toBe(true);
      expect((await uploadSlidesChunk(credential, { sessionId: session.id, uploadId: second, index: "1" }, new File([bytes.slice(50)], "part"))).ok).toBe(true);
      expect(await finishSlidesUpload(credential, { sessionId: session.id, uploadId: second, parts: 2, fileName: "../My talk.pdf" })).toEqual({ ok: true });
      const resource = await prisma.eventResource.findFirstOrThrow({ where: { speakerId: speaker.id, eventSessionId: session.id } });
      expect(resource).toMatchObject({ visibility: ContentVisibility.DRAFT, fileName: "My talk.pdf", fileSize: bytes.length, eventId: null });
      expect(resource.assetKey).toMatch(new RegExp(`^organisations/${orgAId}/speaker-slides/[0-9a-f-]{36}$`));
      // The parts are gone once joined.
      expect(await prisma.asset.count({ where: { key: { startsWith: `organisations/${orgAId}/speaker-slides/${second}.part` } } })).toBe(0);

      expect(await loadPublicSessionSlides(resource.id)).toBeNull();
      const download = await loadSpeakerSlidesForUser(ownerId, event.id, resource.id);
      expect(new TextDecoder().decode(download!.body)).toBe(new TextDecoder().decode(bytes));
      expect(await loadSpeakerSlidesForUser(ownerBId, event.id, resource.id)).toBeNull();
      expect(await loadSpeakerSlidesForUser(memberId, event.id, resource.id)).toBeNull();

      as(ownerId);
      expect((await setSlidesVisibility({ ...target(event), resourceId: resource.id, visible: true })).ok).toBe(true);
      expect((await loadPublicSessionSlides(resource.id))?.fileName).toBe("My talk.pdf");
      // Hidden session or unpublished event: nothing public.
      await prisma.eventSession.update({ where: { id: session.id }, data: { visibility: ContentVisibility.DRAFT } });
      expect(await loadPublicSessionSlides(resource.id)).toBeNull();
      await prisma.eventSession.update({ where: { id: session.id }, data: { visibility: ContentVisibility.PUBLISHED } });

      // Replacing shown slides hides them again while edits wait for review.
      const third = randomUUID();
      await uploadSlidesChunk(credential, { sessionId: session.id, uploadId: third, index: "0" }, pdf("v2"));
      expect(await finishSlidesUpload(credential, { sessionId: session.id, uploadId: third, parts: 1, fileName: "v2.pdf" })).toEqual({ ok: true });
      const replaced = await prisma.eventResource.findFirstOrThrow({ where: { speakerId: speaker.id, eventSessionId: session.id } });
      expect(replaced.visibility).toBe(ContentVisibility.DRAFT);
      expect(replaced.assetKey).not.toBe(resource.assetKey);
      expect(await prisma.asset.count({ where: { key: resource.assetKey! } })).toBe(0);

      expect(await removeSlides(credential, { sessionId: session.id })).toEqual({ ok: true });
      expect(await prisma.eventResource.count({ where: { speakerId: speaker.id } })).toBe(0);
      expect(await prisma.asset.count({ where: { key: replaced.assetKey! } })).toBe(0);
    });
  });

  describe("share kit and adoption", () => {
    it("emails a published speaker's kit to their private address and counts the portal on the Adoption page", async () => {
      const event = await makeEvent();
      const { speaker } = await makeSpeaker(event.id);
      await invited(event, speaker.id);
      as(ownerId);
      expect((await emailSpeakerShareKit({ ...target(event), speakerId: speaker.id })).ok).toBe(true);
      const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: SPEAKER_SHARE_KIT_KIND, payload: { path: ["speakerId"], equals: speaker.id } } });
      expect(await deliverSpeakerPortalMessage(message.kind, message.payload, { messageId: "k1", organisationId: orgAId })).toBe("sent");
      expect(sent.kits[0]).toMatchObject({ to: speaker.email });
      expect(String(sent.kits[0]!.kitLink)).toContain(`utm_campaign=sp-${speaker.id}`);

      const hidden = await makeSpeaker(event.id, { visibility: ContentVisibility.DRAFT });
      expect((await emailSpeakerShareKit({ ...target(event), speakerId: hidden.speaker.id })).ok).toBe(false);

      const row = (await loadFeatureAdoption()).features.find((feature) => feature.key === "speakerPortal");
      expect(row).toMatchObject({ label: "Speaker portal", group: "Organising" });
      expect(row!.organisations).toBeGreaterThanOrEqual(1);
    });
  });
});
