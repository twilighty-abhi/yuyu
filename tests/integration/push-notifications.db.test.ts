import crypto, { randomUUID } from "node:crypto";
import { EventPermission, EventStatus, MembershipRole, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Push notifications, part 1 (roadmap 5.4, docs/PUSH_NOTIFICATIONS.md) on
 * real PostgreSQL: the instance switch and keys, account and ticket devices
 * (ownership, cross-account and wrong-ticket refusals, encrypted endpoints),
 * the organiser's "Send push" (permission, tenant boundary, idempotency,
 * audit), every automatic trigger, the worker (claims, turns, outcomes,
 * concurrency), the approval digest and the personal data contract.
 */

process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()), isUserRateLimited: async () => false, isTokenActionRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": "198.51.100.9", "user-agent": "Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0" }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { sendEventPush, subscribePushDevice, subscribeTicketPush } from "@/app/actions/push";
import {
  countEventPushReachForUser,
  findAccountPushDevice,
  listAccountPushDevices,
  removeAccountPushDevice,
  removeTicketPushDevice,
  setAccountPushCategories,
  setTicketPushCategories,
  subscribeAccountPushDevice,
  subscribeTicketPushDevice,
  ticketPushOffer,
} from "@/lib/core/push";
import { generateWebPushKeyPair, removeWebPushKeyPair, setWebPushEnabled, setWebPushSubject } from "@/lib/core/pushSettings";
import { getWebPushPublicKey, loadWebPushSender } from "@/lib/push/settings";
import { decryptWebPushSubscription } from "@/lib/push/secrets";
import { effectiveStarts, loadProgrammeSessions, queueEventChangedPush, queueFollowerNewEventPush, queueStarredSessionsMovedPush } from "@/lib/push/notify";
import { deliverPushMessages, purgePushData, queueApprovalDigests, PUSH_SUBSCRIPTION_MAX_FAILURES } from "@/lib/push/worker";
import type { WebPushOutcome, WebPushRequest } from "@/lib/push/send";
import { enqueueRsvpStatusNotification } from "@/lib/outbox";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { updateEvent } from "@/app/actions/event";
import { setEventSessionDelay } from "@/app/actions/event-website";
import { announceEventToFollowers } from "@/app/actions/followers";
import { anonymiseRegistrations, deleteForUser, loadPersonalExport } from "@/lib/personalData/run";
import { loadFeatureAdoption } from "@/lib/featureAdoption";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const address = (label: string) => `${label}-${suffix}@example.test`;
const slugs = { a: `push-a-${suffix}`, b: `push-b-${suffix}` };
const ids = { orgA: "", orgB: "", owner: "", member: "", collaborator: "", adminB: "", guestUser: "", follower: "", event: "", eventB: "" };

function browserSubscription(label = randomUUID()) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${label}`,
    keys: { p256dh: ecdh.getPublicKey(undefined, "uncompressed").toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") },
  };
}

async function createUser(label: string) {
  return (await prisma.user.create({ data: { email: address(label), name: label, emailVerified: new Date() } })).id;
}

async function createEvent(organisationId: string, label: string, overrides: { status?: EventStatus; start?: Date } = {}) {
  const start = overrides.start ?? new Date(Date.now() + 7 * 86_400_000);
  return (await prisma.event.create({
    data: {
      organisationId,
      title: `Meetup ${label}`,
      slug: `${label}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 7_200_000),
      timezone: "UTC",
      location: "Hall A",
      status: overrides.status ?? EventStatus.PUBLISHED,
      page: { create: { isPublished: (overrides.status ?? EventStatus.PUBLISHED) === EventStatus.PUBLISHED, agendaEnabled: true } },
    },
  })).id;
}

