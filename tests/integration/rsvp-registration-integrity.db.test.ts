import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RegistrationMode, RsvpStatus, SoloPolicy, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRegistrationRateLimit: async () => true }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitManualGuestRsvpCore, submitRsvpCore } from "@/lib/rsvpCore";
import { publicRsvpResult } from "@/lib/rsvpPublicResult";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { deleteRsvpForUser } from "@/lib/core/rsvpAdmin";
import { addCrewMemberAsOrganiser } from "@/lib/core/crew";
import { addTeamMemberByLeader, disbandTeam, removeTeamMember, resolveTeamByManageToken } from "@/lib/core/teams";
import { hashTeamManageToken } from "@/lib/teamToken";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { POST as rsvpPost } from "@/app/api/rsvp/route";

/*
 * Registration integrity (December 2026 audit, Y-23 to Y-26, Y-50):
 * - one person holds one registration per event, whether they come with an
 *   account or as a guest with the account's email;
 * - the signed-out guest form answers a new address, an address that is
 *   already registered and an account's address identically, emails the
 *   address, and never returns the ticket to the browser;
 * - a declined registration cannot be deleted by its holder and made again;
 * - newcomers queue behind the waitlist when a place frees without promotion;
 * - the public answer never carries the registration total.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `rsvp-integrity-${suffix}`;
let organisationId = "";
let organiserId = "";
const accountEmail = `integrity-account-${suffix}@example.test`;
let accountUserId = "";
const startedAt = new Date();

async function createEvent(input: { capacity?: number | null; privacyType?: EventPrivacyType; team?: boolean; showRegistrationCount?: boolean } = {}): Promise<Event> {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Integrity ${suffix}`,
      slug: `ev-${randomUUID().slice(0, 8)}`,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: input.privacyType ?? EventPrivacyType.PUBLIC,
      capacity: input.capacity ?? null,
      showRegistrationCount: input.showRegistrationCount ?? true,
      ...(input.team ? { registrationMode: RegistrationMode.TEAM, teamMaxSize: 4, soloPolicy: SoloPolicy.SOLO_ALLOWED } : {}),
      page: { create: { isPublished: true } },
    },
  });
}

const guestBody = (event: Event, email: string, name = "Integrity Guest") => ({ orgSlug, eventSlug: event.slug, guestEmail: email, name, answers: {} });
const guest = (event: Event, email: string, team?: Parameters<typeof submitRsvpCore>[1]["team"]) =>
  submitRsvpCore(guestBody(event, email), { userId: null, ...(team ? { team } : {}) });
const fresh = (label: string) => `integrity-${label}-${randomUUID().slice(0, 8)}@example.test`;

/** The answer the public form gets, through the real route. */
async function routeAnswer(event: Event, email: string) {
  const response = await rsvpPost(new Request("https://events.example.test/api/rsvp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(guestBody(event, email)),
  }));
  return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json() as unknown };
}

const outbox = (kind: string, to: string) => prisma.outboxMessage.findMany({ where: { kind, payload: { path: ["to"], equals: to } }, select: { payload: true } });

async function manageTokenFor(teamId: string) {
  const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
  const messages = await prisma.outboxMessage.findMany({ where: { kind: "team-created", payload: { path: ["teamId"], equals: teamId } } });
  const token = messages.map((m) => (m.payload as { manageToken?: string }).manageToken).find((raw) => raw && hashTeamManageToken(raw) === team.manageTokenHash);
  if (!token) throw new Error("no manage token");
  return token;
}

