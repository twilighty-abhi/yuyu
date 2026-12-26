import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
// A distinct client address per call, so user-actor calls never share an address bucket.
const nextIp = vi.hoisted(() => { let n = 0; return () => `198.51.100.${(n++ % 250) + 1}`; });
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": nextIp() }) }));
const webhooks = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("@/lib/webhooks/emit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/webhooks/emit")>()), emitWebhookEvent: webhooks.emit }));
// Per-client limits: a test can mark one client as over its mutation limit or email cap.
const limits = vi.hoisted(() => ({ blockedMutation: new Set<string>(), blockedEmail: new Set<string>(), calls: [] as Array<{ bucket: string; id: string }>, releases: [] as Array<{ bucket: string; id: string }> }));
vi.mock("@/lib/rateLimit", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/rateLimit")>();
  return {
    ...original,
    checkRateLimitById: async (bucket: Parameters<typeof original.checkRateLimitById>[0], id: string) => {
      limits.calls.push({ bucket, id });
      if (bucket === "apiMutation" && limits.blockedMutation.has(id)) return false;
      return true;
    },
    recordRateLimitHit: async (bucket: Parameters<typeof original.recordRateLimitHit>[0], id: string) => {
      limits.calls.push({ bucket, id });
      return bucket === "apiConfirmationEmail" && limits.blockedEmail.has(id) ? { count: 201, max: 200 } : { count: 1, max: 200 };
    },
    releaseRateLimitHit: async (bucket: Parameters<typeof original.releaseRateLimitHit>[0], id: string) => {
      limits.releases.push({ bucket, id });
    },
  };
});

import { prisma } from "@/lib/db";
import { apiClientActor, userActor, type ApiClientActor } from "@/lib/core/actor";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { addManualRsvpForActor, addManualRsvpForUser } from "@/lib/core/rsvpAdmin";
import { approveRsvpForActor, approveRsvpForUser, promoteFromWaitlistForActor, rejectRsvpForActor, rejectRsvpForUser } from "@/lib/core/rsvpLifecycle";
import { cancelRegistrationForActor } from "@/lib/core/rsvpAdmin";
import { checkInByRsvpIdForActor, checkInByRsvpIdForUser, undoCheckInForActor } from "@/lib/core/checkin";
import { createEventForActor, publishEventForActor, publishEventForUser, updateEventForActor } from "@/lib/core/events";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const slugs = { a: `api-actor-a-${suffix}`, b: `api-actor-b-${suffix}` };
const ids = { orgA: "", orgB: "", owner: "", member: "", clientA: "", clientB: "" };
const ALL_WRITE = ["registrations:write", "registrations:manage", "checkins:write", "events:write", "events:publish"];

function client(scopes: string[], which: "A" | "B" = "A"): ApiClientActor {
  return apiClientActor({ apiClientId: which === "A" ? ids.clientA : ids.clientB, organisationId: which === "A" ? ids.orgA : ids.orgB, scopes: new Set(scopes) });
}

async function makeEvent(organisationId: string, overrides: Partial<{ capacity: number | null; privacyType: EventPrivacyType; status: EventStatus; start: Date; end: Date; eventGroupId: string }> = {}) {
  const status = overrides.status ?? EventStatus.PUBLISHED;
  return prisma.event.create({ data: {
    organisationId,
    title: `API actor ${suffix}`,
    slug: `api-actor-${randomUUID().slice(0, 8)}`,
    startDateTime: overrides.start ?? new Date("2035-01-01T10:00:00.000Z"),
    endDateTime: overrides.end ?? new Date("2035-01-01T12:00:00.000Z"),
    timezone: "UTC",
    location: "Main hall",
    status,
    privacyType: overrides.privacyType ?? EventPrivacyType.PUBLIC,
    capacity: overrides.capacity ?? null,
    ...(overrides.eventGroupId ? { eventGroupId: overrides.eventGroupId, groupRole: "ACTIVITY" as const } : {}),
    page: { create: { isPublished: status === EventStatus.PUBLISHED } },
  } });
}