async function register(eventId: string, userId: string | null, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  const email = userId ? null : `guest-${randomUUID().slice(0, 8)}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, userId, guestEmail: email, attendeeKey: userId ? `user:${userId}` : `guest:${email}`, status } });
}

async function messagesFor(subscriptionId: string) {
  return prisma.pushMessage.findMany({ where: { subscriptionId }, orderBy: { createdAt: "asc" } });
}

async function clearPushQueue() {
  await prisma.pushMessage.deleteMany({});
}

beforeAll(async () => {
  ids.orgA = (await prisma.organisation.create({ data: { name: `Riverside ${suffix}`, slug: slugs.a } })).id;
  ids.orgB = (await prisma.organisation.create({ data: { name: `Harbour ${suffix}`, slug: slugs.b } })).id;
  ids.owner = await createUser("owner");
  ids.member = await createUser("member");
  ids.collaborator = await createUser("collaborator");
  ids.adminB = await createUser("admin-b");
  ids.guestUser = await createUser("guest-user");
  ids.follower = await createUser("follower");
  await prisma.membership.createMany({
    data: [
      { userId: ids.owner, organisationId: ids.orgA, role: MembershipRole.OWNER },
      { userId: ids.member, organisationId: ids.orgA, role: MembershipRole.MEMBER },
      { userId: ids.adminB, organisationId: ids.orgB, role: MembershipRole.ADMIN },
    ],
  });
  ids.event = await createEvent(ids.orgA, "main");
  ids.eventB = await createEvent(ids.orgB, "other");
  await prisma.eventCollaborator.create({ data: { eventId: ids.event, userId: ids.collaborator, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
  await removeWebPushKeyPair();
});

beforeEach(async () => {
  identity.id = "";
  await prisma.pushSubscription.deleteMany({});
  await prisma.rSVP.deleteMany({ where: { eventId: ids.event } });
  await clearPushQueue();
  await generateWebPushKeyPair();
  await setWebPushEnabled(true);
  // A saved contact: the test environment's public address may be http:, which is no subject.
  await setWebPushSubject("mailto:ops@example.org");
});

afterAll(async () => {
  identity.id = "";
  await removeWebPushKeyPair();
  await setWebPushSubject("");
  await prisma.auditEvent.deleteMany({ where: { organisationId: { in: [ids.orgA, ids.orgB] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.operationalHeartbeat.deleteMany({ where: { key: "push-approval-digest" } });
  await prisma.$disconnect();
});

describe("instance settings", () => {
  it("is off until a key pair exists and the switch is on, and never stores the private key in the clear", async () => {
    await removeWebPushKeyPair();
    expect(await getWebPushPublicKey()).toBeNull();
    expect(await setWebPushEnabled(true)).toEqual({ ok: false, error: "Generate a key pair first." });
    const { publicKey } = await generateWebPushKeyPair();
    expect(await getWebPushPublicKey()).toBeNull();
    await setWebPushEnabled(true);
    expect(await getWebPushPublicKey()).toBe(publicKey);
    const row = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: "global" }, select: { webPushPrivateKeyEncrypted: true } });
    const sender = await loadWebPushSender();
    expect(sender?.keys.publicKey).toBe(publicKey);
    expect(row.webPushPrivateKeyEncrypted).not.toContain(sender!.keys.privateKey);
  });

  it("signs nothing without a usable contact: an http: public address is no subject", async () => {
    try {
      vi.stubEnv("AUTH_URL", "");
      vi.stubEnv("NEXT_PUBLIC_BASE_URL", "http://events.example.org");
      await setWebPushSubject("");
      expect(await loadWebPushSender()).toBeNull();
      vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.org");
      expect((await loadWebPushSender())?.subject).toBe("https://events.example.org");
      await setWebPushSubject("mailto:ops@example.org");
      expect((await loadWebPushSender())?.subject).toBe("mailto:ops@example.org");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses devices and queues nothing while it is off", async () => {
    await setWebPushEnabled(false);
    expect(await subscribeAccountPushDevice(ids.owner, { subscription: browserSubscription() })).toEqual({ ok: false, error: "Push notifications are not available on this site." });
    const rsvp = await register(ids.event, null);
    expect(await ticketPushOffer(rsvp.checkInToken)).toBeNull();
  });

  it("forgets every browser when the key pair is replaced", async () => {
    await subscribeAccountPushDevice(ids.owner, { subscription: browserSubscription() });
    const { removedDevices } = await generateWebPushKeyPair();
    expect(removedDevices).toBe(1);
    expect(await prisma.pushSubscription.count({ where: { userId: ids.owner } })).toBe(0);
  });
});

describe("account devices", () => {
  it("stores one encrypted row per browser and refreshes it on a repeat", async () => {
    const subscription = browserSubscription();
    identity.id = ids.owner;
    const first = await subscribePushDevice({ subscription });
    expect(first.ok).toBe(true);
    const again = await subscribePushDevice({ subscription, mutedCategories: ["organiser"] });
    expect(again.ok && again.data?.device.id).toBe(first.ok && first.data?.device.id);
    const rows = await prisma.pushSubscription.findMany({ where: { userId: ids.owner } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe("Firefox on Android");
    expect(rows[0]!.mutedCategories).toEqual(["organiser"]);
    expect(rows[0]!.endpointEncrypted).not.toContain(subscription.endpoint);
    expect(rows[0]!.endpointEncrypted).not.toContain(subscription.keys.auth);
    expect(decryptWebPushSubscription(rows[0]!.endpointEncrypted)?.endpoint).toBe(subscription.endpoint);
    expect(JSON.stringify(await listAccountPushDevices(ids.owner))).not.toContain("fcm.googleapis.com");
  });

  it("refuses endpoints outside the browsers' push services", async () => {
    const result = await subscribeAccountPushDevice(ids.owner, { subscription: { ...browserSubscription(), endpoint: "https://10.0.0.5/internal" } });
    expect(result).toEqual({ ok: false, error: "This browser's push service is not supported." });
    expect(await prisma.pushSubscription.count({ where: { userId: ids.owner } })).toBe(0);
  });

  it("hands a shared browser to the account that subscribes last", async () => {
    const subscription = browserSubscription();
    await subscribeAccountPushDevice(ids.owner, { subscription });
    await subscribeAccountPushDevice(ids.member, { subscription });
    expect(await prisma.pushSubscription.count({ where: { userId: ids.owner } })).toBe(0);
    expect(await prisma.pushSubscription.count({ where: { userId: ids.member } })).toBe(1);
  });

  it("never lets one account see, change or remove another account's device", async () => {
    const subscription = browserSubscription();
    const own = await subscribeAccountPushDevice(ids.owner, { subscription });
    const deviceId = own.ok ? own.data!.device.id : "";
    expect(await removeAccountPushDevice(ids.member, { deviceId })).toEqual({ ok: true, data: { removed: 0 } });
    expect(await setAccountPushCategories(ids.member, { deviceId, mutedCategories: ["essential"] })).toEqual({ ok: false, error: "Device not found." });
    expect(await findAccountPushDevice(ids.member, { endpoint: subscription.endpoint })).toEqual({ ok: true, data: { device: null, refreshed: false } });
    expect(await prisma.pushSubscription.findUniqueOrThrow({ where: { id: deviceId }, select: { mutedCategories: true } })).toEqual({ mutedCategories: [] });
    expect(await removeAccountPushDevice(ids.owner, { endpoint: subscription.endpoint })).toEqual({ ok: true, data: { removed: 1 } });
  });

  it("refuses unknown categories", async () => {
    const own = await subscribeAccountPushDevice(ids.owner, { subscription: browserSubscription() });
    expect(await setAccountPushCategories(ids.owner, { deviceId: own.ok ? own.data!.device.id : "", mutedCategories: ["marketing"] })).toEqual({ ok: false, error: "Invalid request." });
  });
});

describe("ticket devices", () => {
  it("lets a guest without an account turn notifications on for their own registration only", async () => {
    const rsvp = await register(ids.event, null, RsvpStatus.WAITLISTED);
    expect(await ticketPushOffer(rsvp.checkInToken)).not.toBeNull();
    const subscription = browserSubscription();
    expect(await subscribeTicketPush(rsvp.checkInToken, { subscription, mutedCategories: ["organiser", "event_messages"] })).toEqual({ ok: true, data: { mutedCategories: ["event_messages"] } });
    const row = await prisma.pushSubscription.findFirstOrThrow({ where: { rsvpId: rsvp.id } });
    expect(row.userId).toBeNull();
    expect(await setTicketPushCategories(rsvp.checkInToken, { endpoint: subscription.endpoint, mutedCategories: [] })).toEqual({ ok: true, data: { mutedCategories: [] } });
    // Another ticket cannot change or remove it.
    const other = await register(ids.event, null);
    expect(await setTicketPushCategories(other.checkInToken, { endpoint: subscription.endpoint, mutedCategories: ["essential"] })).toEqual({ ok: false, error: "Notifications are not on in this browser." });
    expect(await removeTicketPushDevice(other.checkInToken, { endpoint: subscription.endpoint })).toEqual({ ok: true, data: { removed: 0 } });
    expect(await removeTicketPushDevice(rsvp.checkInToken, { endpoint: subscription.endpoint })).toEqual({ ok: true, data: { removed: 1 } });
  });

  it("refuses unknown, declined, account-owned and past tickets alike", async () => {
    const declined = await register(ids.event, null, RsvpStatus.REJECTED);
    const owned = await register(ids.event, ids.guestUser);
    const pastEvent = await createEvent(ids.orgA, `past-${randomUUID().slice(0, 6)}`, { start: new Date(Date.now() - 3 * 86_400_000) });
    const past = await register(pastEvent, null);
    for (const token of ["not-a-real-ticket-token", declined.checkInToken, owned.checkInToken, past.checkInToken, "x"]) {
      expect(await subscribeTicketPushDevice(token, { subscription: browserSubscription() }), token).toMatchObject({ ok: false });
      expect(await ticketPushOffer(token)).toBeNull();
    }
    expect(await prisma.pushSubscription.count()).toBe(0);
  });
});

describe("Send push", () => {
  it("reaches the chosen guests' devices once, for holders of guests.email in that organisation only", async () => {
    const guestAccount = await register(ids.event, ids.guestUser);
    const guestTicket = await register(ids.event, null);
    const waitlisted = await register(ids.event, null, RsvpStatus.WAITLISTED);
    await subscribeAccountPushDevice(ids.guestUser, { subscription: browserSubscription() });
    await subscribeTicketPushDevice(guestTicket.checkInToken, { subscription: browserSubscription() });
    await subscribeTicketPushDevice(waitlisted.checkInToken, { subscription: browserSubscription() });
    // A device that turned organiser messages off is not counted or sent to.
    const muted = await register(ids.event, null);
    await subscribeTicketPushDevice(muted.checkInToken, { subscription: browserSubscription(), mutedCategories: ["event_messages"] });
    expect(guestAccount.id).toBeTruthy();

    const audience = { organisationSlug: slugs.a, eventId: ids.event, statuses: ["CONFIRMED"], attendance: "ANY" };
    expect(await countEventPushReachForUser(ids.owner, audience)).toEqual({ ok: true, data: { devices: 2 } });
    // Wrong role, other tenant, other tenant's event.
    expect(await countEventPushReachForUser(ids.member, audience)).toMatchObject({ ok: false });
    expect(await countEventPushReachForUser(ids.adminB, audience)).toMatchObject({ ok: false });
    expect(await countEventPushReachForUser(ids.adminB, { ...audience, organisationSlug: slugs.b })).toEqual({ ok: false, error: "Event not found." });
    identity.id = ids.adminB;
    expect(await sendEventPush({ ...audience, organisationSlug: slugs.b, message: "Hi", idempotencyKey: "keykeykey1" })).toEqual({ ok: false, error: "Event not found." });
    identity.id = ids.member;
    expect(await sendEventPush({ ...audience, message: "Hi", idempotencyKey: "keykeykey1" })).toMatchObject({ ok: false });
    expect(await prisma.pushMessage.count()).toBe(0);

    identity.id = ids.owner;
    const message = "Doors open in 15 minutes at the main entrance.";
    expect(await sendEventPush({ ...audience, message, idempotencyKey: "keykeykey2" })).toEqual({ ok: true, data: { devices: 2 } });
    // A repeat of the same press queues nothing new.
    expect(await sendEventPush({ ...audience, message, idempotencyKey: "keykeykey2" })).toEqual({ ok: true, data: { devices: 0 } });
    const rows = await prisma.pushMessage.findMany({ where: { kind: "event-message" } });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.category === "event_messages" && row.title === "Meetup main" && row.body === message && row.url === `/${slugs.a}/main-${suffix}`)).toBe(true);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "EVENT_PUSH_QUEUED", organisationId: ids.orgA }, orderBy: { createdAt: "desc" } });
    expect(audit.metadata).toMatchObject({ deviceCount: 0, statuses: "CONFIRMED" });
    expect(JSON.stringify(audit.metadata)).not.toContain("Doors open");
    // Super admin → Adoption counts the organisation and the devices, never who.
    const adoption = await loadFeatureAdoption();
    expect(adoption.features.find((row) => row.key === "pushSends")?.organisations).toBeGreaterThanOrEqual(1);
    expect(adoption.pushDevices).toMatchObject({ total: 4, tickets: 3 });
  });

  it("refuses a message that is too long", async () => {
    identity.id = ids.owner;
    expect(await sendEventPush({ organisationSlug: slugs.a, eventId: ids.event, statuses: ["CONFIRMED"], message: "x".repeat(181), idempotencyKey: "keykeykey3" })).toMatchObject({ ok: false });
  });
});

describe("automatic notifications", () => {
  it("queues 'you're in' for the account and the guest's ticket device with the status email", async () => {
    const owned = await register(ids.event, ids.guestUser, RsvpStatus.CONFIRMED);
    const guest = await register(ids.event, null, RsvpStatus.PENDING_APPROVAL);
    const account = await subscribeAccountPushDevice(ids.guestUser, { subscription: browserSubscription() });
    await subscribeTicketPushDevice(guest.checkInToken, { subscription: browserSubscription() });
    await prisma.rSVP.update({ where: { id: guest.id }, data: { status: RsvpStatus.CONFIRMED } });
    await prisma.$transaction(async (tx) => {
      await enqueueRsvpStatusNotification(tx, { to: address("guest-user"), eventTitle: "Meetup main", approved: true, checkInToken: owned.checkInToken });
      await enqueueRsvpStatusNotification(tx, { to: "g@example.test", eventTitle: "Meetup main", approved: true, checkInToken: guest.checkInToken });
      // A decline sends no push.
      await enqueueRsvpStatusNotification(tx, { to: "g@example.test", eventTitle: "Meetup main", approved: false, checkInToken: guest.checkInToken });
    });
    const rows = await prisma.pushMessage.findMany({ where: { kind: "registration-approved" } });
    expect(rows).toHaveLength(2);
    const accountRow = rows.find((row) => row.subscriptionId === (account.ok ? account.data!.device.id : ""));
    expect(accountRow?.url).toBe("/account/registrations");
    expect(rows.find((row) => row !== accountRow)?.url).toBe(`/${slugs.a}/main-${suffix}`);
    // Nothing a push carries is a ticket token.
    expect(JSON.stringify(rows)).not.toContain(guest.checkInToken);
    expect(JSON.stringify(rows)).not.toContain(owned.checkInToken);
  });

  it("skips devices that muted the category or signed out everywhere", async () => {
    const owned = await register(ids.event, ids.guestUser);
    await subscribeAccountPushDevice(ids.guestUser, { subscription: browserSubscription(), mutedCategories: ["essential"] });
    await subscribeAccountPushDevice(ids.guestUser, { subscription: browserSubscription() });
    await prisma.user.update({ where: { id: ids.guestUser }, data: { sessionVersion: { increment: 1 } } });
    await prisma.$transaction((tx) => enqueueRsvpStatusNotification(tx, { to: address("guest-user"), eventTitle: "Meetup main", approved: true, checkInToken: owned.checkInToken }));
    expect(await prisma.pushMessage.count()).toBe(0);
  });

  it("shows a device as off after a session change, and the browser turns it back on", async () => {
    const owned = await register(ids.event, ids.guestUser);
    const subscription = browserSubscription();
    const subscribed = await subscribeAccountPushDevice(ids.guestUser, { subscription });
    const deviceId = subscribed.ok ? subscribed.data!.device.id : "";
    expect((await listAccountPushDevices(ids.guestUser)).map((device) => device.id)).toEqual([deviceId]);
    // A password change, MFA change or "sign out everywhere" bumps sessionVersion.
    await revokeAllSessionsForUser(ids.guestUser);
    // Nothing is sent to it, and the page no longer says it is on.
    await prisma.$transaction((tx) => enqueueRsvpStatusNotification(tx, { to: address("guest-user"), eventTitle: "Meetup main", approved: true, checkInToken: owned.checkInToken }));
    expect(await prisma.pushMessage.count()).toBe(0);
    expect(await listAccountPushDevices(ids.guestUser)).toEqual([]);
    // Another account signed in on a browser it never subscribed gets nothing back.
    expect(await findAccountPushDevice(ids.member, { endpoint: subscription.endpoint })).toEqual({ ok: true, data: { device: null, refreshed: false } });
    // Signed in again in that browser, Account -> Notifications turns it back on.
    const found = await findAccountPushDevice(ids.guestUser, { endpoint: subscription.endpoint });
    expect(found).toMatchObject({ ok: true, data: { device: { id: deviceId }, refreshed: true } });
    expect(await findAccountPushDevice(ids.guestUser, { endpoint: subscription.endpoint })).toMatchObject({ ok: true, data: { device: { id: deviceId }, refreshed: false } });
    expect((await listAccountPushDevices(ids.guestUser)).map((device) => device.id)).toEqual([deviceId]);
    await prisma.pushMessage.deleteMany({});
    await prisma.$transaction((tx) => enqueueRsvpStatusNotification(tx, { to: address("guest-user"), eventTitle: "Meetup main", approved: true, checkInToken: owned.checkInToken }));
    expect(await messagesFor(deviceId)).toHaveLength(1);
  });

  it("removes account devices left stale for 30 days", async () => {
    const stale = await subscribeAccountPushDevice(ids.follower, { subscription: browserSubscription() });
    const staleId = stale.ok ? stale.data!.device.id : "";
    await prisma.user.update({ where: { id: ids.follower }, data: { sessionVersion: { increment: 1 } } });
    const current = await subscribeAccountPushDevice(ids.follower, { subscription: browserSubscription() });
    const currentId = current.ok ? current.data!.device.id : "";
    // Stale but recent: kept, so the browser can still turn it back on.
    expect((await purgePushData()).stalePushDevices).toBe(0);
    expect((await purgePushData(new Date(Date.now() + 31 * 86_400_000))).stalePushDevices).toBe(1);
    expect((await prisma.pushSubscription.findMany({ where: { userId: ids.follower }, select: { id: true } })).map((row) => row.id)).toEqual([currentId]);
    expect(staleId).not.toBe(currentId);
  });

  it("tells guests about a moved or cancelled event once per save", async () => {
    const eventId = await createEvent(ids.orgA, `moved-${randomUUID().slice(0, 6)}`);
    const confirmed = await register(eventId, null);
    const declined = await register(eventId, null, RsvpStatus.REJECTED);
    await subscribeTicketPushDevice(confirmed.checkInToken, { subscription: browserSubscription() });
    await prisma.pushSubscription.create({ data: { rsvpId: declined.id, platform: "web", endpointHash: "a".repeat(64), endpointEncrypted: "v1.x.y.z" } });
    await prisma.event.update({ where: { id: eventId }, data: { startDateTime: new Date(Date.now() + 8 * 86_400_000), endDateTime: new Date(Date.now() + 8 * 86_400_000 + 3_600_000) } });
    const firstSave = new Date();
    expect(await queueEventChangedPush(prisma, eventId, "moved", firstSave)).toBe(1);
    // The same save queued twice sends once.
    expect(await queueEventChangedPush(prisma, eventId, "moved", firstSave)).toBe(0);
    await prisma.event.update({ where: { id: eventId }, data: { location: "Hall B" } });
    expect(await queueEventChangedPush(prisma, eventId, "moved", new Date(firstSave.getTime() + 60_000))).toBe(1);
    // Moving back to a place announced earlier is announced again: guests last heard "Hall B".
    await prisma.event.update({ where: { id: eventId }, data: { location: "Hall A" } });
    expect(await queueEventChangedPush(prisma, eventId, "moved", new Date(firstSave.getTime() + 120_000))).toBe(1);
    await prisma.event.update({ where: { id: eventId }, data: { location: "Hall B" } });
    expect(await queueEventChangedPush(prisma, eventId, "moved", new Date(firstSave.getTime() + 180_000))).toBe(1);
    expect(await queueEventChangedPush(prisma, eventId, "cancelled", new Date(firstSave.getTime() + 240_000))).toBe(1);
    const rows = await prisma.pushMessage.findMany({ where: { subscription: { rsvpId: confirmed.id } }, orderBy: { createdAt: "asc" } });
    expect(rows.map((row) => row.kind)).toEqual(["event-moved", "event-moved", "event-moved", "event-moved", "event-cancelled"]);
    expect(rows[1]!.body).toContain("Hall B");
    expect(rows[2]!.body).toContain("Hall A");
    expect(rows[3]!.body).toContain("Hall B");
  });

  it("tells people who starred a session when a delay moves it", async () => {
    const eventId = await createEvent(ids.orgA, `agenda-${randomUUID().slice(0, 6)}`);
    const track = await prisma.eventScheduleTrack.create({ data: { eventId, name: "Main" } });
    const start = new Date(Date.now() + 2 * 86_400_000);
    const first = await prisma.eventSession.create({ data: { eventId, trackId: track.id, title: "Opening", slug: "opening", startDateTime: start, endDateTime: new Date(start.getTime() + 3_600_000), visibility: "PUBLISHED" } });
    const second = await prisma.eventSession.create({ data: { eventId, trackId: track.id, title: "Keynote", slug: "keynote", startDateTime: new Date(start.getTime() + 3_600_000), endDateTime: new Date(start.getTime() + 7_200_000), visibility: "PUBLISHED" } });
    const starrer = await register(eventId, null);
    const other = await register(eventId, null);
    await prisma.agendaItem.create({ data: { rsvpId: starrer.id, sessionId: second.id } });
    await subscribeTicketPushDevice(starrer.checkInToken, { subscription: browserSubscription() });
    await subscribeTicketPushDevice(other.checkInToken, { subscription: browserSubscription() });
    const before = effectiveStarts(await loadProgrammeSessions(prisma, eventId));
    await prisma.eventSession.update({ where: { id: first.id }, data: { delayMinutes: 15 } });
    expect(await queueStarredSessionsMovedPush(prisma, eventId, before, await loadProgrammeSessions(prisma, eventId))).toBe(1);
    const [row] = await prisma.pushMessage.findMany({ where: { kind: "session-moved" } });
    expect(row?.title).toBe("Running late: Keynote");
    expect(row?.url).toBe(`/${slugs.a}/${(await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).slug}/sessions/keynote`);
    // A delay going 15 -> 0 -> 15 is announced each time.
    for (const [delayMinutes, offset] of [[0, 60_000], [15, 120_000]] as const) {
      const starts = effectiveStarts(await loadProgrammeSessions(prisma, eventId));
      await prisma.eventSession.update({ where: { id: first.id }, data: { delayMinutes } });
      expect(await queueStarredSessionsMovedPush(prisma, eventId, starts, await loadProgrammeSessions(prisma, eventId), new Date(Date.now() + offset))).toBe(1);
    }
    expect((await prisma.pushMessage.findMany({ where: { kind: "session-moved" }, orderBy: { createdAt: "asc" }, select: { title: true } })).map((item) => item.title)).toEqual(["Running late: Keynote", "Moved: Keynote", "Running late: Keynote"]);
  });

  it("sends followers' devices the organiser's announcement", async () => {
    await prisma.organisationFollower.create({ data: { organisationId: ids.orgA, userId: ids.follower, email: address("follower"), source: "organisation_page", confirmedAt: new Date() } });
    await prisma.organisationFollower.create({ data: { organisationId: ids.orgA, userId: ids.member, email: address("member"), source: "organisation_page" } });
    await subscribeAccountPushDevice(ids.follower, { subscription: browserSubscription() });
    await subscribeAccountPushDevice(ids.member, { subscription: browserSubscription() });
    expect(await queueFollowerNewEventPush(prisma, ids.orgA, ids.event)).toBe(1);
    expect(await queueFollowerNewEventPush(prisma, ids.orgA, ids.event)).toBe(0);
    // Another organisation's event is never announced as this one's.
    expect(await queueFollowerNewEventPush(prisma, ids.orgA, ids.eventB)).toBe(0);
    await prisma.organisationFollower.deleteMany({ where: { organisationId: ids.orgA } });
  });

  it("tells the people who can approve about new sign-ups, at most hourly", async () => {
    await prisma.operationalHeartbeat.deleteMany({ where: { key: "push-approval-digest" } });
    const eventId = await createEvent(ids.orgA, `approval-${randomUUID().slice(0, 6)}`);
    await register(eventId, null, RsvpStatus.PENDING_APPROVAL);
    await register(eventId, null, RsvpStatus.PENDING_APPROVAL);
    await register(eventId, null, RsvpStatus.CONFIRMED);
    await prisma.eventCollaborator.create({ data: { eventId, userId: ids.collaborator, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    const owner = await subscribeAccountPushDevice(ids.owner, { subscription: browserSubscription() });
    const collaborator = await subscribeAccountPushDevice(ids.collaborator, { subscription: browserSubscription() });
    await subscribeAccountPushDevice(ids.member, { subscription: browserSubscription() });
    await subscribeAccountPushDevice(ids.adminB, { subscription: browserSubscription() });
    expect(await queueApprovalDigests(new Date())).toBe(2);
    const rows = await prisma.pushMessage.findMany({ where: { kind: "approval-digest" } });
    expect(rows.map((row) => row.subscriptionId).sort()).toEqual([owner.ok ? owner.data!.device.id : "", collaborator.ok ? collaborator.data!.device.id : ""].sort());
    expect(rows[0]!.body).toBe("2 new sign-ups are waiting for your approval.");
    expect(rows[0]!.url).toBe(`/dashboard/${slugs.a}/event/${eventId}?tab=guests`);
    // A second run inside the hour does nothing.
    expect(await queueApprovalDigests(new Date(Date.now() + 60_000))).toBe(0);
  });
});

describe("through the dashboard actions", () => {
  it("queues a push when an organiser saves a new time or cancels, and nothing for other edits", async () => {
    const label = `edit-${randomUUID().slice(0, 6)}`;
    const eventId = await createEvent(ids.orgA, label);
    const guest = await register(eventId, null);
    await subscribeTicketPushDevice(guest.checkInToken, { subscription: browserSubscription() });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
    const input = (overrides: Record<string, unknown>) => ({
      organisationSlug: slugs.a, eventId, title: event.title, startDateTime: event.startDateTime.toISOString(), endDateTime: event.endDateTime.toISOString(),
      timezone: "UTC", location: "Hall A", status: "PUBLISHED", privacyType: "PUBLIC", ...overrides,
    });
    identity.id = ids.owner;
    expect(await updateEvent(input({ title: "Renamed meetup" }))).toEqual({ ok: true });
    expect(await prisma.pushMessage.count()).toBe(0);
    expect(await updateEvent(input({ title: "Renamed meetup", location: "Hall C" }))).toEqual({ ok: true });
    expect(await prisma.pushMessage.findMany({ select: { kind: true } })).toEqual([{ kind: "event-moved" }]);
    expect(await updateEvent(input({ title: "Renamed meetup", location: "Hall C", status: "CANCELLED" }))).toEqual({ ok: true });
    expect((await prisma.pushMessage.findMany({ orderBy: { createdAt: "asc" }, select: { kind: true, title: true } })).map((row) => row.kind)).toEqual(["event-moved", "event-cancelled"]);
    // Someone without events.manage changes nothing and queues nothing.
    identity.id = ids.member;
    expect((await updateEvent(input({ location: "Elsewhere", status: "CANCELLED" }))).ok).toBe(false);
    expect(await prisma.pushMessage.count()).toBe(2);
  });

  it("queues a push for starred sessions when a delay is set", async () => {
    const label = `delay-${randomUUID().slice(0, 6)}`;
    const eventId = await createEvent(ids.orgA, label);
    const track = await prisma.eventScheduleTrack.create({ data: { eventId, name: "Main" } });
    const start = new Date(Date.now() + 2 * 86_400_000);
    const session = await prisma.eventSession.create({ data: { eventId, trackId: track.id, title: "Workshop", slug: "workshop", startDateTime: start, endDateTime: new Date(start.getTime() + 3_600_000), visibility: "PUBLISHED" } });
    const next = await prisma.eventSession.create({ data: { eventId, trackId: track.id, title: "Panel", slug: "panel", startDateTime: new Date(start.getTime() + 3_600_000), endDateTime: new Date(start.getTime() + 7_200_000), visibility: "PUBLISHED" } });
    const guest = await register(eventId, null);
    await prisma.agendaItem.createMany({ data: [{ rsvpId: guest.id, sessionId: session.id }, { rsvpId: guest.id, sessionId: next.id }] });
    await subscribeTicketPushDevice(guest.checkInToken, { subscription: browserSubscription() });
    identity.id = ids.owner;
    expect(await setEventSessionDelay({ organisationSlug: slugs.a, eventId, sessionId: session.id, delayMinutes: 10 })).toEqual({ ok: true });
    // The delayed session starts on time; the one after it is pushed.
    expect(await prisma.pushMessage.findMany({ select: { title: true } })).toEqual([{ title: "Running late: Panel" }]);
  });

  it("adds a push to the organiser's follower announcement", async () => {
    const label = `announce-${randomUUID().slice(0, 6)}`;
    const eventId = await createEvent(ids.orgA, label);
    await prisma.event.update({ where: { id: eventId }, data: { listedPublicly: true } });
    await prisma.organisationFollower.create({ data: { organisationId: ids.orgA, userId: ids.follower, email: address("follower"), source: "organisation_page", confirmedAt: new Date() } });
    await subscribeAccountPushDevice(ids.follower, { subscription: browserSubscription() });
    identity.id = ids.owner;
    const result = await announceEventToFollowers({ organisationSlug: slugs.a, eventId });
    expect(result).toMatchObject({ ok: true });
    expect(await prisma.pushMessage.findMany({ select: { kind: true } })).toEqual([{ kind: "follower-new-event" }]);
    await prisma.organisationFollower.deleteMany({ where: { organisationId: ids.orgA } });
  });
});

describe("delivery", () => {
  async function deviceWithMessage(kind: "event-message" | "registration-approved" = "event-message", expiresInMs = 3_600_000) {
    const rsvp = await register(ids.event, null);
    await subscribeTicketPushDevice(rsvp.checkInToken, { subscription: browserSubscription() });
    const device = await prisma.pushSubscription.findFirstOrThrow({ where: { rsvpId: rsvp.id } });
    await prisma.pushMessage.create({ data: { subscriptionId: device.id, organisationId: ids.orgA, kind, category: kind === "event-message" ? "event_messages" : "essential", title: "Hello", body: "World", url: "/", expiresAt: new Date(Date.now() + expiresInMs) } });
    return device;
  }

  it("sends, records success and never sends one message twice when passes overlap", async () => {
    const devices = await Promise.all([deviceWithMessage(), deviceWithMessage(), deviceWithMessage()]);
    const seen: string[] = [];
    const transport = async (request: WebPushRequest): Promise<WebPushOutcome> => {
      seen.push(request.payload.tag);
      expect(request.subscription.endpoint).toMatch(/^https:\/\/fcm\.googleapis\.com\//);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { result: "sent" };
    };
    const [a, b] = await Promise.all([deliverPushMessages({ transport }), deliverPushMessages({ transport })]);
    expect(a.sent + b.sent).toBe(3);
    expect(new Set(seen).size).toBe(3);
    expect(seen).toHaveLength(3);
    for (const device of devices) {
      expect((await messagesFor(device.id))[0]).toMatchObject({ status: OutboxStatus.SENT });
      expect((await prisma.pushSubscription.findUniqueOrThrow({ where: { id: device.id } })).lastSuccessAt).not.toBeNull();
    }
  });

  it("deletes a device the push service says is gone, with its queued messages", async () => {
    const device = await deviceWithMessage();
    await deliverPushMessages({ transport: async () => ({ result: "gone", status: 410 }) });
    expect(await prisma.pushSubscription.findUnique({ where: { id: device.id } })).toBeNull();
    expect(await prisma.pushMessage.count({ where: { subscriptionId: device.id } })).toBe(0);
  });

  it("retries later, drops muted messages, fails expired ones", async () => {
    const retry = await deviceWithMessage();
    const result = await deliverPushMessages({ transport: async () => ({ result: "retry", reason: "HTTP 503" }) });
    expect(result.retried).toBe(1);
    const [row] = await messagesFor(retry.id);
    expect(row).toMatchObject({ status: OutboxStatus.PENDING, attempts: 1, lastError: "HTTP 503" });
    expect(row!.availableAt.getTime()).toBeGreaterThan(Date.now());
    await clearPushQueue();

    const muted = await deviceWithMessage();
    await prisma.pushSubscription.update({ where: { id: muted.id }, data: { mutedCategories: ["event_messages"] } });
    const expired = await deviceWithMessage("registration-approved", -1000);
    const send = vi.fn(async () => ({ result: "sent" }) as const);
    const outcome = await deliverPushMessages({ transport: send });
    expect(send).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ dropped: 1, failed: 1 });
    expect(await messagesFor(muted.id)).toHaveLength(0);
    expect((await messagesFor(expired.id))[0]).toMatchObject({ status: OutboxStatus.FAILED, lastError: "Expired" });
  });

  it("deletes a device after five messages in a row finally fail", async () => {
    const device = await deviceWithMessage();
    await prisma.pushSubscription.update({ where: { id: device.id }, data: { failureCount: PUSH_SUBSCRIPTION_MAX_FAILURES - 1 } });
    await deliverPushMessages({ transport: async () => ({ result: "failed", reason: "HTTP 400" }) });
    expect(await prisma.pushSubscription.findUnique({ where: { id: device.id } })).toBeNull();
  });

  it("sends nothing while push is off", async () => {
    await deviceWithMessage();
    await setWebPushEnabled(false);
    const send = vi.fn();
    expect(await deliverPushMessages({ transport: send })).toMatchObject({ sent: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("personal data", () => {
  it("exports devices without endpoints, deletes them with the account and with anonymised registrations", async () => {
    const userId = await createUser(`leaver-${randomUUID().slice(0, 6)}`);
    const subscription = browserSubscription();
    await subscribeAccountPushDevice(userId, { subscription }, { userAgent: "Mozilla/5.0 (Windows NT 10.0) Firefox/128.0" });
    const exported = await loadPersonalExport(prisma, userId);
    expect(exported?.pushDevices).toHaveLength(1);
    expect(exported?.pushDevices?.[0]).toMatchObject({ label: "Firefox on Windows", platform: "web", mutedCategories: [] });
    expect(JSON.stringify(exported)).not.toContain(subscription.endpoint);

    const guest = await register(ids.event, null);
    await subscribeTicketPushDevice(guest.checkInToken, { subscription: browserSubscription() });
    await prisma.$transaction((tx) => anonymiseRegistrations(tx, [guest.id]));
    expect(await prisma.pushSubscription.count({ where: { rsvpId: guest.id } })).toBe(0);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await prisma.$transaction(async (tx) => {
      await deleteForUser(tx, { userId, email: user.email });
      await tx.user.delete({ where: { id: userId } });
    });
    expect(await prisma.pushSubscription.count({ where: { userId } })).toBe(0);
  });

  it("purges the log after seven days and ticket devices a week after their event", async () => {
    const pastEvent = await createEvent(ids.orgA, `old-${randomUUID().slice(0, 6)}`, { start: new Date(Date.now() - 20 * 86_400_000) });
    const old = await register(pastEvent, null);
    await prisma.pushSubscription.create({ data: { rsvpId: old.id, platform: "web", endpointHash: "b".repeat(64), endpointEncrypted: "v1.x.y.z" } });
    const device = await prisma.pushSubscription.create({ data: { userId: ids.owner, platform: "web", endpointHash: "c".repeat(64), endpointEncrypted: "v1.x.y.z" } });
    const longAgo = new Date(Date.now() - 8 * 86_400_000);
    await prisma.pushMessage.create({ data: { subscriptionId: device.id, kind: "event-message", category: "event_messages", title: "t", body: "b", url: "/", status: OutboxStatus.SENT, createdAt: longAgo, expiresAt: longAgo } });
    await prisma.pushMessage.create({ data: { subscriptionId: device.id, kind: "event-message", category: "event_messages", title: "t", body: "b", url: "/", expiresAt: new Date(Date.now() - 1000) } });
    await prisma.pushMessage.create({ data: { subscriptionId: device.id, kind: "event-message", category: "event_messages", title: "t", body: "b", url: "/", expiresAt: new Date(Date.now() + 60_000) } });
    expect(await purgePushData()).toEqual({ pushMessages: 2, ticketPushDevices: 1, stalePushDevices: 0 });
    expect(await prisma.pushMessage.count({ where: { subscriptionId: device.id } })).toBe(1);
  });

  it("refuses rows the database checks forbid", async () => {
    await expect(prisma.pushSubscription.create({ data: { userId: ids.owner, rsvpId: (await register(ids.event, null)).id, platform: "web", endpointHash: "d".repeat(64), endpointEncrypted: "x" } })).rejects.toThrow();
    await expect(prisma.pushSubscription.create({ data: { userId: ids.owner, platform: "web", endpointHash: "e".repeat(64), endpointEncrypted: "x", mutedCategories: ["marketing"] } })).rejects.toThrow();
    const device = await prisma.pushSubscription.create({ data: { userId: ids.owner, platform: "web", endpointHash: "f".repeat(64), endpointEncrypted: "x" } });
    for (const url of ["//evil.example", "https://evil.example", "/\\evil"]) {
      await expect(prisma.pushMessage.create({ data: { subscriptionId: device.id, kind: "event-message", category: "event_messages", title: "t", body: "b", url, expiresAt: new Date() } }), url).rejects.toThrow();
    }
  });
});
