import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, OutboxStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Follow an organisation on real PostgreSQL (docs/FOLLOWERS.md): double
 * opt-in, the same answer for every address, tenant boundaries, the
 * organiser's once-per-event announcement under concurrency, delivery-time
 * checks, the unsubscribe link ending the follow, the mobile routes and the
 * personal data contract.
 */

process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const identity = vi.hoisted(() => ({ id: "" }));
const mails = vi.hoisted(() => ({ confirm: vi.fn(), announce: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
// Per-user action limits are covered elsewhere; this suite presses buttons many times.
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()), isUserRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": "198.51.100.9" }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/opsAlerts")>()), reportOpsAlert: vi.fn() }));
// Only the SMTP hand-off is replaced; queueing, claims and every check are real.
vi.mock("@/lib/email/followers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/followers")>()),
  sendFollowerConfirmEmail: mails.confirm,
  sendFollowerNewEventEmail: mails.announce,
}));

import { prisma } from "@/lib/db";
import { POST as followRoute } from "@/app/api/follow/route";
import { POST as confirmRoute } from "@/app/api/follow/confirm/route";
import { POST as login } from "@/app/api/mobile/v1/auth/login/route";
import { GET as mobileFollowing } from "@/app/api/mobile/v1/me/following/route";
import { DELETE as mobileUnfollow, PUT as mobileFollow } from "@/app/api/mobile/v1/me/following/[orgSlug]/route";
import { followOrganisation, unfollowOrganisation, announceEventToFollowers } from "@/app/actions/followers";
import { publishEvent } from "@/app/actions/event";
import { confirmFollowWithToken, countFollowers, followStateForUser, listFollowedOrganisations, loadFollowerGrowth, peekFollowConfirmation, requestFollowByEmail } from "@/lib/core/followers";
import { optOutOfEmail, resubscribeToEmail, unsubscribeWithToken } from "@/lib/core/emailPreferences";
import { createUnsubscribeToken } from "@/lib/email/unsubscribeToken";
import { emailKey } from "@/lib/email/emailKey";
import { generateFollowToken } from "@/lib/followers/rules";
import { deliverOutboxBatchWithCount } from "@/lib/outbox";
import { loadPersonalExport, deleteForUser } from "@/lib/personalData/run";
import { purgeExpiredOperationalData } from "@/lib/retention";
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const PASSWORD = "correct horse battery staple";
const address = (label: string) => `${label}-${suffix}@example.test`;
const slugs = { a: `follow-a-${suffix}`, b: `follow-b-${suffix}` };
const ids = { orgA: "", orgB: "", owner: "", admin: "", member: "", adminB: "", verified: "", unverified: "", outsider: "" };