async function makeRsvp(eventId: string, label: string, status: RsvpStatus, extra: { checkedInAt?: Date; isCrew?: boolean } = {}) {
  const email = `${label}-${randomUUID().slice(0, 6)}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: label, status, ...extra } });
}

async function outboxFor(to: string) {
  return prisma.outboxMessage.findMany({ where: { payload: { path: ["to"], equals: to } } });
}

function webhookTypes() {
  return webhooks.emit.mock.calls.map(([event]) => (event as { type: string }).type);
}

describe.sequential("core mutations with an API client actor", () => {
  beforeAll(async () => {
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-real-ip");
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: `API actor A ${suffix}`, slug: slugs.a } }),
      prisma.organisation.create({ data: { name: `API actor B ${suffix}`, slug: slugs.b } }),
    ]);
    ids.orgA = orgA.id;
    ids.orgB = orgB.id;
    const owner = await prisma.user.create({ data: { email: `owner-${suffix}@example.test`, name: "Owner", emailVerified: new Date() } });
    const member = await prisma.user.create({ data: { email: `member-${suffix}@example.test`, name: "Member", emailVerified: new Date() } });
    ids.owner = owner.id;
    ids.member = member.id;
    await prisma.membership.createMany({ data: [
      { userId: owner.id, organisationId: orgA.id, role: MembershipRole.OWNER },
      { userId: member.id, organisationId: orgA.id, role: MembershipRole.MEMBER },
    ] });
    const [clientA, clientB] = await Promise.all([
      prisma.apiClient.create({ data: { organisationId: orgA.id, name: "Fictional sync A" } }),
      prisma.apiClient.create({ data: { organisationId: orgB.id, name: "Fictional sync B" } }),
    ]);
    ids.clientA = clientA.id;
    ids.clientB = clientB.id;
  });

  beforeEach(() => {
    webhooks.emit.mockClear();
    limits.blockedMutation.clear();
    limits.blockedEmail.clear();
    limits.calls.length = 0;
    limits.releases.length = 0;
  });

  afterAll(async () => {
    const orgIds = [ids.orgA, ids.orgB].filter(Boolean);
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    const rsvps = await prisma.rSVP.findMany({ where: { eventId: { in: events.map((event) => event.id) } }, select: { guestEmail: true } });
    const emails = rsvps.map((rsvp) => rsvp.guestEmail).filter((email): email is string => Boolean(email));
    for (const email of emails) await prisma.outboxMessage.deleteMany({ where: { payload: { path: ["to"], equals: email } } });
    await prisma.checkInEvent.deleteMany({ where: { rsvp: { eventId: { in: events.map((event) => event.id) } } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: [ids.owner, ids.member].filter(Boolean) } } });
    await prisma.$disconnect();
    vi.unstubAllEnvs();
  });

  describe("registering (registrations:write)", () => {
    it("registers through reserveRsvp, audits the client, fires the webhook and sends no email by default", async () => {
      const event = await makeEvent(ids.orgA);
      const email = `guest-${suffix}@example.test`;
      const result = await addManualRsvpForActor(client(["registrations:write"]), { organisationSlug: slugs.a, eventId: event.id, guestEmail: email, name: "Asha Guest" });
      expect(result).toMatchObject({ ok: true, data: { status: RsvpStatus.CONFIRMED } });
      const rsvpId = result.ok ? result.data!.rsvpId : "";
      expect(await outboxFor(email)).toHaveLength(0);
      expect(webhookTypes()).toContain("registration.created");
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "MANUAL_RSVP_CREATED", targetId: rsvpId } });
      expect(audit).toMatchObject({ actorUserId: null, actorApiClientId: ids.clientA, organisationId: ids.orgA });
      expect(audit.metadata).toMatchObject({ notify: false });
      expect(limits.calls).toContainEqual({ bucket: "apiMutation", id: apiClientRateLimitKey(ids.clientA) });
    });

    it("queues the confirmation only with notify, within the per-client cap", async () => {
      const event = await makeEvent(ids.orgA);
      const email = `notify-${suffix}@example.test`;
      const result = await addManualRsvpForActor(client(["registrations:write"]), { organisationSlug: slugs.a, eventId: event.id, guestEmail: email, name: "Notify Guest" }, { notify: true });
      expect(result.ok).toBe(true);
      expect(await outboxFor(email)).toHaveLength(1);
      expect(limits.calls).toContainEqual({ bucket: "apiConfirmationEmail", id: apiClientRateLimitKey(ids.clientA) });

      limits.blockedEmail.add(apiClientRateLimitKey(ids.clientA));
      const capped = `capped-${suffix}@example.test`;
      const refused = await addManualRsvpForActor(client(["registrations:write"]), { organisationSlug: slugs.a, eventId: event.id, guestEmail: capped, name: "Capped Guest" }, { notify: true });
      expect(refused).toMatchObject({ ok: false, code: "CONFIRMATION_EMAIL_LIMIT" });
      expect(await prisma.rSVP.count({ where: { eventId: event.id, guestEmail: capped } })).toBe(0);
    });

    it("reserves the email before registering and gives it back when nothing was registered", async () => {
      const event = await makeEvent(ids.orgA);
      const actor = client(["registrations:write"]);
      const email = `reserve-${suffix}@example.test`;
      const input = { organisationSlug: slugs.a, eventId: event.id, guestEmail: email, name: "Reserve Guest" };
      expect((await addManualRsvpForActor(actor, input, { notify: true })).ok).toBe(true);
      expect(limits.releases).toHaveLength(0);
      // A duplicate registers nothing and sends nothing: the reservation is returned.
      expect((await addManualRsvpForActor(actor, input, { notify: true })).ok).toBe(false);
      expect(limits.calls.filter((call) => call.bucket === "apiConfirmationEmail")).toHaveLength(2);
      expect(limits.releases).toEqual([{ bucket: "apiConfirmationEmail", id: apiClientRateLimitKey(ids.clientA) }]);
      expect(await outboxFor(email)).toHaveLength(1);
    });

    it("keeps capacity, waitlist, approval and duplicate rules, and serialises concurrent registrations", async () => {
      const full = await makeEvent(ids.orgA, { capacity: 1 });
      const actor = client(["registrations:write"]);
      const [first, second] = await Promise.all([
        addManualRsvpForActor(actor, { organisationSlug: slugs.a, eventId: full.id, guestEmail: `race1-${suffix}@example.test`, name: "Race One" }),
        addManualRsvpForActor(actor, { organisationSlug: slugs.a, eventId: full.id, guestEmail: `race2-${suffix}@example.test`, name: "Race Two" }),
      ]);
      const statuses = [first, second].map((result) => (result.ok ? result.data!.status : "failed")).sort();
      expect(statuses).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED]);

      const duplicate = await addManualRsvpForActor(actor, { organisationSlug: slugs.a, eventId: full.id, guestEmail: `race1-${suffix}@example.test`, name: "Race One" });
      expect(duplicate.ok).toBe(false);

      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      const pending = await addManualRsvpForActor(actor, { organisationSlug: slugs.a, eventId: approval.id, guestEmail: `pending-${suffix}@example.test`, name: "Pending Guest" });
      expect(pending).toMatchObject({ ok: true, data: { status: RsvpStatus.PENDING_APPROVAL } });
    });

    it("refuses an event in an event group with PASS_REQUIRED", async () => {
      const group = await prisma.eventGroup.create({ data: {
        organisationId: ids.orgA, title: "Open Day", slug: `open-day-${suffix}`, timezone: "UTC",
        startDateTime: new Date("2035-01-01T09:00:00.000Z"), endDateTime: new Date("2035-01-01T18:00:00.000Z"),
      } });
      const grouped = await makeEvent(ids.orgA, { eventGroupId: group.id });
      const result = await addManualRsvpForActor(client(["registrations:write"]), { organisationSlug: slugs.a, eventId: grouped.id, guestEmail: `grouped-${suffix}@example.test`, name: "Grouped Guest" });
      expect(result).toMatchObject({ ok: false, code: "PASS_REQUIRED" });
    });

    it("refuses without the scope, across tenants, and over the per-client limit", async () => {
      const event = await makeEvent(ids.orgA);
      const input = { organisationSlug: slugs.a, eventId: event.id, guestEmail: `refused-${suffix}@example.test`, name: "Refused Guest" };
      expect(await addManualRsvpForActor(client(["registrations:manage", "checkins:write"]), input)).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      // Another organisation's client: the slug answers like an unknown one.
      expect(await addManualRsvpForActor(client(ALL_WRITE, "B"), input)).toEqual({ ok: false, error: "Organisation not found." });
      // Its own slug with another organisation's event: not found.
      expect(await addManualRsvpForActor(client(ALL_WRITE, "B"), { ...input, organisationSlug: slugs.b })).toEqual({ ok: false, error: "Event not found." });
      limits.blockedMutation.add(apiClientRateLimitKey(ids.clientA));
      expect(await addManualRsvpForActor(client(ALL_WRITE), input)).toMatchObject({ ok: false, error: expect.stringMatching(/^Too many/) });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    });

    it("keeps the user wrapper unchanged: a signed-in organiser's add sends the email, a missing user is refused", async () => {
      const event = await makeEvent(ids.orgA);
      const email = `organiser-add-${suffix}@example.test`;
      expect(await addManualRsvpForUser(null, { organisationSlug: slugs.a, eventId: event.id, guestEmail: email, name: "Nobody" })).toEqual({ ok: false, error: "You must be signed in." });
      expect((await addManualRsvpForUser(ids.member, { organisationSlug: slugs.a, eventId: event.id, guestEmail: email, name: "Member Add" })).ok).toBe(false);
      const added = await addManualRsvpForUser(ids.owner, { organisationSlug: slugs.a, eventId: event.id, guestEmail: email, name: "Owner Add" });
      expect(added.ok).toBe(true);
      expect(await outboxFor(email)).toHaveLength(1);
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "MANUAL_RSVP_CREATED", targetId: added.ok ? added.data!.rsvpId : "" } });
      expect(audit).toMatchObject({ actorUserId: ids.owner, actorApiClientId: null });
      expect(audit.metadata).not.toHaveProperty("notify");
    });
  });

  describe("managing registrations (registrations:manage)", () => {
    it("approves, rejects and promotes, audited as the client", async () => {
      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 5 });
      const pending = await makeRsvp(approval.id, "pending", RsvpStatus.PENDING_APPROVAL);
      const declined = await makeRsvp(approval.id, "declined", RsvpStatus.PENDING_APPROVAL);
      const actor = client(["registrations:manage"]);
      expect(await approveRsvpForActor(actor, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: pending.id })).toEqual({ ok: true });
      expect(await rejectRsvpForActor(actor, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: declined.id })).toEqual({ ok: true });
      const waiting = await makeRsvp(approval.id, "waiting", RsvpStatus.WAITLISTED);
      expect(await promoteFromWaitlistForActor(actor, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: waiting.id })).toEqual({ ok: true });
      const rows = await prisma.rSVP.findMany({ where: { id: { in: [pending.id, declined.id, waiting.id] } }, select: { id: true, status: true } });
      expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({ [pending.id]: RsvpStatus.CONFIRMED, [declined.id]: RsvpStatus.REJECTED, [waiting.id]: RsvpStatus.CONFIRMED });
      const audits = await prisma.auditEvent.findMany({ where: { targetId: { in: [pending.id, declined.id, waiting.id] }, action: { startsWith: "RSVP_" } }, select: { action: true, actorUserId: true, actorApiClientId: true } });
      expect(audits.map((audit) => audit.action).sort()).toEqual(["RSVP_APPROVED", "RSVP_REJECTED", "RSVP_WAITLIST_PROMOTED"]);
      expect(audits.every((audit) => audit.actorUserId === null && audit.actorApiClientId === ids.clientA)).toBe(true);
      expect(webhookTypes()).toContain("registration.status_changed");
    });

    it("sends no approve, decline or promote email for a client unless asked, and counts asked-for ones against the cap", async () => {
      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 5 });
      const writer = client(["registrations:write", "registrations:manage"]);
      // Registered quietly into an approval-required event, then approved: still no email.
      const quiet = `quiet-${suffix}@example.test`;
      const registered = await addManualRsvpForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, guestEmail: quiet, name: "Quiet Guest" });
      expect(registered).toMatchObject({ ok: true, data: { status: RsvpStatus.PENDING_APPROVAL } });
      const quietId = registered.ok ? registered.data!.rsvpId : "";
      expect(await approveRsvpForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: quietId })).toEqual({ ok: true });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: quietId } })).status).toBe(RsvpStatus.CONFIRMED);
      expect(await outboxFor(quiet)).toHaveLength(0);

      const declined = await makeRsvp(approval.id, "quiet-decline", RsvpStatus.PENDING_APPROVAL);
      expect(await rejectRsvpForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: declined.id })).toEqual({ ok: true });
      expect(await outboxFor(declined.guestEmail!)).toHaveLength(0);

      const waiting = await makeRsvp(approval.id, "quiet-promote", RsvpStatus.WAITLISTED);
      expect(await promoteFromWaitlistForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: waiting.id })).toEqual({ ok: true });
      expect(await outboxFor(waiting.guestEmail!)).toHaveLength(0);
      expect(limits.calls.filter((call) => call.bucket === "apiConfirmationEmail")).toHaveLength(0);

      // Asked for: one email each, each reserved from the client's cap and kept.
      const loud = await makeRsvp(approval.id, "loud", RsvpStatus.PENDING_APPROVAL);
      expect(await approveRsvpForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: loud.id }, { notify: true })).toEqual({ ok: true });
      expect(await outboxFor(loud.guestEmail!)).toHaveLength(1);
      const loudDecline = await makeRsvp(approval.id, "loud-decline", RsvpStatus.PENDING_APPROVAL);
      expect(await rejectRsvpForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: loudDecline.id }, { notify: true })).toEqual({ ok: true });
      expect(await outboxFor(loudDecline.guestEmail!)).toHaveLength(1);
      expect(limits.calls.filter((call) => call.bucket === "apiConfirmationEmail")).toHaveLength(2);
      expect(limits.releases).toHaveLength(0);

      // Over the cap: refused, nothing changes and nothing is queued.
      limits.blockedEmail.add(apiClientRateLimitKey(ids.clientA));
      const capped = await makeRsvp(approval.id, "capped-approve", RsvpStatus.PENDING_APPROVAL);
      expect(await approveRsvpForActor(writer, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: capped.id }, { notify: true })).toMatchObject({ ok: false, code: "CONFIRMATION_EMAIL_LIMIT" });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: capped.id } })).status).toBe(RsvpStatus.PENDING_APPROVAL);
      expect(await outboxFor(capped.guestEmail!)).toHaveLength(0);
    });

    it("gives the email reservation back when a promotion finds no room", async () => {
      const full = await makeEvent(ids.orgA, { capacity: 1 });
      await makeRsvp(full.id, "holder", RsvpStatus.CONFIRMED);
      const waiting = await makeRsvp(full.id, "still-waiting", RsvpStatus.WAITLISTED);
      const result = await promoteFromWaitlistForActor(client(["registrations:manage"]), { organisationSlug: slugs.a, eventId: full.id, rsvpId: waiting.id }, { notify: true });
      expect(result.ok).toBe(false);
      expect(limits.releases).toEqual([{ bucket: "apiConfirmationEmail", id: apiClientRateLimitKey(ids.clientA) }]);
      expect(await outboxFor(waiting.guestEmail!)).toHaveLength(0);
    });

    it("keeps the user emails: an organiser's approve and decline still notify the guest", async () => {
      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 5 });
      const approved = await makeRsvp(approval.id, "user-approve", RsvpStatus.PENDING_APPROVAL);
      const declined = await makeRsvp(approval.id, "user-decline", RsvpStatus.PENDING_APPROVAL);
      expect(await approveRsvpForUser(ids.owner, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: approved.id })).toEqual({ ok: true });
      expect(await rejectRsvpForUser(ids.owner, { organisationSlug: slugs.a, eventId: approval.id, rsvpId: declined.id })).toEqual({ ok: true });
      expect(await outboxFor(approved.guestEmail!)).toHaveLength(1);
      expect(await outboxFor(declined.guestEmail!)).toHaveLength(1);
      expect(limits.calls.filter((call) => call.bucket === "apiConfirmationEmail")).toHaveLength(0);
    });

    it("refuses with only registrations:write, for another tenant's client, and for a member user", async () => {
      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      const pending = await makeRsvp(approval.id, "pending", RsvpStatus.PENDING_APPROVAL);
      const input = { organisationSlug: slugs.a, eventId: approval.id, rsvpId: pending.id };
      expect(await approveRsvpForActor(client(["registrations:write"]), input)).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      expect(await approveRsvpForActor(client(ALL_WRITE, "B"), input)).toEqual({ ok: false, error: "Organisation not found." });
      expect(await approveRsvpForActor(client(ALL_WRITE, "B"), { ...input, organisationSlug: slugs.b })).toEqual({ ok: false, error: "Event not found." });
      expect(await approveRsvpForUser(ids.member, input)).toEqual({ ok: false, error: "You do not have permission to manage attendees." });
      expect(await approveRsvpForActor(userActor(ids.member), input)).toEqual({ ok: false, error: "You do not have permission to manage attendees." });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe(RsvpStatus.PENDING_APPROVAL);
    });

    it("cancels on the guest's behalf: frees the place to the waitlist and fires CANCELLED", async () => {
      const event = await makeEvent(ids.orgA, { capacity: 1 });
      const confirmed = await makeRsvp(event.id, "confirmed", RsvpStatus.CONFIRMED);
      const waiting = await makeRsvp(event.id, "waiting", RsvpStatus.WAITLISTED);
      const result = await cancelRegistrationForActor(client(["registrations:manage"]), { organisationSlug: slugs.a, eventId: event.id, rsvpId: confirmed.id });
      expect(result).toEqual({ ok: true, data: { cancelled: true } });
      expect(await prisma.rSVP.findUnique({ where: { id: confirmed.id } })).toBeNull();
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe(RsvpStatus.CONFIRMED);
      expect(webhooks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "registration.status_changed", rsvpId: confirmed.id, status: "CANCELLED" }));
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "RSVP_CANCELLED", targetId: confirmed.id } });
      expect(audit).toMatchObject({ actorUserId: null, actorApiClientId: ids.clientA, organisationId: ids.orgA });
    });

    it("refuses to cancel a checked-in or crew registration, another tenant's, or without the scope", async () => {
      const event = await makeEvent(ids.orgA);
      const checkedIn = await makeRsvp(event.id, "in", RsvpStatus.CONFIRMED, { checkedInAt: new Date() });
      const crew = await makeRsvp(event.id, "crew", RsvpStatus.CONFIRMED, { isCrew: true });
      const actor = client(["registrations:manage"]);
      expect(await cancelRegistrationForActor(actor, { organisationSlug: slugs.a, eventId: event.id, rsvpId: checkedIn.id })).toMatchObject({ ok: false, error: expect.stringContaining("already checked in") });
      expect(await cancelRegistrationForActor(actor, { organisationSlug: slugs.a, eventId: event.id, rsvpId: crew.id })).toMatchObject({ ok: false, error: expect.stringContaining("crew") });
      expect(await cancelRegistrationForActor(client(["registrations:write"]), { organisationSlug: slugs.a, eventId: event.id, rsvpId: checkedIn.id })).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      const foreign = await makeEvent(ids.orgB);
      const foreignRsvp = await makeRsvp(foreign.id, "foreign", RsvpStatus.CONFIRMED);
      expect(await cancelRegistrationForActor(actor, { organisationSlug: slugs.a, eventId: foreign.id, rsvpId: foreignRsvp.id })).toEqual({ ok: false, error: "RSVP not found." });
      expect(await cancelRegistrationForActor(actor, { organisationSlug: slugs.b, eventId: foreign.id, rsvpId: foreignRsvp.id })).toEqual({ ok: false, error: "Organisation not found." });
      expect(await prisma.rSVP.count({ where: { id: { in: [checkedIn.id, crew.id, foreignRsvp.id] } } })).toBe(3);
    });
  });

  describe("check-in (checkins:write)", () => {
    it("checks in and undoes with source api, never returns the ticket code, and audits the client", async () => {
      const event = await makeEvent(ids.orgA);
      const guest = await makeRsvp(event.id, "door", RsvpStatus.CONFIRMED);
      const actor = client(["checkins:write"]);
      const result = await checkInByRsvpIdForActor(actor, { organisationSlug: slugs.a, eventId: event.id, rsvpId: guest.id });
      expect(result).toMatchObject({ ok: true, data: { rsvpId: guest.id, alreadyCheckedIn: false, checkInQrToken: null } });
      const history = await prisma.checkInEvent.findFirstOrThrow({ where: { rsvpId: guest.id, action: "CHECKED_IN" } });
      expect(history).toMatchObject({ source: "api", actorUserId: null, actorApiClientId: ids.clientA });
      expect(webhookTypes()).toContain("checkin.created");
      expect(await prisma.auditEvent.findFirst({ where: { action: "CHECK_IN_RECORDED", targetId: guest.id } })).toMatchObject({ actorApiClientId: ids.clientA, actorUserId: null });

      const again = await checkInByRsvpIdForActor(actor, { organisationSlug: slugs.a, eventId: event.id, rsvpId: guest.id });
      expect(again).toMatchObject({ ok: true, data: { alreadyCheckedIn: true, checkInQrToken: null } });
      expect(await prisma.auditEvent.count({ where: { action: "CHECK_IN_RECORDED", targetId: guest.id } })).toBe(1);

      expect(await undoCheckInForActor(actor, { organisationSlug: slugs.a, eventId: event.id, rsvpId: guest.id })).toEqual({ ok: true, data: { walkInRemoved: false } });
      expect(await prisma.checkInEvent.findFirstOrThrow({ where: { rsvpId: guest.id, action: "CHECK_IN_UNDONE" } })).toMatchObject({ source: "api", actorApiClientId: ids.clientA });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: guest.id } })).checkedInAt).toBeNull();
      expect(webhookTypes()).toContain("checkin.undone");
    });

    it("keeps the user desk path: the owner's check-in is source online with the ticket code", async () => {
      const event = await makeEvent(ids.orgA);
      const guest = await makeRsvp(event.id, "desk", RsvpStatus.CONFIRMED);
      const result = await checkInByRsvpIdForUser(ids.owner, { organisationSlug: slugs.a, eventId: event.id, rsvpId: guest.id });
      expect(result).toMatchObject({ ok: true, data: { checkInQrToken: expect.any(String) } });
      expect(await prisma.checkInEvent.findFirstOrThrow({ where: { rsvpId: guest.id } })).toMatchObject({ source: "online", actorUserId: ids.owner, actorApiClientId: null });
      expect(await prisma.auditEvent.count({ where: { action: "CHECK_IN_RECORDED", targetId: guest.id } })).toBe(0);
    });

    it("refuses without the scope and across tenants, and keeps the status gate", async () => {
      const event = await makeEvent(ids.orgA);
      const guest = await makeRsvp(event.id, "gate", RsvpStatus.WAITLISTED);
      const input = { organisationSlug: slugs.a, eventId: event.id, rsvpId: guest.id };
      expect(await checkInByRsvpIdForActor(client(["registrations:manage"]), input)).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      expect(await checkInByRsvpIdForActor(client(ALL_WRITE, "B"), input)).toEqual({ ok: false, error: "Organisation not found." });
      expect(await checkInByRsvpIdForActor(client(ALL_WRITE, "B"), { ...input, organisationSlug: slugs.b })).toEqual({ ok: false, error: "Event not found." });
      expect(await checkInByRsvpIdForActor(client(["checkins:write"]), input)).toMatchObject({ ok: false, needsForce: true });
      expect(await prisma.checkInEvent.count({ where: { rsvpId: guest.id } })).toBe(0);
    });

    it("is backed by the database: only an 'api' row names an API client, and 'api' is a known source", async () => {
      const event = await makeEvent(ids.orgA);
      const guest = await makeRsvp(event.id, "constraint", RsvpStatus.CONFIRMED);
      await expect(prisma.checkInEvent.create({ data: { rsvpId: guest.id, action: "CHECKED_IN", source: "online", actorApiClientId: ids.clientA } })).rejects.toThrow();
      await expect(prisma.checkInEvent.create({ data: { rsvpId: guest.id, action: "CHECKED_IN", source: "bogus" } })).rejects.toThrow();
      await expect(prisma.rsvpDayCheckIn.create({ data: { eventId: event.id, rsvpId: guest.id, day: new Date("2035-01-01"), checkedInAt: new Date(), source: "api" } })).resolves.toBeTruthy();

      // Deleting a client keeps the door log and clears the actor, like a deleted account.
      const retired = await prisma.apiClient.create({ data: { organisationId: ids.orgA, name: "Fictional retired sync" } });
      const row = await prisma.checkInEvent.create({ data: { rsvpId: guest.id, action: "CHECKED_IN", source: "api", actorApiClientId: retired.id } });
      await prisma.apiClient.delete({ where: { id: retired.id } });
      expect(await prisma.checkInEvent.findUnique({ where: { id: row.id } })).toMatchObject({ source: "api", actorApiClientId: null });
    });
  });

  describe("events (events:write, events:publish)", () => {
    const createInput = () => ({
      organisationSlug: slugs.a,
      title: "Fictional meetup",
      aboutHtml: "<p>A friendly meetup.</p>",
      startDateTime: "2035-03-01T10:00:00.000Z",
      endDateTime: "2035-03-01T12:00:00.000Z",
      timezone: "UTC",
      location: "Main hall",
      isOnline: false,
    });

    it("creates and edits drafts only, then publishes with events:publish", async () => {
      const writer = client(["events:write"]);
      expect(await createEventForActor(writer, { ...createInput(), status: "PUBLISHED" })).toMatchObject({ ok: false, code: "DRAFT_ONLY" });
      const created = await createEventForActor(writer, createInput());
      expect(created.ok).toBe(true);
      const eventId = created.ok ? created.data!.id : "";
      const stored = await prisma.event.findUniqueOrThrow({ where: { id: eventId }, include: { page: true } });
      expect(stored).toMatchObject({ organisationId: ids.orgA, status: EventStatus.DRAFT, page: { isPublished: false } });
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_CREATED", targetId: eventId } })).toMatchObject({ actorApiClientId: ids.clientA, actorUserId: null });

      const editInput = { organisationSlug: slugs.a, eventId, title: "Fictional meetup, renamed", startDateTime: "2035-03-01T10:00:00.000Z", endDateTime: "2035-03-01T12:00:00.000Z", timezone: "UTC", location: "Main hall", isOnline: false, privacyType: "PUBLIC" };
      expect(await updateEventForActor(writer, { ...editInput, status: "PUBLISHED" })).toMatchObject({ ok: false, code: "DRAFT_ONLY" });
      expect(await updateEventForActor(writer, { ...editInput, status: "DRAFT" })).toEqual({ ok: true });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).title).toBe("Fictional meetup, renamed");

      expect(await publishEventForActor(writer, { organisationSlug: slugs.a, eventSlug: stored.slug })).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      expect(await publishEventForActor(client(["events:publish"]), { organisationSlug: slugs.a, eventSlug: stored.slug })).toEqual({ ok: true });
      expect(await prisma.event.findUniqueOrThrow({ where: { id: eventId }, include: { page: true } })).toMatchObject({ status: EventStatus.PUBLISHED, page: { isPublished: true } });
      expect(webhooks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "event.published", eventId }));
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_PUBLISHED", targetId: eventId } })).toMatchObject({ actorApiClientId: ids.clientA, actorUserId: null });

      // Once published, the client may no longer edit it.
      expect(await updateEventForActor(writer, { ...editInput, status: "DRAFT", title: "Sneaky edit" })).toMatchObject({ ok: false, code: "DRAFT_ONLY" });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).status).toBe(EventStatus.PUBLISHED);
    });

    it("refuses another tenant's client and a client without events scopes", async () => {
      const draft = await makeEvent(ids.orgA, { status: EventStatus.DRAFT });
      expect(await createEventForActor(client(["registrations:write"]), createInput())).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      expect(await createEventForActor(client(ALL_WRITE, "B"), createInput())).toEqual({ ok: false, error: "Organisation not found." });
      expect(await publishEventForActor(client(ALL_WRITE, "B"), { organisationSlug: slugs.a, eventSlug: draft.slug })).toEqual({ ok: false, error: "Organisation not found." });
      expect(await publishEventForActor(client(ALL_WRITE, "B"), { organisationSlug: slugs.b, eventSlug: draft.slug })).toEqual({ ok: false, error: "Event not found." });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe(EventStatus.DRAFT);
    });

    it("refuses a client's follower announcement before publishing", async () => {
      const draft = await makeEvent(ids.orgA, { status: EventStatus.DRAFT });
      const refused = await publishEventForActor(client(ALL_WRITE), { organisationSlug: slugs.a, eventSlug: draft.slug, notifyFollowers: true });
      expect(refused).toMatchObject({ ok: false });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe(EventStatus.DRAFT);
    });

    it("keeps the user publish rules: a member is refused, a missing user must sign in", async () => {
      const draft = await makeEvent(ids.orgA, { status: EventStatus.DRAFT });
      expect(await publishEventForUser(null, { organisationSlug: slugs.a, eventSlug: draft.slug })).toEqual({ ok: false, error: "You must be signed in." });
      expect(await publishEventForUser(ids.member, { organisationSlug: slugs.a, eventSlug: draft.slug })).toEqual({ ok: false, error: "You do not have permission to publish events." });
      expect(await publishEventForUser(ids.owner, { organisationSlug: slugs.a, eventSlug: draft.slug })).toEqual({ ok: true });
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_PUBLISHED", targetId: draft.id } })).toMatchObject({ actorUserId: ids.owner, actorApiClientId: null });
    });
  });
});