describe.sequential("registration integrity", () => {
  beforeAll(async () => {
    const organiser = await prisma.user.create({ data: { email: `integrity-owner-${suffix}@example.test`, name: "Integrity Owner", emailVerified: new Date() } });
    organiserId = organiser.id;
    accountUserId = (await prisma.user.create({ data: { email: accountEmail, name: "Account Holder", emailVerified: new Date() } })).id;
    organisationId = (await prisma.organisation.create({ data: { name: `Integrity ${suffix}`, slug: orgSlug } })).id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.OWNER } });
  });

  afterAll(async () => {
    await flushWebhookEmits();
    // Integration files run one at a time: every outbox row since the start is this file's.
    // A queued sign-in notice does not depend on the event, so it would otherwise stay sendable.
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
    await prisma.$disconnect();
  });

  describe("Y-23: the guest form answers every address the same way", () => {
    it("counts a mailbox's hour and day only for the emails really queued, whatever is repeated", async () => {
      const { mailboxKey } = await import("@/lib/mailboxKey");
      const { rateLimitSubject, recordRateLimitHit } = await import("@/lib/rateLimit");
      const event = await createEvent();
      const email = fresh("counted");
      const first = await routeAnswer(event, email);
      expect(first.status).toBe(200);
      // The same address five more times: one notice (registrationNotice, 15 minutes), then nothing.
      for (let repeat = 0; repeat < 5; repeat += 1) expect(await routeAnswer(event, email)).toEqual(first);
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
      const queued = (await outbox("rsvp-confirmation", email)).length;
      expect(queued).toBe(2);
      const subject = rateLimitSubject(mailboxKey(email));
      // Reading a count adds one to it.
      expect((await recordRateLimitHit("rsvpEmailHourly", subject))!.count - 1).toBe(queued);
      expect((await recordRateLimitHit("rsvpEmailDaily", subject))!.count - 1).toBe(queued);
      // A request the core refuses (an event that does not exist) queues nothing and counts nothing.
      const other = fresh("refused");
      expect((await rsvpPost(new Request("https://events.example.test/api/rsvp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...guestBody(event, other), eventSlug: "no-such-event" }) }))).status).toBe(400);
      expect((await recordRateLimitHit("rsvpEmailHourly", rateLimitSubject(mailboxKey(other))))!.count).toBe(1);
    });

    it("answers a repeated address exactly like a new one, makes no second registration and emails the existing ticket", async () => {
      const event = await createEvent();
      const email = fresh("repeat");
      const first = await routeAnswer(event, email);
      const original = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, guestEmail: email } });
      const again = await routeAnswer(event, email.toUpperCase());
      const newcomer = await routeAnswer(event, fresh("newcomer"));
      expect(first).toEqual({ status: 200, cacheControl: "no-store", body: { ok: true, data: { status: "CONFIRMED", ticketToken: null, teamId: null } } });
      expect(again).toEqual(first);
      expect(newcomer).toEqual(first);
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(2);
      const tickets = await outbox("rsvp-confirmation", email);
      expect(tickets).toHaveLength(2);
      expect(tickets.every((m) => (m.payload as { checkInToken?: string }).checkInToken === original.checkInToken)).toBe(true);
      // Repeating the form is no mailer: one resend per address and event every
      // 15 minutes, with the same answer.
      expect(await routeAnswer(event, email)).toEqual(first);
      expect(await routeAnswer(event, email)).toEqual(first);
      expect(await outbox("rsvp-confirmation", email)).toHaveLength(2);
    });

    it("does not register an account's address as a guest; the account gets a sign-in notice", async () => {
      const event = await createEvent();
      const answer = await routeAnswer(event, accountEmail);
      expect(answer).toEqual(await routeAnswer(event, fresh("control")));
      expect(await prisma.rSVP.count({ where: { eventId: event.id, guestEmail: accountEmail } })).toBe(0);
      const notices = await outbox("registration-sign-in", accountEmail);
      expect(notices.map((m) => m.payload)).toContainEqual({ to: accountEmail, eventTitle: event.title, eventPath: `/${orgSlug}/${event.slug}` });
      // A repeat within 15 minutes gets the same answer and no second notice.
      expect(await routeAnswer(event, accountEmail.toUpperCase())).toEqual(answer);
      expect((await outbox("registration-sign-in", accountEmail)).filter((m) => (m.payload as { eventPath?: string }).eventPath === `/${orgSlug}/${event.slug}`)).toHaveLength(1);
    });

    it("re-sends the account registration's ticket when the account is already registered", async () => {
      const event = await createEvent();
      const own = await submitRsvpCore({ orgSlug, eventSlug: event.slug, answers: {} }, { userId: accountUserId });
      if (!own.ok || !own.data?.ticketToken) throw new Error("account registration failed");
      const result = await guest(event, accountEmail);
      expect(result).toEqual({ ok: true, data: { status: RsvpStatus.CONFIRMED, ticketToken: null, teamId: null } });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
      const tickets = (await outbox("rsvp-confirmation", accountEmail)).filter((m) => (m.payload as { checkInToken?: string }).checkInToken === own.data!.ticketToken);
      expect(tickets).toHaveLength(2);
    });

    it("answers with the status a new registration would get, also when the existing one is waitlisted", async () => {
      const event = await createEvent({ capacity: 1 });
      const holder = fresh("holder");
      expect(await guest(event, holder)).toMatchObject({ ok: true, data: { status: RsvpStatus.CONFIRMED } });
      const waiter = fresh("waiter");
      expect(await guest(event, waiter)).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      // The holder asks again: a new registration would be waitlisted now, so that is the answer.
      const repeat = await guest(event, holder);
      expect(repeat).toEqual({ ok: true, data: { status: RsvpStatus.WAITLISTED, ticketToken: null, teamId: null } });
      expect(publicRsvpResult(repeat.ok ? repeat.data : undefined, { signedIn: false })).toEqual(publicRsvpResult({ status: RsvpStatus.WAITLISTED, ticketToken: "new-ticket", teamId: "team" }, { signedIn: false }));
    });
  });

  describe("Y-24: one person, one registration", () => {
    it("refuses a signed-in registration when the account's email already holds a crew ticket", async () => {
      const event = await createEvent({ capacity: 1 });
      const crewEmail = `integrity-crew-${suffix}@example.test`;
      expect(await addCrewMemberAsOrganiser({ organisationId, eventId: event.id, actorUserId: organiserId }, { name: "Crew Person", email: crewEmail })).toMatchObject({ ok: true });
      const user = await prisma.user.create({ data: { email: crewEmail, name: "Crew Person", emailVerified: new Date() } });
      const result = await submitRsvpCore({ orgSlug, eventSlug: event.slug, answers: {} }, { userId: user.id });
      expect(result).toEqual({ ok: false, error: "You have already RSVP’d for this event." });
      const rows = await prisma.rSVP.findMany({ where: { eventId: event.id }, select: { isCrew: true } });
      expect(rows).toEqual([{ isCrew: true }]);
    });

    it("refuses a signed-in registration when a guest registration with the account's email exists", async () => {
      const event = await createEvent();
      const email = `integrity-late-account-${suffix}@example.test`;
      expect(await guest(event, email)).toMatchObject({ ok: true });
      const user = await prisma.user.create({ data: { email, name: "Late Account", emailVerified: new Date() } });
      expect(await submitRsvpCore({ orgSlug, eventSlug: event.slug, answers: {} }, { userId: user.id })).toMatchObject({ ok: false });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    });

    it("keeps one person out of a second team: a leader's add and the public join link", async () => {
      const event = await createEvent({ team: true });
      const person = `integrity-double-${suffix}@example.test`;
      const personUser = await prisma.user.create({ data: { email: person, name: "Double Agent", emailVerified: new Date() } });
      expect(await submitRsvpCore({ orgSlug, eventSlug: event.slug, name: "Double Agent", answers: {} }, { userId: personUser.id, team: { mode: "create", name: `Account team ${suffix.slice(0, 6)}` } })).toMatchObject({ ok: true });
      const rival = await guest(event, fresh("rival"), { mode: "create", name: `Rival ${suffix.slice(0, 6)}` });
      if (!rival.ok || !rival.data?.teamId) throw new Error("rival team failed");
      const leader = await resolveTeamByManageToken(await manageTokenFor(rival.data.teamId));
      if (!leader) throw new Error("leader auth missing");
      // The leader adding the address (any case) adds nobody, and the answer doesn't say the address is registered.
      expect(await addTeamMemberByLeader(leader, { name: "Double Agent", email: person.toUpperCase() })).toEqual({ ok: true, data: { rsvpId: null, status: null } });
      // The join link used signed out with the address answers as new, but registers nobody.
      const team = await prisma.team.findUniqueOrThrow({ where: { id: rival.data.teamId } });
      expect(await guest(event, person, { mode: "join", joinToken: team.joinToken })).toMatchObject({ ok: true, data: { ticketToken: null } });
      const rows = await prisma.rSVP.findMany({ where: { eventId: event.id, OR: [{ userId: personUser.id }, { guestEmail: { equals: person, mode: "insensitive" } }] }, select: { teamId: true } });
      expect(rows).toHaveLength(1);
      expect(await prisma.rSVP.count({ where: { teamId: rival.data.teamId } })).toBe(1);
    });

    it("refuses an organiser's manual add of an address whose account is registered", async () => {
      const event = await createEvent();
      expect(await submitRsvpCore({ orgSlug, eventSlug: event.slug, answers: {} }, { userId: accountUserId })).toMatchObject({ ok: true });
      expect(await submitManualGuestRsvpCore({ organisationSlug: orgSlug, eventId: event.id, guestEmail: accountEmail.toUpperCase(), name: "Account Holder", answers: {} }, { organisationId }))
        .toEqual({ ok: false, error: "This email is already registered for this event." });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    });
  });

  describe("Y-25: a declined registration stays declined", () => {
    it("a declined guest cannot delete the decision with the ticket token and register again", async () => {
      const event = await createEvent({ capacity: 1 });
      await guest(event, fresh("holder"));
      const email = fresh("declined");
      const waiting = await guest(event, email);
      if (!waiting.ok || !waiting.data?.ticketToken) throw new Error("waitlist sign-up failed");
      expect(waiting.data.status).toBe(RsvpStatus.WAITLISTED);
      // What rejectRsvpForUser writes.
      await prisma.rSVP.update({ where: { checkInToken: waiting.data.ticketToken }, data: { status: RsvpStatus.REJECTED } });
      // The holder leaves, so a place is free.
      await prisma.rSVP.deleteMany({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } });

      const cancel = await cancelRsvpForUser(null, { checkInToken: waiting.data.ticketToken });
      expect(cancel).toEqual({ ok: false, error: "This registration was declined by the organiser, so it can't be cancelled here." });
      expect(await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: waiting.data.ticketToken } })).toMatchObject({ status: RsvpStatus.REJECTED });
      const again = await guest(event, email);
      expect(again).toMatchObject({ ok: true, data: { ticketToken: null } });
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBe(0);
    });
  });

  describe("Y-25: a declined team stays declined", () => {
    it("its leader can neither remove members nor disband it, and the leader's address cannot register again", async () => {
      const event = await createEvent({ team: true, privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      const leaderEmail = fresh("declined-leader");
      const created = await guest(event, leaderEmail, { mode: "create", name: `Declined ${suffix.slice(0, 6)}` });
      if (!created.ok || !created.data?.teamId) throw new Error("team creation failed");
      const teamId = created.data.teamId;
      const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
      expect(await guest(event, fresh("declined-member"), { mode: "join", joinToken: team.joinToken })).toMatchObject({ ok: true });
      // What the organiser's decline writes: the team and every member.
      await prisma.$transaction([
        prisma.team.update({ where: { id: teamId }, data: { status: RsvpStatus.REJECTED } }),
        prisma.rSVP.updateMany({ where: { teamId }, data: { status: RsvpStatus.REJECTED } }),
      ]);
      const leader = await resolveTeamByManageToken(await manageTokenFor(teamId));
      if (!leader) throw new Error("leader auth missing");
      const member = await prisma.rSVP.findFirstOrThrow({ where: { teamId, id: { not: team.leaderRsvpId ?? undefined } } });
      const declined = { ok: false, error: "The organisers declined this team, so it can't be changed." };
      expect(await removeTeamMember(leader, member.id)).toEqual(declined);
      expect(await disbandTeam(leader)).toEqual(declined);
      expect(await prisma.rSVP.count({ where: { teamId, status: RsvpStatus.REJECTED } })).toBe(2);
      // The leader's address is still registered (declined): a new sign-up makes nothing.
      expect(await guest(event, leaderEmail, { mode: "create", name: `Again ${suffix.slice(0, 6)}` })).toMatchObject({ ok: true, data: { ticketToken: null } });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(2);
      expect(await prisma.team.count({ where: { eventId: event.id } })).toBe(1);
    });
  });

  describe("Y-26: newcomers queue behind the waitlist", () => {
    it("but not once the organiser removes the limit", async () => {
      const event = await createEvent({ capacity: 1 });
      await guest(event, fresh("first"));
      expect(await guest(event, fresh("waiter"))).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      await prisma.event.update({ where: { id: event.id }, data: { capacity: null } });
      expect(await guest(event, fresh("unlimited"))).toMatchObject({ ok: true, data: { status: RsvpStatus.CONFIRMED } });
    });

    it("after a capacity raise", async () => {
      const event = await createEvent({ capacity: 1 });
      await guest(event, fresh("first"));
      expect(await guest(event, fresh("waiter"))).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      await prisma.event.update({ where: { id: event.id }, data: { capacity: 2 } });
      expect(await guest(event, fresh("late"))).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBe(1);
    });

    it("after an organiser removes a confirmed guest", async () => {
      const event = await createEvent({ capacity: 1 });
      const first = await guest(event, fresh("first"));
      if (!first.ok || !first.data?.ticketToken) throw new Error("first sign-up failed");
      expect(await guest(event, fresh("waiter"))).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      const firstRow = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: first.data.ticketToken } });
      expect(await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: firstRow.id })).toMatchObject({ ok: true });
      expect(await guest(event, fresh("late"))).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBe(0);
    });

    it("on a team event, a new team waits behind a waitlisted solo unit", async () => {
      const event = await createEvent({ capacity: 1, team: true });
      await guest(event, fresh("solo-first"), { mode: "solo" });
      expect(await guest(event, fresh("solo-waiter"), { mode: "solo" })).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
      await prisma.event.update({ where: { id: event.id }, data: { capacity: 2 } });
      expect(await guest(event, fresh("team-late"), { mode: "create", name: `Late ${suffix.slice(0, 6)}` })).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
    });

    it("an approval event still asks for approval", async () => {
      const event = await createEvent({ capacity: 1, privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      await prisma.rSVP.create({ data: { eventId: event.id, guestEmail: fresh("parked"), guestName: "Parked", attendeeKey: `guest:${fresh("parked")}`, status: RsvpStatus.WAITLISTED } });
      expect(await guest(event, fresh("asker"))).toMatchObject({ ok: true, data: { status: RsvpStatus.PENDING_APPROVAL } });
    });
  });

  describe("Y-50: the public answer never carries the registration total", () => {
    it("when the organiser hides counts", async () => {
      const event = await createEvent({ showRegistrationCount: false });
      await guest(event, fresh("count-a"));
      const answer = await routeAnswer(event, fresh("count-b"));
      expect(answer.status).toBe(200);
      expect((answer.body as { data: Record<string, unknown> }).data).not.toHaveProperty("count");
    });
  });
});