let ip = 10;
function jsonRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  ip += 1;
  return new Request(`https://events.example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": `203.0.113.${ip % 250}`, ...headers },
    body: JSON.stringify(body),
  });
}

async function createUser(label: string, verified = true) {
  return (await prisma.user.create({ data: { email: address(label), name: label, emailVerified: verified ? new Date() : null, passwordHash: await bcrypt.hash(PASSWORD, 4) } })).id;
}

async function createEvent(organisationId: string, slug: string, overrides: Partial<{ status: EventStatus; privacyType: EventPrivacyType; listedPublicly: boolean; released: boolean }> = {}) {
  return (await prisma.event.create({
    data: {
      organisationId,
      title: `Event ${slug}`,
      slug: `${slug}-${suffix}`,
      startDateTime: new Date(Date.now() + 7 * 86_400_000),
      endDateTime: new Date(Date.now() + 7 * 86_400_000 + 7_200_000),
      timezone: "UTC",
      status: overrides.status ?? EventStatus.PUBLISHED,
      privacyType: overrides.privacyType ?? EventPrivacyType.PUBLIC,
      listedPublicly: overrides.listedPublicly ?? false,
      page: { create: { isPublished: overrides.released ?? true } },
    },
  })).id;
}

async function confirmedFollower(organisationId: string, label: string) {
  const email = address(label);
  return prisma.organisationFollower.create({ data: { organisationId, email, emailKey: emailKey(email), source: "organisation_page", confirmedAt: new Date() } });
}

/** The raw token of the newest queued confirmation to `to` (the only place it exists). */
async function queuedToken(to: string): Promise<string | null> {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: "follower-confirm" }, orderBy: { createdAt: "desc" } });
  const row = rows.find((message) => (message.payload as { to?: string }).to === to);
  return row ? (row.payload as { token: string }).token : null;
}

async function drain() {
  for (let pass = 0; pass < 30; pass += 1) {
    if ((await deliverOutboxBatchWithCount(50)).due === 0) return;
  }
  throw new Error("queue did not drain");
}

beforeAll(async () => {
  ids.orgA = (await prisma.organisation.create({ data: { name: `Riverside ${suffix}`, slug: slugs.a } })).id;
  ids.orgB = (await prisma.organisation.create({ data: { name: `Harbour ${suffix}`, slug: slugs.b } })).id;
  ids.owner = await createUser("owner");
  ids.admin = await createUser("admin");
  ids.member = await createUser("member");
  ids.adminB = await createUser("admin-b");
  ids.verified = await createUser("verified");
  ids.unverified = await createUser("unverified", false);
  ids.outsider = await createUser("outsider");
  await prisma.membership.createMany({
    data: [
      { userId: ids.owner, organisationId: ids.orgA, role: MembershipRole.OWNER },
      { userId: ids.admin, organisationId: ids.orgA, role: MembershipRole.ADMIN },
      { userId: ids.member, organisationId: ids.orgA, role: MembershipRole.MEMBER },
      { userId: ids.adminB, organisationId: ids.orgB, role: MembershipRole.ADMIN },
    ],
  });
});

beforeEach(async () => {
  identity.id = "";
  vi.clearAllMocks();
  mails.confirm.mockResolvedValue(undefined);
  mails.announce.mockResolvedValue(undefined);
  await prisma.organisationFollower.deleteMany({ where: { organisationId: { in: [ids.orgA, ids.orgB] } } });
  await prisma.emailPreference.deleteMany({ where: { organisationId: { in: [ids.orgA, ids.orgB] } } });
  await clearOutboxQueue();
});

afterAll(async () => {
  identity.id = "";
  await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: [ids.orgA, ids.orgB] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("a guest's follow request (double opt-in)", () => {
  it("follows nobody until the link is used, and stores only the token digest", async () => {
    const email = address("guest");
    const response = await followRoute(jsonRequest("/api/follow", { organisationSlug: slugs.a, email: ` ${email.toUpperCase()} `, source: "organisation_page" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, status: "confirmation_sent" });

    const row = await prisma.organisationFollower.findUniqueOrThrow({ where: { organisationId_email: { organisationId: ids.orgA, email } } });
    expect(row.confirmedAt).toBeNull();
    expect(row.userId).toBeNull();
    expect(row.emailKey).toBe(emailKey(email));
    expect(await countFollowers(ids.orgA)).toBe(0);
    const token = await queuedToken(email);
    expect(token).toBeTruthy();
    expect(row.confirmTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(token!);

    expect(await peekFollowConfirmation(token)).toEqual({ organisation: { name: `Riverside ${suffix}`, slug: slugs.a } });
    const confirmed = await confirmRoute(jsonRequest("/api/follow/confirm", { token }));
    expect(confirmed.status).toBe(200);
    const after = await prisma.organisationFollower.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.confirmedAt).not.toBeNull();
    expect(after.confirmTokenHash).toBeNull();
    expect(await countFollowers(ids.orgA)).toBe(1);
    // A link works once.
    expect((await confirmRoute(jsonRequest("/api/follow/confirm", { token }))).status).toBe(400);
  });

  it("answers every address the same way and sends no new email to a follower or a recent request", async () => {
    await confirmedFollower(ids.orgA, "already");
    const answers = await Promise.all(["already", "fresh"].map(async (label) => {
      const response = await followRoute(jsonRequest("/api/follow", { organisationSlug: slugs.a, email: address(label), source: "event_page" }));
      return [response.status, await response.json()];
    }));
    expect(answers[0]).toEqual(answers[1]);
    expect(await queuedToken(address("already"))).toBeNull();
    expect(await queuedToken(address("fresh"))).toBeTruthy();
    // A second request within ten minutes queues nothing new.
    await followRoute(jsonRequest("/api/follow", { organisationSlug: slugs.a, email: address("fresh"), source: "event_page" }));
    expect(await prisma.outboxMessage.count({ where: { kind: "follower-confirm" } })).toBe(1);
  });

  it("replaces an older link, drops its queued email and refuses it", async () => {
    const email = address("twice");
    await requestFollowByEmail({ organisationSlug: slugs.a, email, source: "organisation_page" });
    const first = await queuedToken(email);
    // Pretend the first email went out long ago, so a new request rotates the link.
    await prisma.organisationFollower.updateMany({ where: { email }, data: { confirmSentAt: new Date(Date.now() - 3_600_000) } });
    await requestFollowByEmail({ organisationSlug: slugs.a, email, source: "organisation_page" });
    const second = await queuedToken(email);
    expect(second).not.toBe(first);
    await drain();
    // Only the newest link is emailed; the replaced one is dropped at delivery.
    expect(mails.confirm).toHaveBeenCalledTimes(1);
    expect(mails.confirm.mock.calls[0]![0].confirmPath).toContain(second);
    expect(await prisma.outboxMessage.count({ where: { kind: "follower-confirm" } })).toBe(0);
    expect(await confirmFollowWithToken(first)).toEqual({ ok: false });
    expect((await confirmFollowWithToken(second)).ok).toBe(true);
  });

  it("refuses an expired, unknown or malformed link with one answer", async () => {
    const email = address("expired");
    await requestFollowByEmail({ organisationSlug: slugs.a, email, source: "organisation_page" });
    const token = await queuedToken(email);
    await prisma.organisationFollower.updateMany({ where: { email }, data: { confirmExpiresAt: new Date(Date.now() - 1000) } });
    const bodies = [];
    for (const value of [token, generateFollowToken().raw, "not-a-token", 12]) {
      const response = await confirmRoute(jsonRequest("/api/follow/confirm", { token: value }));
      expect(response.status).toBe(400);
      bodies.push(await response.json());
    }
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(await peekFollowConfirmation(token)).toBeNull();
  });

  it("refuses a cross-site request, a non-JSON body and an unknown organisation", async () => {
    expect((await followRoute(jsonRequest("/api/follow", { organisationSlug: slugs.a, email: address("x"), source: "organisation_page" }, { "sec-fetch-site": "cross-site" }))).status).toBe(403);
    expect((await followRoute(new Request("https://events.example.test/api/follow", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }))).status).toBe(415);
    expect((await followRoute(jsonRequest("/api/follow", { organisationSlug: `missing-${suffix}`, email: address("x"), source: "organisation_page" }))).status).toBe(404);
    expect((await followRoute(jsonRequest("/api/follow", { organisationSlug: slugs.a, email: "nope", source: "organisation_page" }))).status).toBe(400);
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgA } })).toBe(0);
  });

  it("removes unconfirmed requests once their link expires, never confirmed follows", async () => {
    await requestFollowByEmail({ organisationSlug: slugs.a, email: address("stale"), source: "organisation_page" });
    await prisma.organisationFollower.updateMany({ where: { email: address("stale") }, data: { confirmExpiresAt: new Date(Date.now() - 1000) } });
    await confirmedFollower(ids.orgA, "kept");
    await purgeExpiredOperationalData();
    expect(await prisma.organisationFollower.findMany({ where: { organisationId: ids.orgA }, select: { email: true } })).toEqual([{ email: address("kept") }]);
  });
});

describe("signed-in follows", () => {
  it("follows at once with a verified address, and unfollows idempotently", async () => {
    identity.id = ids.verified;
    expect(await followOrganisation({ organisationSlug: slugs.a, source: "organisation_page" })).toEqual({ ok: true, data: { status: "following" } });
    expect(await followOrganisation({ organisationSlug: slugs.a, source: "event_page" })).toEqual({ ok: true, data: { status: "following" } });
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgA } })).toBe(1);
    expect(await followStateForUser(ids.verified, ids.orgA)).toBe("following");
    expect(await followStateForUser(ids.verified, ids.orgB)).toBe("none");
    expect((await listFollowedOrganisations(ids.verified)).map((row) => row.slug)).toEqual([slugs.a]);
    expect(await unfollowOrganisation({ organisationSlug: slugs.a })).toEqual({ ok: true });
    expect(await unfollowOrganisation({ organisationSlug: slugs.a })).toEqual({ ok: true });
    expect(await followStateForUser(ids.verified, ids.orgA)).toBe("none");
  });

  it("emails an unverified account instead, without tying the row to it", async () => {
    identity.id = ids.unverified;
    expect(await followOrganisation({ organisationSlug: slugs.a, source: "registration" })).toEqual({ ok: true, data: { status: "confirmation_sent" } });
    const row = await prisma.organisationFollower.findFirstOrThrow({ where: { organisationId: ids.orgA } });
    expect(row).toMatchObject({ email: address("unverified"), userId: null, confirmedAt: null, source: "registration" });
    expect(await followStateForUser(ids.unverified, ids.orgA)).toBe("none");
  });

  it("finds a follow made before signing in with the verified address, and unfollow removes it", async () => {
    await confirmedFollower(ids.orgA, "verified");
    expect(await followStateForUser(ids.verified, ids.orgA)).toBe("following");
    identity.id = ids.verified;
    await unfollowOrganisation({ organisationSlug: slugs.a });
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgA } })).toBe(0);
  });

  it("never removes someone else's follow, nor a follow of another organisation", async () => {
    await confirmedFollower(ids.orgA, "someone");
    await confirmedFollower(ids.orgB, "verified");
    identity.id = ids.verified;
    await unfollowOrganisation({ organisationSlug: slugs.a });
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgA } })).toBe(1);
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgB } })).toBe(1);
  });

  it("refuses without a session", async () => {
    expect(await followOrganisation({ organisationSlug: slugs.a, source: "organisation_page" })).toEqual({ ok: false, error: "You must be signed in." });
  });
});

describe("unsubscribing and following again", () => {
  it("ends the follow when the address unsubscribes from the organisation's announcements, in that organisation only", async () => {
    await confirmedFollower(ids.orgA, "leaver");
    await confirmedFollower(ids.orgB, "leaver");
    await optOutOfEmail({ emailKey: emailKey(address("leaver")), organisationId: ids.orgA, eventId: null, category: "org_announcements" });
    expect(await prisma.organisationFollower.count({ where: { email: address("leaver") } })).toBe(1);
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgB, email: address("leaver") } })).toBe(1);
    // An event-messages opt-out leaves the follow alone.
    await optOutOfEmail({ emailKey: emailKey(address("leaver")), organisationId: ids.orgB, eventId: null, category: "event_messages" });
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgB } })).toBe(1);
  });

  it("says the one-click unsubscribe ended the follow, and resubscribing does not restore it", async () => {
    await confirmedFollower(ids.orgA, "clicker");
    const scope = { emailKey: emailKey(address("clicker")), organisationId: ids.orgA, eventId: null, category: "org_announcements" as const };
    expect(await unsubscribeWithToken(createUnsubscribeToken(scope))).toEqual({ ok: true, endedFollow: true });
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgA, email: address("clicker") } })).toBe(0);
    await resubscribeToEmail(scope);
    expect(await prisma.organisationFollower.count({ where: { organisationId: ids.orgA, email: address("clicker") } })).toBe(0);
    expect(await unsubscribeWithToken(createUnsubscribeToken({ ...scope, category: "event_messages" }))).toEqual({ ok: true, endedFollow: false });
  });

  it("removes the announcements opt-out when the person follows again", async () => {
    const key = emailKey(address("verified"));
    await prisma.emailPreference.create({ data: { emailKey: key, organisationId: ids.orgA, category: "org_announcements" } });
    identity.id = ids.verified;
    await followOrganisation({ organisationSlug: slugs.a, source: "organisation_page" });
    expect(await prisma.emailPreference.count({ where: { emailKey: key, organisationId: ids.orgA } })).toBe(0);
  });
});

describe("telling followers about an event", () => {
  it("is only for holders of followers.email in the event's organisation", async () => {
    const eventId = await createEvent(ids.orgA, `perm-${randomUUID().slice(0, 6)}`);
    await confirmedFollower(ids.orgA, "f1");
    for (const userId of [ids.member, ids.outsider, ids.adminB]) {
      identity.id = userId;
      expect(await announceEventToFollowers({ organisationSlug: slugs.a, eventId })).toEqual({ ok: false, error: "You do not have permission to email followers." });
    }
    // An admin of another organisation can't reach this event through their own slug either.
    identity.id = ids.adminB;
    expect(await announceEventToFollowers({ organisationSlug: slugs.b, eventId })).toEqual({ ok: false, error: "Event not found." });
    expect(await prisma.outboxMessage.count({ where: { kind: "follower-new-event" } })).toBe(0);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).followersNotifiedAt).toBeNull();
  });

  it.each([
    ["invite-only", { privacyType: EventPrivacyType.INVITE_ONLY }],
    ["hidden-link", { privacyType: EventPrivacyType.HIDDEN_LINK }],
    ["unlisted approval", { privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: false }],
    ["draft", { status: EventStatus.DRAFT, released: false }],
    ["hidden", { status: EventStatus.HIDDEN }],
  ] as const)("never notifies about a %s event", async (_label, overrides) => {
    const eventId = await createEvent(ids.orgA, `never-${randomUUID().slice(0, 6)}`, overrides);
    await confirmedFollower(ids.orgA, "f1");
    identity.id = ids.admin;
    const result = await announceEventToFollowers({ organisationSlug: slugs.a, eventId });
    expect(result.ok).toBe(false);
    expect(await prisma.outboxMessage.count({ where: { kind: "follower-new-event" } })).toBe(0);
  });

  it("keeps the event's one announcement when there is nobody to email", async () => {
    const eventId = await createEvent(ids.orgA, `empty-${randomUUID().slice(0, 6)}`);
    await requestFollowByEmail({ organisationSlug: slugs.a, email: address("pending"), source: "organisation_page" });
    identity.id = ids.admin;
    expect(await announceEventToFollowers({ organisationSlug: slugs.a, eventId })).toEqual({ ok: false, error: "This organisation has no followers to email yet." });
    expect((await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).followersNotifiedAt).toBeNull();
  });

  it("emails each confirmed follower of this organisation once, even when pressed many times at once", async () => {
    const eventId = await createEvent(ids.orgA, `once-${randomUUID().slice(0, 6)}`, { privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: true });
    await Promise.all(["f1", "f2", "f3"].map((label) => confirmedFollower(ids.orgA, label)));
    await confirmedFollower(ids.orgB, "other-org");
    await requestFollowByEmail({ organisationSlug: slugs.a, email: address("unconfirmed"), source: "organisation_page" });
    await prisma.outboxMessage.deleteMany({ where: { kind: "follower-confirm" } });

    identity.id = ids.admin;
    const results = await Promise.all(Array.from({ length: 6 }, () => announceEventToFollowers({ organisationSlug: slugs.a, eventId })));
    expect(results.filter((result) => result.ok)).toEqual([{ ok: true, data: { queued: 3 } }]);
    expect(results.filter((result) => !result.ok).map((result) => (result as { error: string }).error)).toEqual(Array(5).fill("Followers have already been told about this event."));

    const queued = await prisma.outboxMessage.findMany({ where: { kind: "follower-new-event" } });
    expect(queued.map((row) => (row.payload as { to: string }).to).sort()).toEqual(["f1", "f2", "f3"].map(address).sort());
    expect(queued.every((row) => row.organisationId === ids.orgA)).toBe(true);
    // The queue holds the address and the event only: no token, no names.
    expect(Object.keys(queued[0]!.payload as object).sort()).toEqual(["eventId", "to"]);
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.followersNotifiedCount).toBe(3);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "EVENT_FOLLOWERS_NOTIFIED", targetId: eventId } });
    expect(audit.metadata).toEqual({ recipientCount: 3 });
    expect(JSON.stringify(audit)).not.toContain("@example.test");
  });

  it("checks again at delivery: unfollowed, unsubscribed or the event made private means no email", async () => {
    const eventId = await createEvent(ids.orgA, `deliver-${randomUUID().slice(0, 6)}`);
    await Promise.all(["stays", "goes", "optout"].map((label) => confirmedFollower(ids.orgA, label)));
    identity.id = ids.owner;
    expect((await announceEventToFollowers({ organisationSlug: slugs.a, eventId })).ok).toBe(true);
    await prisma.organisationFollower.deleteMany({ where: { email: address("goes") } });
    await prisma.emailPreference.create({ data: { emailKey: emailKey(address("optout")), organisationId: ids.orgA, category: "org_announcements" } });
    await drain();
    expect(mails.announce).toHaveBeenCalledTimes(1);
    const sent = mails.announce.mock.calls[0]![0];
    expect(sent.to).toBe(address("stays"));
    expect(sent.eventPath.startsWith(`/${slugs.a}/deliver-`)).toBe(true);
    expect(sent.unsubscribe?.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

    const privateEvent = await createEvent(ids.orgA, `private-${randomUUID().slice(0, 6)}`);
    expect((await announceEventToFollowers({ organisationSlug: slugs.a, eventId: privateEvent })).ok).toBe(true);
    await prisma.event.update({ where: { id: privateEvent }, data: { privacyType: EventPrivacyType.INVITE_ONLY } });
    mails.announce.mockClear();
    await drain();
    expect(mails.announce).not.toHaveBeenCalled();
    expect(await prisma.outboxMessage.count({ where: { kind: "follower-new-event", status: { not: OutboxStatus.SENT } } })).toBe(0);
  });

  it("can be chosen in the publish step, and publishing alone emails nobody", async () => {
    const plain = await createEvent(ids.orgA, `pub-plain-${randomUUID().slice(0, 6)}`, { status: EventStatus.DRAFT, released: false });
    const chosen = await createEvent(ids.orgA, `pub-chosen-${randomUUID().slice(0, 6)}`, { status: EventStatus.DRAFT, released: false });
    await confirmedFollower(ids.orgA, "f1");
    identity.id = ids.admin;
    const plainSlug = (await prisma.event.findUniqueOrThrow({ where: { id: plain } })).slug;
    const chosenSlug = (await prisma.event.findUniqueOrThrow({ where: { id: chosen } })).slug;
    const queuedFor = (eventId: string) => prisma.outboxMessage.count({ where: { kind: "follower-new-event", payload: { path: ["eventId"], equals: eventId } } });
    expect(await publishEvent({ organisationSlug: slugs.a, eventSlug: plainSlug })).toEqual({ ok: true });
    expect(await queuedFor(plain)).toBe(0);
    expect(await publishEvent({ organisationSlug: slugs.a, eventSlug: chosenSlug, notifyFollowers: true })).toEqual({ ok: true, data: { followersQueued: 1 } });
    expect(await queuedFor(chosen)).toBe(1);
  });

  it("shows organisers counts only", async () => {
    await Promise.all(["g1", "g2"].map((label) => confirmedFollower(ids.orgA, label)));
    await prisma.organisationFollower.create({ data: { organisationId: ids.orgA, email: address("old"), source: "organisation_page", confirmedAt: new Date(Date.now() - 90 * 86_400_000) } });
    const growth = await loadFollowerGrowth(ids.orgA);
    expect(growth.total).toBe(3);
    expect(growth.last30Days).toBe(2);
    expect(growth.months).toHaveLength(12);
    expect(growth.months.reduce((sum, month) => sum + month.count, 0)).toBe(3);
    expect(JSON.stringify(growth)).not.toContain("@");
  });
});

describe("mobile API", () => {
  async function signIn(label: string) {
    const response = await login(jsonRequest("/api/mobile/v1/auth/login", { email: address(label), password: PASSWORD, deviceName: "Test phone", platform: "android" }), { params: Promise.resolve({}) });
    expect(response.status).toBe(200);
    return ((await response.json()).data as { accessToken: string }).accessToken;
  }
  const authed = (token: string, method = "GET") => new Request("https://events.example.test/api/mobile/v1/me/following", { method, headers: { authorization: `Bearer ${token}` } });

  it("follows, lists and unfollows for the bearer user only", async () => {
    const token = await signIn("verified");
    const followed = await mobileFollow(authed(token, "PUT"), { params: Promise.resolve({ orgSlug: slugs.a }) });
    expect(await followed.json()).toEqual({ ok: true, data: { status: "following" } });
    const list = await (await mobileFollowing(authed(token), { params: Promise.resolve({}) })).json();
    expect(list.data.organisations.map((row: { slug: string }) => row.slug)).toEqual([slugs.a]);
    expect(Object.keys(list.data.organisations[0]).sort()).toEqual(["followingSince", "logoUrl", "name", "slug"]);
    expect((await mobileFollow(authed(token, "PUT"), { params: Promise.resolve({ orgSlug: `missing-${suffix}` }) })).status).toBe(404);
    expect((await mobileUnfollow(authed(token, "DELETE"), { params: Promise.resolve({ orgSlug: slugs.a }) })).status).toBe(200);
    expect(await followStateForUser(ids.verified, ids.orgA)).toBe("none");
  });

  it("refuses without a bearer token", async () => {
    const response = await mobileFollow(new Request("https://events.example.test/x", { method: "PUT" }), { params: Promise.resolve({ orgSlug: slugs.a }) });
    expect(response.status).toBe(401);
  });
});

describe("personal data", () => {
  it("exports the account's follows and removes them on account deletion, including follows made with its address", async () => {
    const userId = await createUser(`leaving-${randomUUID().slice(0, 6)}`);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await prisma.organisationFollower.create({ data: { organisationId: ids.orgA, email: user.email!, userId, source: "organisation_page", confirmedAt: new Date() } });
    await prisma.organisationFollower.create({ data: { organisationId: ids.orgB, email: user.email!, source: "event_page", confirmedAt: new Date() } });
    await confirmedFollower(ids.orgA, "bystander");

    const exported = await loadPersonalExport(prisma, userId);
    expect(exported?.organisationFollows?.map((row) => row.organisation.name).sort()).toEqual([`Harbour ${suffix}`, `Riverside ${suffix}`]);
    expect(JSON.stringify(exported?.organisationFollows)).not.toMatch(/confirmTokenHash|emailKey/);

    await prisma.$transaction(async (tx) => {
      await deleteForUser(tx, { userId, email: user.email });
      await tx.user.delete({ where: { id: userId } });
    });
    expect(await prisma.organisationFollower.count({ where: { email: user.email! } })).toBe(0);
    expect(await prisma.organisationFollower.count({ where: { email: address("bystander") } })).toBe(1);
  });

  it("goes with its organisation", async () => {
    const org = await prisma.organisation.create({ data: { name: "Short-lived", slug: `follow-gone-${suffix}` } });
    await confirmedFollower(org.id, "gone");
    await prisma.organisation.delete({ where: { id: org.id } });
    expect(await prisma.organisationFollower.count({ where: { organisationId: org.id } })).toBe(0);
  });

  it("refuses rows the application never writes", async () => {
    await expect(prisma.organisationFollower.create({ data: { organisationId: ids.orgA, email: address("bad"), source: "api" } })).rejects.toThrow();
    await expect(prisma.organisationFollower.create({ data: { organisationId: ids.orgA, email: address("bad"), source: "organisation_page", confirmTokenHash: "raw-token" } })).rejects.toThrow();
    await expect(prisma.organisationFollower.create({ data: { organisationId: ids.orgA, email: address("bad"), source: "organisation_page", emailKey: "not-a-key" } })).rejects.toThrow();
  });
});
