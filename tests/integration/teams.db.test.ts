import { randomUUID } from "node:crypto";
import {
  EventPrivacyType,
  EventStatus,
  MembershipRole,
  RegistrationMode,
  RsvpStatus,
  SoloPolicy,
  TeamJoinRequestDirection,
  TeamJoinRequestStatus,
  type Event,
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { approveRsvpForUser } from "@/lib/core/rsvpLifecycle";
import { deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { countConfirmedUnits } from "@/lib/teamUnits";
import { MAX_CHECK_IN_LISTS } from "@/lib/checkInLists";
import { countConfirmedForEvent } from "@/lib/rsvpCapacity";
import { loadRsvpCounts } from "@/lib/dashboardHome";
import { lookupAttendeesForCheckInForUser } from "@/lib/core/checkin";
import { hashTeamManageToken, teamJoinPath } from "@/lib/teamToken";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import {
  addTeamMemberByLeader,
  countEventTeamsForOrganiser,
  createJoinRequest,
  disbandTeam,
  joinTeamWithExistingRsvp,
  listEventTeamsForOrganiser,
  ORGANISER_TEAMS_PAGE_SIZE,
  leaveTeam,
  listSeekerInvites,
  listSeekerRequests,
  listSeekersForLeader,
  listSeekersForSeeker,
  listTeamJoinRequestsForLeader,
  listTeamsLookingForMembers,
  loadJoinPageTeam,
  loadSeekerView,
  loadTeamPage,
  TEAM_MATCHING_PAGE_SIZE,
  type CursorPage,
  type TicketHolder,
  organiserDeleteTeam,
  organiserMoveMember,
  organiserRenameTeam,
  regenerateJoinToken,
  regenerateManageToken,
  removeTeamMember,
  renameTeam,
  resolveOrganiserEvent,
  resolveRsvpByTicketToken,
  resolveTeamByManageToken,
  respondToJoinRequest,
  setLookingForMembers,
  transferLeadership,
  transitionTeamStatus,
  type OrganiserEventContext,
  type TeamLeaderAuth,
} from "@/lib/core/teams";
import type { TeamRegistrationIntent } from "@/lib/validators";

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `teams-${suffix}`;
const otherOrgSlug = `teams-other-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let organiserId = "";
let otherOrganiserId = "";
let sequence = 0;

type EventOptions = {
  capacity?: number;
  privacyType?: EventPrivacyType;
  registrationMode?: RegistrationMode;
  teamMinSize?: number;
  teamMaxSize?: number;
  soloPolicy?: SoloPolicy;
  organisation?: string;
};

async function createEvent(options: EventOptions = {}) {
  const team = (options.registrationMode ?? RegistrationMode.TEAM) === RegistrationMode.TEAM;
  return prisma.event.create({ data: {
    organisationId: options.organisation ?? organisationId,
    title: `Teams ${suffix}`,
    slug: `teams-${suffix}-${randomUUID().slice(0, 8)}`,
    startDateTime: new Date("2035-01-01T10:00:00.000Z"),
    endDateTime: new Date("2035-01-02T10:00:00.000Z"),
    timezone: "UTC",
    status: EventStatus.PUBLISHED,
    privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
    capacity: options.capacity,
    registrationMode: options.registrationMode ?? RegistrationMode.TEAM,
    teamMinSize: team ? options.teamMinSize : undefined,
    teamMaxSize: team ? options.teamMaxSize ?? 4 : undefined,
    soloPolicy: options.soloPolicy ?? SoloPolicy.SOLO_ALLOWED,
    page: { create: { isPublished: true } },
  } });
}

function slugFor(event: Event) {
  return event.organisationId === otherOrganisationId ? otherOrgSlug : orgSlug;
}

async function register(event: Event, label: string, team?: TeamRegistrationIntent) {
  sequence += 1;
  const guestEmail = `${label}-${sequence}-${suffix}@example.test`;
  const result = await submitRsvpCore(
    { orgSlug: slugFor(event), eventSlug: event.slug, guestEmail, name: `${label} Person`, answers: {} },
    { userId: null, ...(team ? { team } : {}) },
  );
  return { result, guestEmail };
}

type Registered = { rsvpId: string; ticketToken: string; email: string; status: RsvpStatus; teamId: string | null };

async function registerOk(event: Event, label: string, team?: TeamRegistrationIntent): Promise<Registered> {
  const { result, guestEmail } = await register(event, label, team);
  if (!result.ok || !result.data) throw new Error(`registration failed: ${result.ok ? "no data" : result.error}`);
  const rsvp = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: result.data.ticketToken! } });
  return { rsvpId: rsvp.id, ticketToken: result.data.ticketToken!, email: guestEmail, status: rsvp.status, teamId: rsvp.teamId };
}

async function createTeam(event: Event, name: string) {
  const leader = await registerOk(event, "leader", { mode: "create", name });
  if (!leader.teamId) throw new Error("team was not created");
  const team = await prisma.team.findUniqueOrThrow({ where: { id: leader.teamId } });
  return { leader, team, manageToken: await currentManageToken(team.id) };
}

async function joinTeam(event: Event, teamId: string, label = "member") {
  const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
  return registerOk(event, label, { mode: "join", joinToken: team.joinToken });
}

/** The raw management token is only ever in the leader's outbox email; pick the one that is still valid. */
async function currentManageToken(teamId: string) {
  const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId }, select: { manageTokenHash: true } });
  const messages = await prisma.outboxMessage.findMany({
    where: { kind: "team-created", payload: { path: ["teamId"], equals: teamId } },
  });
  const token = messages
    .map((message) => (message.payload as { manageToken?: string }).manageToken)
    .find((raw) => raw && hashTeamManageToken(raw) === team.manageTokenHash);
  if (!token) throw new Error("no valid management token queued");
  return token;
}

async function leaderAuth(teamId: string): Promise<TeamLeaderAuth> {
  const auth = await resolveTeamByManageToken(await currentManageToken(teamId));
  if (!auth) throw new Error("management token did not resolve");
  return auth;
}

async function organiser(event: Event): Promise<OrganiserEventContext> {
  const ctx = await resolveOrganiserEvent(organiserId, orgSlug, event.id);
  if (!ctx) throw new Error("organiser context missing");
  return ctx;
}

async function statusOf(rsvpId: string) {
  return (await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvpId } })).status;
}

/**
 * docs/TEAMS.md invariants, checked after every mutation: each member's status
 * equals its team's status, the leader is a member, no team is empty or above
 * `teamMaxSize`, and confirmed units never exceed capacity.
 */
async function expectTeamInvariants(event: Event) {
  const current = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
  const teams = await prisma.team.findMany({
    where: { eventId: event.id },
    include: { members: { select: { id: true, status: true, eventId: true } } },
  });
  for (const team of teams) {
    expect(team.members.length, `team ${team.name} is empty`).toBeGreaterThan(0);
    for (const member of team.members) {
      expect(member.status, `member of ${team.name}`).toBe(team.status);
      expect(member.eventId).toBe(event.id);
    }
    if (current.teamMaxSize != null) expect(team.members.length).toBeLessThanOrEqual(current.teamMaxSize);
    expect(team.leaderRsvpId).not.toBeNull();
    expect(team.members.map((member) => member.id)).toContain(team.leaderRsvpId);
  }
  if (current.capacity != null) {
    const units = await prisma.$transaction((tx) => countConfirmedUnits(tx, event.id));
    expect(units).toBeLessThanOrEqual(current.capacity);
  }
}

/** Follow `nextCursor` to the end, checking every page's bound and total. */
async function walkPages<T extends { id: string }>(load: (cursor: string | null) => Promise<CursorPage<T> | null>) {
  const items: T[] = [];
  const totals = new Set<number>();
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page: CursorPage<T> | null = await load(cursor);
    if (!page) throw new Error("page refused");
    expect(page.items.length).toBeLessThanOrEqual(TEAM_MATCHING_PAGE_SIZE);
    if (page.nextCursor) expect(page.items.length).toBe(TEAM_MATCHING_PAGE_SIZE);
    totals.add(page.total);
    items.push(...page.items);
    cursor = page.nextCursor;
    pages += 1;
    if (pages > 50) throw new Error("paging did not end");
  } while (cursor);
  return { items, totals: [...totals], pages };
}

async function seekerHolder(ticketToken: string): Promise<TicketHolder> {
  const holder = await resolveRsvpByTicketToken(ticketToken, null);
  if (!holder) throw new Error("seeker did not resolve");
  return holder;
}

describe.sequential("team registration integration", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Teams ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Teams other ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    const [user, otherUser] = await Promise.all([
      prisma.user.create({ data: { name: "Team organiser", email: `organiser-${suffix}@example.test` } }),
      prisma.user.create({ data: { name: "Other organiser", email: `other-organiser-${suffix}@example.test` } }),
    ]);
    organiserId = user.id;
    otherOrganiserId = otherUser.id;
    await prisma.membership.createMany({ data: [
      { userId: organiserId, organisationId, role: MembershipRole.ADMIN },
      { userId: otherOrganiserId, organisationId: otherOrganisationId, role: MembershipRole.ADMIN },
    ] });
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (otherOrganisationId) await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [organiserId, otherOrganiserId].filter(Boolean) } } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("leaves INDIVIDUAL events unchanged", async () => {
    const event = await createEvent({ registrationMode: RegistrationMode.INDIVIDUAL, capacity: 1 });
    const first = await registerOk(event, "individual");
    const second = await registerOk(event, "individual");
    expect([first.status, second.status]).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED]);
    expect([first.teamId, second.teamId]).toEqual([null, null]);

    const { result } = await register(event, "individual", { mode: "create", name: "Not here" });
    expect(result).toEqual({ ok: false, error: "This event does not use team registration." });
    await expect(prisma.team.count({ where: { eventId: event.id } })).resolves.toBe(0);

    await expect(cancelRsvpForUser(null, { checkInToken: first.ticketToken })).resolves.toEqual({ ok: true, data: { cancelled: true } });
    await expect(statusOf(second.rsvpId)).resolves.toBe(RsvpStatus.CONFIRMED);
  });

  it("refuses solo registration on a TEAMS_ONLY event with TEAM_REQUIRED", async () => {
    const event = await createEvent({ soloPolicy: SoloPolicy.TEAMS_ONLY });
    const { result } = await register(event, "solo");
    expect(result).toMatchObject({ ok: false, code: "TEAM_REQUIRED" });
    await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
  });

  it("keeps team names unique per event, ignoring case and spacing", async () => {
    const event = await createEvent();
    await createTeam(event, "Pixel  Pirates");
    const { result } = await register(event, "dupe", { mode: "create", name: "pixel pirates" });
    expect(result).toEqual({ ok: false, error: "That team name is already taken for this event." });
    await expectTeamInvariants(event);
  });

  it("never oversells the last unit when teams are created concurrently", async () => {
    const event = await createEvent({ capacity: 2 });
    const solo = await registerOk(event, "solo");
    expect(solo.status).toBe(RsvpStatus.CONFIRMED);

    const results = await Promise.all(
      ["Alpha", "Bravo", "Charlie", "Delta"].map((name) => register(event, "racer", { mode: "create", name })),
    );
    expect(results.every(({ result }) => result.ok)).toBe(true);
    const statuses = results.map(({ result }) => (result.ok ? result.data!.status : null));
    expect(statuses.filter((status) => status === RsvpStatus.CONFIRMED)).toHaveLength(1);
    expect(statuses.filter((status) => status === RsvpStatus.WAITLISTED)).toHaveLength(3);
    await expect(prisma.$transaction((tx) => countConfirmedUnits(tx, event.id))).resolves.toBe(2);
    await expect(prisma.team.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).resolves.toBe(1);
    await expectTeamInvariants(event);
  });

  it("never exceeds teamMaxSize when people join concurrently", async () => {
    const event = await createEvent({ capacity: 10, teamMaxSize: 3 });
    const { team } = await createTeam(event, "Joiners");

    const results = await Promise.all(
      Array.from({ length: 5 }, () => register(event, "joiner", { mode: "join", joinToken: team.joinToken })),
    );
    expect(results.filter(({ result }) => result.ok)).toHaveLength(2);
    for (const { result } of results.filter(({ result }) => !result.ok)) {
      expect(result).toEqual({ ok: false, error: "This team is already full." });
    }
    await expect(prisma.rSVP.count({ where: { teamId: team.id } })).resolves.toBe(3);
    // Joining never consumes a unit.
    await expect(prisma.$transaction((tx) => countConfirmedUnits(tx, event.id))).resolves.toBe(1);
    await expectTeamInvariants(event);
  });

  it("approves a whole team atomically and refuses approval below the minimum size", async () => {
    const event = await createEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 5, teamMinSize: 3, teamMaxSize: 4 });
    const ctx = await organiser(event);
    const { leader, team } = await createTeam(event, "Approvers");
    expect(leader.status).toBe(RsvpStatus.PENDING_APPROVAL);

    const member = await joinTeam(event, team.id);
    expect(member.status).toBe(RsvpStatus.PENDING_APPROVAL);
    await expect(transitionTeamStatus(ctx, team.id, "approve")).resolves.toEqual({
      ok: false,
      error: "This team is incomplete (2 of at least 3 members), so it can't be approved yet.",
      code: "TEAM_INCOMPLETE",
    });
    await expectTeamInvariants(event);

    // Individual approval of a team member is refused.
    await expect(approveRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: member.rsvpId })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("belongs to a team"),
    });

    const third = await joinTeam(event, team.id);
    const before = new Date();
    const outcomes = await Promise.all([
      transitionTeamStatus(ctx, team.id, "approve"),
      transitionTeamStatus(ctx, team.id, "approve"),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({ ok: false });

    await expect(prisma.team.findUniqueOrThrow({ where: { id: team.id } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED });
    const members = await prisma.rSVP.findMany({ where: { teamId: team.id } });
    expect(members.map((rsvp) => rsvp.status)).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);
    await expectTeamInvariants(event);

    const messages = await prisma.outboxMessage.findMany({ where: { kind: "rsvp-status", createdAt: { gte: before } } });
    const forTeam = messages.filter((message) => (message.payload as { teamName?: string }).teamName === "Approvers");
    expect(forTeam.map((message) => (message.payload as { to: string }).to).sort()).toEqual(
      [leader.email, member.email, third.email].sort(),
    );
  });

  it("refuses joins and leader additions for a rejected team", async () => {
    const event = await createEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED });
    const ctx = await organiser(event);
    const { team } = await createTeam(event, "Declined");
    await joinTeam(event, team.id);
    const auth = await leaderAuth(team.id);

    await expect(transitionTeamStatus(ctx, team.id, "reject")).resolves.toEqual({ ok: true, data: { status: RsvpStatus.REJECTED } });
    await expectTeamInvariants(event);

    const { result } = await register(event, "late", { mode: "join", joinToken: team.joinToken });
    expect(result).toEqual({ ok: false, error: "This team can no longer be joined." });
    await expect(loadJoinPageTeam(event.id, team.joinToken)).resolves.toBeNull();
    await expect(addTeamMemberByLeader(auth, { name: "Added Later", email: `added-${suffix}@example.test` })).resolves.toEqual({
      ok: false,
      error: "This team can no longer take new members.",
    });
    await expect(prisma.rSVP.count({ where: { teamId: team.id } })).resolves.toBe(2);
    await expectTeamInvariants(event);
  });

  it("refuses rename, link resets, leadership transfer, matching, removal and disbanding for a declined team", async () => {
    const event = await createEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, soloPolicy: SoloPolicy.SOLO_WITH_MATCHING });
    const ctx = await organiser(event);
    const { team } = await createTeam(event, "Turned Down");
    const second = await joinTeam(event, team.id, "second");
    const third = await joinTeam(event, team.id, "third");
    const auth = await leaderAuth(team.id);
    await expect(transitionTeamStatus(ctx, team.id, "reject")).resolves.toEqual({ ok: true, data: { status: RsvpStatus.REJECTED } });
    const before = await prisma.team.findUniqueOrThrow({ where: { id: team.id } });

    const declined = { ok: false, error: "The organisers declined this team, so it can't be changed." };
    await expect(renameTeam(auth, { name: "Renamed Anyway" })).resolves.toEqual(declined);
    await expect(regenerateJoinToken(auth)).resolves.toEqual(declined);
    await expect(regenerateManageToken(auth)).resolves.toEqual(declined);
    await expect(transferLeadership(auth, second.rsvpId)).resolves.toEqual(declined);
    await expect(setLookingForMembers(auth, true)).resolves.toEqual(declined);
    const after = await prisma.team.findUniqueOrThrow({ where: { id: team.id } });
    expect({ name: after.name, joinToken: after.joinToken, manageTokenHash: after.manageTokenHash, leaderRsvpId: after.leaderRsvpId, lookingForMembers: after.lookingForMembers })
      .toEqual({ name: before.name, joinToken: before.joinToken, manageTokenHash: before.manageTokenHash, leaderRsvpId: before.leaderRsvpId, lookingForMembers: before.lookingForMembers });
    // The old management link still resolves: nothing was rotated.
    await expect(resolveTeamByManageToken(await currentManageToken(team.id))).resolves.not.toBeNull();
    await expectTeamInvariants(event);

    // Removing a member or disbanding would delete the declined rows and free
    // their keys to register again (audit Y-25): both are refused.
    await expect(removeTeamMember(auth, third.rsvpId)).resolves.toEqual(declined);
    await expect(disbandTeam(auth)).resolves.toEqual(declined);
    await expect(prisma.rSVP.count({ where: { teamId: team.id, status: RsvpStatus.REJECTED } })).resolves.toBe(3);
  });

  it("accepting a seeker frees their solo unit and promotes the oldest waitlisted unit", async () => {
    const event = await createEvent({ capacity: 2, soloPolicy: SoloPolicy.SOLO_WITH_MATCHING });
    const teamA = await createTeam(event, "Seekers welcome");
    const seeker = await registerOk(event, "seeker", { mode: "solo", seeker: { headline: "Backend dev", skills: ["Go"] } });
    expect([teamA.leader.status, seeker.status]).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);
    const waiting = await registerOk(event, "waiting");
    const teamB = await createTeam(event, "Waiting team");
    expect([waiting.status, teamB.leader.status]).toEqual([RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED]);

    const holder = await resolveRsvpByTicketToken(seeker.ticketToken, null);
    if (!holder) throw new Error("seeker did not resolve");
    const authA = await leaderAuth(teamA.team.id);
    const authB = await leaderAuth(teamB.team.id);

    // The seeker also asked to join team B; accepting A's invitation cancels that.
    await expect(setLookingForMembers(authB, true)).resolves.toEqual({ ok: true });
    const request = await createJoinRequest({ direction: "REQUEST", seeker: holder, teamId: teamB.team.id });
    if (!request.ok || !request.data) throw new Error("join request failed");

    const profile = await prisma.teamSeekerProfile.findUniqueOrThrow({ where: { rsvpId: seeker.rsvpId } });
    expect((await listSeekersForLeader(authA))?.items.map((item) => item.id)).toEqual([profile.id]);
    const invite = await createJoinRequest({ direction: "INVITE", leader: authA, seekerProfileId: profile.id });
    if (!invite.ok || !invite.data) throw new Error("invite failed");
    // Once invited, the seeker appears under the team's pending invitations instead.
    await expect(listSeekersForLeader(authA)).resolves.toEqual({ items: [], nextCursor: null, total: 0 });
    // Only the invited side may answer.
    await expect(respondToJoinRequest({ actor: { kind: "leader", auth: authA }, requestId: invite.data.requestId, accept: true })).resolves.toEqual({
      ok: false,
      error: "This request is no longer pending.",
    });

    await expect(respondToJoinRequest({ actor: { kind: "seeker", holder }, requestId: invite.data.requestId, accept: true })).resolves.toEqual({
      ok: true,
      data: { accepted: true },
    });

    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: seeker.rsvpId } })).resolves.toMatchObject({
      teamId: teamA.team.id,
      status: RsvpStatus.CONFIRMED,
    });
    await expect(prisma.teamSeekerProfile.findUniqueOrThrow({ where: { rsvpId: seeker.rsvpId } })).resolves.toMatchObject({ visible: false });
    await expect(prisma.teamJoinRequest.findUniqueOrThrow({ where: { id: request.data.requestId } })).resolves.toMatchObject({
      status: TeamJoinRequestStatus.CANCELLED,
    });
    // The solo waiter registered before team B, so they are the oldest waitlisted unit.
    await expect(statusOf(waiting.rsvpId)).resolves.toBe(RsvpStatus.CONFIRMED);
    await expect(prisma.team.findUniqueOrThrow({ where: { id: teamB.team.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });
    await expect(prisma.$transaction((tx) => countConfirmedUnits(tx, event.id))).resolves.toBe(2);
    await expectTeamInvariants(event);
  });

  it("refuses team ids from another event or organisation", async () => {
    const event = await createEvent({ capacity: 10 });
    const otherEvent = await createEvent({ capacity: 10 });
    const foreignEvent = await createEvent({ capacity: 10, organisation: otherOrganisationId });
    const ctx = await organiser(event);
    const local = await createTeam(event, "Home team");
    const elsewhere = await createTeam(otherEvent, "Other event team");
    const elsewhereMember = await joinTeam(otherEvent, elsewhere.team.id);
    const foreign = await createTeam(foreignEvent, "Foreign team");
    const solo = await registerOk(event, "solo");

    // Organiser access is resolved inside the organisation.
    await expect(resolveOrganiserEvent(organiserId, orgSlug, foreignEvent.id)).resolves.toBeNull();
    await expect(resolveOrganiserEvent(organiserId, otherOrgSlug, foreignEvent.id)).resolves.toBeNull();
    await expect(resolveOrganiserEvent(otherOrganiserId, orgSlug, event.id)).resolves.toBeNull();
    const forged: OrganiserEventContext = { ...ctx, eventId: foreignEvent.id };
    await expect(transitionTeamStatus(forged, foreign.team.id, "reject")).resolves.toEqual({ ok: false, error: "Event not found." });

    for (const teamId of [elsewhere.team.id, foreign.team.id]) {
      await expect(transitionTeamStatus(ctx, teamId, "reject")).resolves.toEqual({ ok: false, error: "Team not found." });
      await expect(organiserRenameTeam(ctx, teamId, "Stolen")).resolves.toEqual({ ok: false, error: "Team not found." });
      await expect(organiserDeleteTeam(ctx, teamId)).resolves.toEqual({ ok: false, error: "Team not found." });
      await expect(organiserMoveMember(ctx, { rsvpId: solo.rsvpId, targetTeamId: teamId })).resolves.toEqual({ ok: false, error: "Team not found." });
    }
    await expect(organiserMoveMember(ctx, { rsvpId: elsewhereMember.rsvpId, targetTeamId: local.team.id })).resolves.toEqual({
      ok: false,
      error: "RSVP not found.",
    });

    // A join token only works on its own event.
    const { result } = await register(event, "crosser", { mode: "join", joinToken: elsewhere.team.joinToken });
    expect(result).toEqual({ ok: false, error: "This team link is no longer valid. Ask your team leader for a new one." });
    await expect(loadJoinPageTeam(event.id, elsewhere.team.joinToken)).resolves.toBeNull();

    // Leader authority from one event cannot be pointed at a team elsewhere.
    const localAuth = await leaderAuth(local.team.id);
    const crossAuth: TeamLeaderAuth = { ...localAuth, teamId: elsewhere.team.id };
    await expect(renameTeam(crossAuth, { name: "Hijacked" })).resolves.toEqual({ ok: false, error: "Team not found." });
    await expect(removeTeamMember(localAuth, elsewhereMember.rsvpId)).resolves.toEqual({ ok: false, error: "Member not found." });

    await expect(prisma.team.findUniqueOrThrow({ where: { id: elsewhere.team.id } })).resolves.toMatchObject({ name: "Other event team", status: RsvpStatus.CONFIRMED });
    await expect(prisma.team.findUniqueOrThrow({ where: { id: foreign.team.id } })).resolves.toMatchObject({ name: "Foreign team", status: RsvpStatus.CONFIRMED });
    for (const checked of [event, otherEvent, foreignEvent]) await expectTeamInvariants(checked);
  });

  it("does not let one team's management token act on another team", async () => {
    const event = await createEvent({ capacity: 10 });
    const teamA = await createTeam(event, "Token A");
    const teamB = await createTeam(event, "Token B");
    const memberB = await joinTeam(event, teamB.team.id);

    const authA = await resolveTeamByManageToken(teamA.manageToken);
    expect(authA).toMatchObject({ kind: "token", teamId: teamA.team.id, eventId: event.id });
    const forged: TeamLeaderAuth = { ...authA!, teamId: teamB.team.id };

    await expect(renameTeam(forged, { name: "Taken over" })).resolves.toEqual({ ok: false, error: "Team not found." });
    await expect(removeTeamMember(forged, memberB.rsvpId)).resolves.toEqual({ ok: false, error: "Team not found." });
    await expect(removeTeamMember(authA!, memberB.rsvpId)).resolves.toEqual({ ok: false, error: "Member not found." });
    await expect(transferLeadership(authA!, memberB.rsvpId)).resolves.toEqual({ ok: false, error: "Member not found." });
    await expect(disbandTeam(forged)).resolves.toEqual({ ok: false, error: "Team not found." });
    await expect(regenerateManageToken(forged)).resolves.toEqual({ ok: false, error: "Team not found." });
    await expect(loadTeamPage(forged)).resolves.toBeNull();
    // The check-in token never grants team management.
    await expect(resolveTeamByManageToken(teamB.leader.ticketToken)).resolves.toBeNull();

    await expect(prisma.team.findUniqueOrThrow({ where: { id: teamB.team.id } })).resolves.toMatchObject({ name: "Token B" });
    await expect(prisma.rSVP.count({ where: { teamId: teamB.team.id } })).resolves.toBe(2);

    // Regenerating retires the old link immediately.
    const rotated = await regenerateManageToken(authA!);
    expect(rotated.ok).toBe(true);
    await expect(resolveTeamByManageToken(teamA.manageToken)).resolves.toBeNull();
    await expect(renameTeam(authA!, { name: "Stale" })).resolves.toEqual({ ok: false, error: "Team not found." });
    await expect(resolveTeamByManageToken(rotated.ok ? rotated.data!.manageToken : "")).resolves.toMatchObject({ teamId: teamA.team.id });
    // The new link is emailed to the leader, so losing the tab never strands the team.
    const leaderA = await prisma.rSVP.findUniqueOrThrow({ where: { id: teamA.team.leaderRsvpId! }, select: { guestEmail: true } });
    const resetMail = await prisma.outboxMessage.findMany({ where: { kind: "team-created", AND: [{ payload: { path: ["teamId"], equals: teamA.team.id } }, { payload: { path: ["reason"], equals: "reset" } }] } });
    expect(resetMail.map((message) => message.payload)).toEqual([
      { to: leaderA.guestEmail, teamId: teamA.team.id, manageToken: rotated.ok ? rotated.data!.manageToken : "", reason: "reset" },
    ]);
    await expectTeamInvariants(event);
  });

  it("passes leadership on when the leader cancels, and frees the unit when the last member leaves", async () => {
    const event = await createEvent({ capacity: 1 });
    const { leader, team, manageToken } = await createTeam(event, "Handover");
    const first = await joinTeam(event, team.id, "first");
    const second = await joinTeam(event, team.id, "second");
    const waiting = await registerOk(event, "waiting");
    expect(waiting.status).toBe(RsvpStatus.WAITLISTED);

    await expect(cancelRsvpForUser(null, { checkInToken: leader.ticketToken })).resolves.toEqual({ ok: true, data: { cancelled: true } });
    const afterLeader = await prisma.team.findUniqueOrThrow({ where: { id: team.id } });
    expect(afterLeader.leaderRsvpId).toBe(first.rsvpId);
    expect(afterLeader.manageTokenHash).not.toBe(team.manageTokenHash);
    await expect(resolveTeamByManageToken(manageToken)).resolves.toBeNull();
    const handover = await prisma.outboxMessage.findMany({ where: { kind: "team-created", payload: { path: ["teamId"], equals: team.id } } });
    expect(handover.map((message) => message.payload)).toContainEqual(expect.objectContaining({ to: first.email, reason: "leader" }));
    await expect(resolveTeamByManageToken(await currentManageToken(team.id))).resolves.toMatchObject({ teamId: team.id });
    // The team is still a confirmed unit, so nobody is promoted.
    await expect(statusOf(waiting.rsvpId)).resolves.toBe(RsvpStatus.WAITLISTED);
    await expectTeamInvariants(event);

    await expect(leaveTeam(null, second.ticketToken)).resolves.toEqual({ ok: true, data: { cancelled: true } });
    await expect(prisma.team.findUniqueOrThrow({ where: { id: team.id } })).resolves.toMatchObject({ leaderRsvpId: first.rsvpId });
    await expectTeamInvariants(event);

    await expect(leaveTeam(null, first.ticketToken)).resolves.toEqual({ ok: true, data: { cancelled: true } });
    await expect(prisma.team.findUnique({ where: { id: team.id } })).resolves.toBeNull();
    await expect(statusOf(waiting.rsvpId)).resolves.toBe(RsvpStatus.CONFIRMED);
    await expectTeamInvariants(event);
  });

  it("disbanding frees the unit and promotes the oldest waitlisted unit", async () => {
    const event = await createEvent({ capacity: 1 });
    const confirmed = await createTeam(event, "Disbanders");
    await joinTeam(event, confirmed.team.id);
    const waitingTeam = await createTeam(event, "First in line");
    const waitingMember = await joinTeam(event, waitingTeam.team.id);
    const waitingSolo = await registerOk(event, "later");
    expect([waitingTeam.leader.status, waitingMember.status, waitingSolo.status]).toEqual([
      RsvpStatus.WAITLISTED,
      RsvpStatus.WAITLISTED,
      RsvpStatus.WAITLISTED,
    ]);

    await expect(disbandTeam(await leaderAuth(confirmed.team.id))).resolves.toEqual({ ok: true, data: { cancelled: 2 } });
    await expect(prisma.team.findUnique({ where: { id: confirmed.team.id } })).resolves.toBeNull();
    await expect(prisma.rSVP.count({ where: { id: confirmed.leader.rsvpId } })).resolves.toBe(0);

    // The waitlisted team is older than the solo waiter: the whole team is promoted together.
    await expect(prisma.team.findUniqueOrThrow({ where: { id: waitingTeam.team.id } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED });
    await expect(statusOf(waitingMember.rsvpId)).resolves.toBe(RsvpStatus.CONFIRMED);
    await expect(statusOf(waitingSolo.rsvpId)).resolves.toBe(RsvpStatus.WAITLISTED);
    await expectTeamInvariants(event);
  });

  it("keeps member statuses equal to the team status through organiser moves, removals, and deletes", async () => {
    const event = await createEvent({ capacity: 2, teamMaxSize: 3 });
    const ctx = await organiser(event);
    const confirmed = await createTeam(event, "Confirmed crew");
    const solo = await registerOk(event, "solo");
    const waitlisted = await createTeam(event, "Waitlisted crew");
    const waitlistedMember = await joinTeam(event, waitlisted.team.id);
    expect([confirmed.leader.status, solo.status, waitlisted.leader.status]).toEqual([
      RsvpStatus.CONFIRMED,
      RsvpStatus.CONFIRMED,
      RsvpStatus.WAITLISTED,
    ]);

    // Moving the confirmed solo into a team frees their unit: the waitlisted team is promoted.
    await expect(organiserMoveMember(ctx, { rsvpId: solo.rsvpId, targetTeamId: confirmed.team.id })).resolves.toEqual({
      ok: true,
      data: { status: RsvpStatus.CONFIRMED },
    });
    await expect(prisma.team.findUniqueOrThrow({ where: { id: waitlisted.team.id } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED });
    await expectTeamInvariants(event);

    // Moving a member between teams rechecks the target size.
    await expect(organiserMoveMember(ctx, { rsvpId: waitlistedMember.rsvpId, targetTeamId: confirmed.team.id })).resolves.toEqual({
      ok: true,
      data: { status: RsvpStatus.CONFIRMED },
    });
    await expect(organiserMoveMember(ctx, { rsvpId: waitlisted.leader.rsvpId, targetTeamId: confirmed.team.id })).resolves.toEqual({
      ok: false,
      error: "That team is already full.",
    });
    await expectTeamInvariants(event);

    await expect(removeTeamMember(await leaderAuth(confirmed.team.id), solo.rsvpId)).resolves.toEqual({ ok: true });
    await expectTeamInvariants(event);

    const added = await addTeamMemberByLeader(await leaderAuth(waitlisted.team.id), { name: "Added Member", email: `added-member-${suffix}@example.test` });
    expect(added).toMatchObject({ ok: true, data: { status: RsvpStatus.CONFIRMED } });
    await expectTeamInvariants(event);

    const deleted = await organiserDeleteTeam(ctx, waitlisted.team.id);
    expect(deleted).toMatchObject({ ok: true, data: { removed: 2 } });
    await expect(prisma.team.findUnique({ where: { id: waitlisted.team.id } })).resolves.toBeNull();
    await expectTeamInvariants(event);

    await expect(organiserRenameTeam(ctx, confirmed.team.id, "Renamed crew")).resolves.toEqual({ ok: true, data: { name: "Renamed crew" } });
    await expectTeamInvariants(event);
  });

  it("restores a deleted team or member through the existing undo, only while a unit is free", async () => {
    const event = await createEvent({ capacity: 1 });
    const ctx = await organiser(event);
    const { leader, team } = await createTeam(event, "Undo crew");
    const member = await joinTeam(event, team.id);

    // A deleted member goes back into their team, taking its status.
    const memberUndo = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: member.rsvpId });
    if (!memberUndo.ok || !memberUndo.data) throw new Error("member delete failed");
    await expectTeamInvariants(event);
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: memberUndo.data.undoId })).resolves.toEqual({ ok: true });
    // Restore keeps the ticket (check-in token), not the row id.
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: member.ticketToken } })).resolves.toMatchObject({ teamId: team.id, status: RsvpStatus.CONFIRMED });
    await expectTeamInvariants(event);

    const deleted = await organiserDeleteTeam(ctx, team.id);
    if (!deleted.ok || !deleted.data) throw new Error("team delete failed");
    expect(deleted.data.removed).toBe(2);
    const other = await createTeam(event, "Took the unit");
    expect(other.leader.status).toBe(RsvpStatus.CONFIRMED);
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId })).resolves.toEqual({
      ok: false,
      error: "This team cannot be restored because the event is now at capacity.",
    });
    // Another organisation's admin cannot use the undo.
    await expect(restoreRsvpForUser(otherOrganiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId })).resolves.toMatchObject({ ok: false });

    await expect(organiserDeleteTeam(ctx, other.team.id)).resolves.toMatchObject({ ok: true });
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId })).resolves.toEqual({ ok: true });
    await expect(prisma.team.findUniqueOrThrow({ where: { id: team.id } })).resolves.toMatchObject({
      status: RsvpStatus.CONFIRMED,
      leaderRsvpId: leader.rsvpId,
    });
    await expect(prisma.rSVP.count({ where: { teamId: team.id } })).resolves.toBe(2);
    await expectTeamInvariants(event);
  });

  it("never lets a leader issue guest tickets on an invite-only event", async () => {
    const event = await createEvent({ capacity: 5 });
    const { team } = await createTeam(event, "Invite crew");
    await prisma.event.update({ where: { id: event.id }, data: { privacyType: EventPrivacyType.INVITE_ONLY } });
    const invitedEmail = `invited-${suffix}@example.test`;
    await prisma.eventInvite.create({ data: { eventId: event.id, email: invitedEmail } });
    const before = await prisma.outboxMessage.count({ where: { kind: "team-member-added" } });

    // Being on the invite list is not proof of owning the address.
    const added = await addTeamMemberByLeader(await leaderAuth(team.id), { name: "Claimed Name", email: invitedEmail });
    expect(added).toMatchObject({ ok: false });
    await expect(prisma.rSVP.count({ where: { eventId: event.id, guestEmail: invitedEmail } })).resolves.toBe(0);
    await expect(prisma.outboxMessage.count({ where: { kind: "team-member-added" } })).resolves.toBe(before);
    await expect(loadTeamPage(await leaderAuth(team.id))).resolves.toMatchObject({ event: { inviteOnly: true } });
  });

  it("does not release a checked-in person's unit by moving them into a team without a place", async () => {
    const event = await createEvent({ capacity: 2 });
    const ctx = await organiser(event);
    const solo = await registerOk(event, "solo");
    const confirmed = await createTeam(event, "Confirmed place");
    const waitlisted = await createTeam(event, "Waiting place");
    const nextSolo = await registerOk(event, "next");
    expect([solo.status, confirmed.leader.status, waitlisted.leader.status, nextSolo.status]).toEqual([
      RsvpStatus.CONFIRMED,
      RsvpStatus.CONFIRMED,
      RsvpStatus.WAITLISTED,
      RsvpStatus.WAITLISTED,
    ]);
    await prisma.rSVP.update({ where: { id: solo.rsvpId }, data: { checkedInAt: new Date() } });

    await expect(organiserMoveMember(ctx, { rsvpId: solo.rsvpId, targetTeamId: waitlisted.team.id })).resolves.toEqual({
      ok: false,
      error: "This person has already checked in, so they can only move to a confirmed team.",
    });
    await expect(statusOf(solo.rsvpId)).resolves.toBe(RsvpStatus.CONFIRMED);
    await expect(prisma.team.findUniqueOrThrow({ where: { id: waitlisted.team.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });
    await expectTeamInvariants(event);

    // Into a confirmed team they keep a place, so the move is allowed.
    await expect(organiserMoveMember(ctx, { rsvpId: solo.rsvpId, targetTeamId: confirmed.team.id })).resolves.toEqual({
      ok: true,
      data: { status: RsvpStatus.CONFIRMED },
    });
    await expectTeamInvariants(event);
  });

  it("can undo removing a team's only member by restoring the whole team", async () => {
    const event = await createEvent({ capacity: 3 });
    const { leader, team } = await createTeam(event, "Lone crew");
    const { scanCode } = await prisma.rSVP.findUniqueOrThrow({ where: { id: leader.rsvpId }, select: { scanCode: true } });

    const undo = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: leader.rsvpId });
    if (!undo.ok || !undo.data) throw new Error("delete failed");
    await expect(prisma.team.findUnique({ where: { id: team.id } })).resolves.toBeNull();
    await expectTeamInvariants(event);

    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: undo.data.undoId })).resolves.toEqual({ ok: true });
    await expect(prisma.team.findUniqueOrThrow({ where: { id: team.id } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED, leaderRsvpId: leader.rsvpId });
    // The restored member keeps their ticket link and the check-in code in a QR they already saved or printed.
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: leader.ticketToken } })).resolves.toMatchObject({ teamId: team.id, status: RsvpStatus.CONFIRMED, scanCode });
    await expectTeamInvariants(event);
  });

  it("enforces team settings and join-request rules in the database", async () => {
    const base = {
      organisationId,
      title: `Constraint ${suffix}`,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      timezone: "UTC",
    };
    const invalid = [
      { registrationMode: RegistrationMode.TEAM },
      { registrationMode: RegistrationMode.TEAM, teamMaxSize: 1 },
      { registrationMode: RegistrationMode.TEAM, teamMinSize: 0, teamMaxSize: 3 },
      { registrationMode: RegistrationMode.TEAM, teamMinSize: 4, teamMaxSize: 3 },
    ];
    for (const settings of invalid) {
      await expect(prisma.event.create({ data: { ...base, slug: `constraint-${randomUUID().slice(0, 8)}`, ...settings } })).rejects.toThrow();
    }

    const event = await createEvent({ soloPolicy: SoloPolicy.SOLO_WITH_MATCHING });
    const seeker = await registerOk(event, "seeker");
    await expect(prisma.teamSeekerProfile.create({
      data: { rsvpId: seeker.rsvpId, headline: "Too many skills", skills: Array.from({ length: 9 }, (_, i) => `skill ${i}`) },
    })).rejects.toThrow();

    const { team } = await createTeam(event, "Pending once");
    await prisma.teamJoinRequest.create({ data: { teamId: team.id, rsvpId: seeker.rsvpId, direction: "INVITE" } });
    await expect(prisma.teamJoinRequest.create({ data: { teamId: team.id, rsvpId: seeker.rsvpId, direction: "REQUEST" } })).rejects.toThrow();
    // A closed request does not block a new pending one.
    await prisma.teamJoinRequest.updateMany({ where: { teamId: team.id, rsvpId: seeker.rsvpId }, data: { status: TeamJoinRequestStatus.DECLINED } });
    await expect(prisma.teamJoinRequest.create({ data: { teamId: team.id, rsvpId: seeker.rsvpId, direction: "REQUEST" } })).resolves.toMatchObject({
      status: TeamJoinRequestStatus.PENDING,
    });
  });
  it("moves a solo registration into a team with its join link, freeing and promoting the solo unit", async () => {
    const event = await createEvent({ capacity: 2, soloPolicy: SoloPolicy.SOLO_WITH_MATCHING });
    const { team } = await createTeam(event, "Link joiners");
    const solo = await registerOk(event, "solo", { mode: "solo", seeker: { headline: "Designer", skills: ["Figma"] } });
    const waiting = await registerOk(event, "waiting");
    const waitingTeam = await createTeam(event, "Later team");
    expect([solo.status, waiting.status, waitingTeam.leader.status]).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED]);

    // A pending request to another team is cancelled by the move.
    const holder = await resolveRsvpByTicketToken(solo.ticketToken, null);
    if (!holder) throw new Error("solo did not resolve");
    await expect(setLookingForMembers(await leaderAuth(waitingTeam.team.id), true)).resolves.toEqual({ ok: true });
    const request = await createJoinRequest({ direction: "REQUEST", seeker: holder, teamId: waitingTeam.team.id });
    if (!request.ok || !request.data) throw new Error("join request failed");

    const link = `https://yuyu.example${teamJoinPath(orgSlug, event.slug, team.joinToken)}`;
    await expect(joinTeamWithExistingRsvp(holder, link)).resolves.toEqual({
      ok: true,
      data: { status: RsvpStatus.CONFIRMED, teamName: "Link joiners" },
    });
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: solo.rsvpId } })).resolves.toMatchObject({
      teamId: team.id,
      status: RsvpStatus.CONFIRMED,
      checkInToken: solo.ticketToken,
    });
    await expect(prisma.teamSeekerProfile.findUniqueOrThrow({ where: { rsvpId: solo.rsvpId } })).resolves.toMatchObject({ visible: false });
    await expect(prisma.teamJoinRequest.findUniqueOrThrow({ where: { id: request.data.requestId } })).resolves.toMatchObject({
      status: TeamJoinRequestStatus.CANCELLED,
    });
    // The solo waiter is the oldest waitlisted unit, so it takes the freed place.
    await expect(statusOf(waiting.rsvpId)).resolves.toBe(RsvpStatus.CONFIRMED);
    await expect(prisma.team.findUniqueOrThrow({ where: { id: waitingTeam.team.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });

    // Joining again, or another team, is refused.
    const moved = await resolveRsvpByTicketToken(solo.ticketToken, null);
    if (!moved) throw new Error("moved did not resolve");
    await expect(joinTeamWithExistingRsvp(moved, team.joinToken)).resolves.toEqual({ ok: false, error: "You're already in this team." });
    await expect(joinTeamWithExistingRsvp(moved, waitingTeam.team.joinToken)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/already in a team/) });
    await expectTeamInvariants(event);
  });

  it("refuses join links from another event, full teams, and checked-in moves into a team without a place", async () => {
    const event = await createEvent({ capacity: 2, teamMaxSize: 2 });
    const otherEvent = await createEvent({ capacity: 5 });
    const foreignEvent = await createEvent({ capacity: 5, organisation: otherOrganisationId });
    const { team: full } = await createTeam(event, "Full pair");
    await joinTeam(event, full.id);
    const solo = await registerOk(event, "solo");
    const { team: waitingTeam } = await createTeam(event, "No place yet");
    const { team: otherTeam } = await createTeam(otherEvent, "Elsewhere");
    const { team: foreignTeam } = await createTeam(foreignEvent, "Foreign");
    const holder = await resolveRsvpByTicketToken(solo.ticketToken, null);
    if (!holder) throw new Error("solo did not resolve");

    for (const token of [otherTeam.joinToken, foreignTeam.joinToken]) {
      await expect(joinTeamWithExistingRsvp(holder, token)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/no longer valid/) });
    }
    await expect(joinTeamWithExistingRsvp(holder, `https://yuyu.example/team/${full.joinToken}`)).resolves.toMatchObject({ ok: false });
    await expect(joinTeamWithExistingRsvp(holder, full.joinToken)).resolves.toEqual({ ok: false, error: "This team is already full." });

    await prisma.rSVP.update({ where: { id: solo.rsvpId }, data: { checkedInAt: new Date() } });
    await expect(joinTeamWithExistingRsvp(holder, waitingTeam.joinToken)).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/already checked in/),
    });
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: solo.rsvpId } })).resolves.toMatchObject({ teamId: null, status: RsvpStatus.CONFIRMED });
    // A holder from another event can't use this event's links either.
    const outsider = await registerOk(otherEvent, "outsider");
    const outsiderHolder = await resolveRsvpByTicketToken(outsider.ticketToken, null);
    if (!outsiderHolder) throw new Error("outsider did not resolve");
    await expect(joinTeamWithExistingRsvp(outsiderHolder, waitingTeam.joinToken)).resolves.toMatchObject({ ok: false });
    // A withdrawn event page resolves no join link, like the join page's 404.
    await prisma.rSVP.update({ where: { id: solo.rsvpId }, data: { checkedInAt: null } });
    await prisma.eventPage.update({ where: { eventId: event.id }, data: { isPublished: false } });
    await expect(joinTeamWithExistingRsvp(holder, waitingTeam.joinToken)).resolves.toEqual({
      ok: false,
      error: "This event is no longer taking team changes.",
    });
    await prisma.eventPage.update({ where: { eventId: event.id }, data: { isPublished: true } });
    await expectTeamInvariants(event);
    await expectTeamInvariants(otherEvent);
  });

  it("pages and searches the organiser Teams view within one event", async () => {
    const event = await createEvent({ teamMinSize: 2, teamMaxSize: 4 });
    const otherEvent = await createEvent();
    const ctx = await organiser(event);
    const total = ORGANISER_TEAMS_PAGE_SIZE + 3;
    for (let i = 0; i < total; i += 1) await createTeam(event, `Squad ${String(i).padStart(3, "0")}${i === 7 ? " 100%_off" : ""}`);
    const { team: grown } = await createTeam(event, "Grown ups");
    const member = await joinTeam(event, grown.id, "Zebedee");
    await createTeam(otherEvent, "Squad elsewhere");

    const first = await listEventTeamsForOrganiser(ctx);
    expect(first.teams).toHaveLength(ORGANISER_TEAMS_PAGE_SIZE);
    expect(first.nextCursor).not.toBeNull();
    const second = await listEventTeamsForOrganiser(ctx, { cursor: first.nextCursor });
    expect(second.nextCursor).toBeNull();
    const all = [...first.teams, ...second.teams];
    expect(all).toHaveLength(total + 1);
    expect(new Set(all.map((team) => team.id)).size).toBe(total + 1);
    expect(all.every((team) => team.name !== "Squad elsewhere")).toBe(true);

    // Team names (wildcards literal) and member names/emails, in this event only.
    await expect(listEventTeamsForOrganiser(ctx, { query: "squad 00" })).resolves.toMatchObject({ nextCursor: null });
    expect((await listEventTeamsForOrganiser(ctx, { query: "squad 00" })).teams).toHaveLength(10);
    expect((await listEventTeamsForOrganiser(ctx, { query: "100%_" })).teams.map((team) => team.name)).toEqual(["Squad 007 100%_off"]);
    expect((await listEventTeamsForOrganiser(ctx, { query: "%" })).teams.map((team) => team.name)).toEqual(["Squad 007 100%_off"]);
    expect((await listEventTeamsForOrganiser(ctx, { query: member.email.toUpperCase() })).teams.map((team) => team.id)).toEqual([grown.id]);
    expect((await listEventTeamsForOrganiser(ctx, { query: "elsewhere" })).teams).toEqual([]);

    // Filters and their counts.
    const incomplete = await listEventTeamsForOrganiser(ctx, { filter: "incomplete" });
    expect(incomplete.teams).toHaveLength(ORGANISER_TEAMS_PAGE_SIZE);
    expect(incomplete.teams.every((team) => team.incomplete)).toBe(true);
    await expect(countEventTeamsForOrganiser(ctx)).resolves.toMatchObject({ all: total + 1, going: total + 1, incomplete: total, approve: 0 });
    await expect(listEventTeamsForOrganiser(ctx, { filter: "approve" })).resolves.toEqual({ teams: [], nextCursor: null });

    // Another organisation's admin gets nothing for this event.
    await expect(resolveOrganiserEvent(otherOrganiserId, orgSlug, event.id)).resolves.toBeNull();
    const foreignCtx = { ...ctx, organisationId: otherOrganisationId };
    await expect(listEventTeamsForOrganiser(foreignCtx)).resolves.toEqual({ teams: [], nextCursor: null });
  });

  it("finds members by team name at the check-in desk, within the event", async () => {
    const event = await createEvent({ capacity: 10 });
    const otherEvent = await createEvent({ capacity: 10 });
    const { leader } = await createTeam(event, "Quokka Coders");
    const member = await joinTeam(event, (await prisma.rSVP.findUniqueOrThrow({ where: { id: leader.rsvpId } })).teamId!);
    await createTeam(otherEvent, "Quokka Elsewhere");

    const result = await lookupAttendeesForCheckInForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, query: "quokka" });
    if (!result.ok || !result.data) throw new Error(result.ok ? "no rows" : result.error);
    expect(result.data.rows.map((row) => row.rsvpId).sort()).toEqual([leader.rsvpId, member.rsvpId].sort());
    expect(result.data.rows.every((row) => row.teamName === "Quokka Coders")).toBe(true);
  });

  it("sends per-member registration webhooks for whole-team changes, deletes, disbanding and undo", async () => {
    // Endpoints are read straight from the database; nothing is delivered here.
    await prisma.webhookEndpoint.create({
      data: {
        organisationId,
        url: "https://hooks.example.test/teams",
        eventTypes: ["registration.created", "registration.status_changed"],
        secretEncrypted: "v1.placeholder.placeholder.placeholder",
      },
    });
    const since = new Date();
    async function statusChanges(rsvpIds: string[]) {
      await flushWebhookEmits();
      const rows = await prisma.webhookDelivery.findMany({
        where: { organisationId, eventType: "registration.status_changed", createdAt: { gte: since } },
        orderBy: { createdAt: "asc" },
      });
      return rows
        .map((row) => (row.payload as { data: { registration: { id: string; status: string }; previousStatus: string | null } }).data)
        .filter((data) => rsvpIds.includes(data.registration.id))
        .map((data) => ({ id: data.registration.id, status: data.registration.status, previousStatus: data.previousStatus }));
    }
    const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));

    // Approval-required event: approving a team sends one change per member.
    const approval = await createEvent({ capacity: 5, privacyType: EventPrivacyType.APPROVAL_REQUIRED });
    const pending = await createTeam(approval, "Hook approvers");
    const pendingMember = await joinTeam(approval, pending.team.id);
    await expect(transitionTeamStatus(await organiser(approval), pending.team.id, "approve")).resolves.toMatchObject({ ok: true });
    expect(byId(await statusChanges([pending.leader.rsvpId, pendingMember.rsvpId]))).toEqual(byId([
      { id: pending.leader.rsvpId, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.PENDING_APPROVAL },
      { id: pendingMember.rsvpId, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.PENDING_APPROVAL },
    ]));

    // One unit: team A is confirmed, team B waits.
    const event = await createEvent({ capacity: 1 });
    const ctx = await organiser(event);
    const a = await createTeam(event, "Hook alpha");
    const added = await addTeamMemberByLeader(await leaderAuth(a.team.id), { name: "Added Person", email: `hook-added-${suffix}@example.test` });
    if (!added.ok || !added.data) throw new Error("leader add failed");
    const b = await createTeam(event, "Hook bravo");
    const bMember = await joinTeam(event, b.team.id);
    expect(b.leader.status).toBe(RsvpStatus.WAITLISTED);
    await flushWebhookEmits();
    const created = await prisma.webhookDelivery.findMany({ where: { organisationId, eventType: "registration.created", createdAt: { gte: since } } });
    expect(created.some((row) => (row.payload as { data: { registration: { id: string } } }).data.registration.id === added.data!.rsvpId)).toBe(true);

    // Deleting team A removes its members and promotes team B as a whole.
    const deleted = await organiserDeleteTeam(ctx, a.team.id);
    if (!deleted.ok || !deleted.data) throw new Error("team delete failed");
    expect(byId(await statusChanges([a.leader.rsvpId, added.data.rsvpId]))).toEqual(byId([
      { id: a.leader.rsvpId, status: "REMOVED", previousStatus: RsvpStatus.CONFIRMED },
      { id: added.data.rsvpId, status: "REMOVED", previousStatus: RsvpStatus.CONFIRMED },
    ]));
    expect(byId(await statusChanges([b.leader.rsvpId, bMember.rsvpId]))).toEqual(byId([
      { id: b.leader.rsvpId, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.WAITLISTED },
      { id: bMember.rsvpId, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.WAITLISTED },
    ]));

    // Disbanding team B cancels both registrations.
    await expect(disbandTeam(await leaderAuth(b.team.id))).resolves.toMatchObject({ ok: true });
    const bChanges = await statusChanges([b.leader.rsvpId, bMember.rsvpId]);
    expect(byId(bChanges.filter((change) => change.status === "CANCELLED"))).toEqual(byId([
      { id: b.leader.rsvpId, status: "CANCELLED", previousStatus: RsvpStatus.CONFIRMED },
      { id: bMember.rsvpId, status: "CANCELLED", previousStatus: RsvpStatus.CONFIRMED },
    ]));

    // Undoing team A's deletion restores both members, previously REMOVED.
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId })).resolves.toEqual({ ok: true });
    const aChanges = await statusChanges([a.leader.rsvpId, added.data.rsvpId]);
    expect(byId(aChanges.filter((change) => change.previousStatus === "REMOVED"))).toEqual(byId([
      { id: a.leader.rsvpId, status: RsvpStatus.CONFIRMED, previousStatus: "REMOVED" },
      { id: added.data.rsvpId, status: RsvpStatus.CONFIRMED, previousStatus: "REMOVED" },
    ]));

    // Payloads stay minimal: no team name, emails or tokens.
    const payloads = JSON.stringify((await prisma.webhookDelivery.findMany({ where: { organisationId, createdAt: { gte: since } } })).map((row) => row.payload));
    expect(payloads).not.toContain("Hook alpha");
    expect(payloads).not.toContain("@example.test");
    expect(payloads).not.toContain(a.leader.ticketToken);
    await prisma.webhookEndpoint.deleteMany({ where: { organisationId } });
  });

  it("restores a team member checked in to more lists than the organiser's own cap", async () => {
    const event = await createEvent({ capacity: 5 });
    const ctx = await organiser(event);
    const { leader, team } = await createTeam(event, "Busy crew");
    const listCount = MAX_CHECK_IN_LISTS + 5;
    await prisma.checkInList.createMany({ data: Array.from({ length: listCount }, (_, index) => ({ eventId: event.id, name: `Room ${index}`, sortOrder: index })) });
    const lists = await prisma.checkInList.findMany({ where: { eventId: event.id }, select: { id: true } });
    const at = new Date("2035-01-01T11:00:00.000Z");
    await prisma.checkInListRecord.createMany({ data: lists.map((list) => ({ listId: list.id, rsvpId: leader.rsvpId, source: "venue-station", checkedInAt: at })) });

    const deleted = await organiserDeleteTeam(ctx, team.id);
    if (!deleted.ok || !deleted.data) throw new Error("team delete failed");
    await expect(prisma.checkInListRecord.count({ where: { list: { eventId: event.id } } })).resolves.toBe(0);
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId })).resolves.toEqual({ ok: true });
    await expect(prisma.checkInListRecord.count({ where: { list: { eventId: event.id } } })).resolves.toBe(listCount);
    await expectTeamInvariants(event);
  });

  it("restores members' custom check-in list records when a team deletion is undone", async () => {
    const event = await createEvent({ capacity: 5 });
    const ctx = await organiser(event);
    const { leader, team } = await createTeam(event, "Listed crew");
    const member = await joinTeam(event, team.id);
    const swag = await prisma.checkInList.create({ data: { eventId: event.id, name: "Swag" } });
    const dinner = await prisma.checkInList.create({ data: { eventId: event.id, name: "Dinner", sortOrder: 1 } });
    const at = new Date("2035-01-01T11:00:00.000Z");
    await prisma.checkInListRecord.createMany({ data: [
      { listId: swag.id, rsvpId: leader.rsvpId, source: "online", checkedInAt: at },
      { listId: swag.id, rsvpId: member.rsvpId, source: "mobile-scan", checkedInAt: at },
      { listId: dinner.id, rsvpId: member.rsvpId, source: "online", checkedInAt: at },
    ] });

    const deleted = await organiserDeleteTeam(ctx, team.id);
    if (!deleted.ok || !deleted.data) throw new Error("team delete failed");
    await expect(prisma.checkInListRecord.count({ where: { listId: { in: [swag.id, dinner.id] } } })).resolves.toBe(0);
    // A list removed meanwhile is not recreated; the others come back as they were.
    await prisma.checkInList.delete({ where: { id: dinner.id } });
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId })).resolves.toEqual({ ok: true });
    const restored = await prisma.checkInListRecord.findMany({ where: { listId: swag.id }, orderBy: { source: "asc" } });
    expect(restored.map((record) => ({ rsvpId: record.rsvpId, source: record.source, checkedInAt: record.checkedInAt.toISOString() }))).toEqual([
      { rsvpId: member.rsvpId, source: "mobile-scan", checkedInAt: at.toISOString() },
      { rsvpId: leader.rsvpId, source: "online", checkedInAt: at.toISOString() },
    ]);
    await expectTeamInvariants(event);

    // Removing a team's last member (whole-team undo snapshot) keeps them too.
    const solo = await createTeam(event, "Listed solo");
    await prisma.checkInListRecord.create({ data: { listId: swag.id, rsvpId: solo.leader.rsvpId, source: "mobile-manual", checkedInAt: at } });
    const undo = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: solo.leader.rsvpId });
    if (!undo.ok || !undo.data) throw new Error("delete failed");
    await expect(prisma.team.findUnique({ where: { id: solo.team.id } })).resolves.toBeNull();
    await expect(restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: undo.data.undoId })).resolves.toEqual({ ok: true });
    await expect(prisma.checkInListRecord.findMany({ where: { rsvpId: solo.leader.rsvpId }, select: { listId: true, source: true } })).resolves.toEqual([
      { listId: swag.id, source: "mobile-manual" },
    ]);
  });

  it("pages the leader's seeker list by keyset, with search, scoping and a separate total", { timeout: 120_000 }, async () => {
    const event = await createEvent({ soloPolicy: SoloPolicy.SOLO_WITH_MATCHING, teamMaxSize: 4 });
    const other = await createEvent({ soloPolicy: SoloPolicy.SOLO_WITH_MATCHING, teamMaxSize: 4 });
    const { team } = await createTeam(event, "Paging leaders");
    const auth = await leaderAuth(team.id);
    const seekers: Registered[] = [];
    for (let n = 0; n < 45; n += 1) {
      const skills = n % 9 === 0 ? ["Rustacean", "Go"] : ["Figma"];
      seekers.push(await registerOk(event, `seek${n}`, { mode: "solo", seeker: { headline: `Seeker number ${n}`, skills } }));
    }
    // Another event's seeker never shows up.
    await registerOk(other, "elsewhere", { mode: "solo", seeker: { headline: "Rustacean elsewhere", skills: ["Rustacean"] } });
    const profiles = await prisma.teamSeekerProfile.findMany({ where: { rsvp: { eventId: event.id } }, select: { id: true, rsvpId: true } });
    expect(profiles).toHaveLength(45);
    // Ties on updatedAt across a page boundary must neither repeat nor skip anyone.
    const tied = profiles.slice(10, 40).map((profile) => profile.id);
    await prisma.$executeRaw`UPDATE "TeamSeekerProfile" SET "updatedAt" = '2035-01-01 00:00:00' WHERE "id" = ANY(${tied})`;

    const walked = await walkPages((cursor) => listSeekersForLeader(auth, { cursor }));
    expect(walked.pages).toBe(3);
    expect(walked.totals).toEqual([45]);
    expect(walked.items.map((item) => item.id).sort()).toEqual(profiles.map((profile) => profile.id).sort());
    const expectedOrder = await prisma.teamSeekerProfile.findMany({
      where: { rsvp: { eventId: event.id } },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      select: { id: true },
    });
    expect(walked.items.map((item) => item.id)).toEqual(expectedOrder.map((row) => row.id));
    expect(JSON.stringify(walked.items)).not.toContain("example.test");

    // Skill search is case-insensitive and partial; the total follows the search.
    const rust = await walkPages((cursor) => listSeekersForLeader(auth, { query: "rust", cursor }));
    expect(rust.totals).toEqual([5]);
    expect(rust.items).toHaveLength(5);
    // First name matches; a surname ("Person") never does.
    await expect(listSeekersForLeader(auth, { query: "seek12" })).resolves.toMatchObject({ total: 1, items: [{ displayName: "seek12 P." }] });
    await expect(listSeekersForLeader(auth, { query: "Person" })).resolves.toEqual({ items: [], nextCursor: null, total: 0 });
    // Headline search.
    await expect(listSeekersForLeader(auth, { query: "number 44" })).resolves.toMatchObject({ total: 1 });

    // An invited seeker moves to the team's pending invitations and leaves the list and its count.
    const invite = await createJoinRequest({ direction: "INVITE", leader: auth, seekerProfileId: walked.items[0]!.id });
    expect(invite.ok).toBe(true);
    const afterInvite = await listSeekersForLeader(auth);
    expect(afterInvite?.total).toBe(44);
    expect(afterInvite?.items.map((item) => item.id)).not.toContain(walked.items[0]!.id);

    // Every page re-checks the leader and the list's own rules.
    await expect(listSeekersForLeader({ ...auth, manageTokenHash: "0".repeat(64) } as TeamLeaderAuth, { cursor: null })).resolves.toBeNull();
    await expect(listSeekersForLeader(auth, { cursor: "not-a-cursor" })).resolves.toEqual({ items: [], nextCursor: null, total: 0 });
    await expect(listSeekersForLeader(auth, { eventId: other.id })).resolves.toEqual({ items: [], nextCursor: null, total: 0 });
    for (let n = 0; n < 3; n += 1) await joinTeam(event, team.id, `filler${n}`);
    await expect(listSeekersForLeader(auth, { cursor: walked.items[5]!.id })).resolves.toBeNull();

    // Seekers see everyone else, never themselves.
    const holder = await seekerHolder(seekers[1]!.ticketToken);
    const others = await walkPages((cursor) => listSeekersForSeeker(holder, { cursor }));
    expect(others.totals).toEqual([44]);
    const own = await prisma.teamSeekerProfile.findUniqueOrThrow({ where: { rsvpId: seekers[1]!.rsvpId } });
    expect(others.items.map((item) => item.id)).not.toContain(own.id);
  });

  it("pages teams looking for members with the free-space test before the limit", { timeout: 120_000 }, async () => {
    const event = await createEvent({ soloPolicy: SoloPolicy.SOLO_WITH_MATCHING, teamMaxSize: 2 });
    // The oldest teams are full: they must not take places on the first page.
    for (let n = 0; n < 3; n += 1) {
      const full = await createTeam(event, `Full ${n}`);
      await setLookingForMembers(await leaderAuth(full.team.id), true);
      await joinTeam(event, full.team.id, `full${n}`);
    }
    const declined = await createTeam(event, "Declined open");
    await setLookingForMembers(await leaderAuth(declined.team.id), true);
    await prisma.team.update({ where: { id: declined.team.id }, data: { status: RsvpStatus.REJECTED } });
    await createTeam(event, "Not looking");
    const open: Array<{ id: string; auth: TeamLeaderAuth }> = [];
    for (let n = 0; n < 22; n += 1) {
      const created = await createTeam(event, n === 7 ? "Owl Squad" : `Open ${n}`);
      const auth = await leaderAuth(created.team.id);
      await setLookingForMembers(auth, true);
      open.push({ id: created.team.id, auth });
    }
    const seeker = await registerOk(event, "lfg", { mode: "solo", seeker: { headline: "Anything", skills: [] } });
    const requester = await registerOk(event, "asker", { mode: "solo", seeker: { headline: "Asking", skills: [] } });
    const holder = await seekerHolder(seeker.ticketToken);
    const asker = await seekerHolder(requester.ticketToken);

    const walked = await walkPages((cursor) => listTeamsLookingForMembers(holder, { cursor }));
    expect(walked.pages).toBe(2);
    expect(walked.totals).toEqual([22]);
    expect(walked.items.map((team) => team.id)).toEqual(open.map((team) => team.id));
    expect(walked.items.every((team) => team.size < 2 && team.maxSize === 2 && !team.requested)).toBe(true);
    await expect(listTeamsLookingForMembers(holder, { query: "owl" })).resolves.toMatchObject({ total: 1, items: [{ name: "Owl Squad" }] });

    // The seeker's own pending request is flagged on the team.
    expect((await createJoinRequest({ direction: "REQUEST", seeker: holder, teamId: open[0]!.id })).ok).toBe(true);
    expect((await listTeamsLookingForMembers(holder))?.items[0]).toMatchObject({ id: open[0]!.id, requested: true });
    expect((await listTeamsLookingForMembers(asker))?.items[0]).toMatchObject({ id: open[0]!.id, requested: false });

    // Invitations and requests on the ticket page: first 20 with a total, then "Show more".
    const askerProfile = await prisma.teamSeekerProfile.findUniqueOrThrow({ where: { rsvpId: requester.rsvpId } });
    for (const team of open.slice(0, 21)) {
      expect((await createJoinRequest({ direction: "INVITE", leader: team.auth, seekerProfileId: askerProfile.id })).ok).toBe(true);
    }
    for (const team of open.slice(1, 22)) {
      expect((await createJoinRequest({ direction: "REQUEST", seeker: holder, teamId: team.id })).ok).toBe(true);
    }
    const askerView = await loadSeekerView(asker);
    expect(askerView?.invites).toMatchObject({ total: 21 });
    expect(askerView?.invites.items).toHaveLength(20);
    expect(askerView?.requests).toEqual({ items: [], nextCursor: null, total: 0 });
    const invites = await walkPages((cursor) => listSeekerInvites(asker, { cursor }));
    expect(invites.totals).toEqual([21]);
    expect(new Set(invites.items.map((item) => item.id)).size).toBe(21);
    expect(JSON.stringify(invites.items)).not.toMatch(/example\.test|Person/);
    const requests = await walkPages((cursor) => listSeekerRequests(holder, { cursor }));
    expect(requests.totals).toEqual([22]);
    expect(requests.items.map((item) => item.teamId)).toEqual(open.map((team) => team.id));

    // The team page: first 20 incoming requests per direction with counts, then the rest.
    const teamPage = await loadTeamPage(open[3]!.auth);
    expect(teamPage?.incomingRequests).toMatchObject({ total: 1, nextCursor: null });
    expect(teamPage?.sentInvites).toMatchObject({ total: 1, nextCursor: null });
    await expect(listTeamJoinRequestsForLeader(open[3]!.auth, TeamJoinRequestDirection.REQUEST)).resolves.toMatchObject({ total: 1 });
    await expect(listTeamJoinRequestsForLeader({ ...open[3]!.auth, manageTokenHash: "0".repeat(64) } as TeamLeaderAuth, TeamJoinRequestDirection.REQUEST)).resolves.toBeNull();
    // Another team's leader never pages this team's requests: the auth names its own team only.
    const elsewhere = await listTeamJoinRequestsForLeader({ ...open[4]!.auth, teamId: open[3]!.id } as TeamLeaderAuth, TeamJoinRequestDirection.REQUEST);
    expect(elsewhere).toBeNull();

    // Once the seeker joins a team the seeker lists close for them.
    const joined = await respondToJoinRequest({ actor: { kind: "seeker", holder: asker }, requestId: invites.items[0]!.id, accept: true });
    expect(joined.ok).toBe(true);
    const moved = await seekerHolder(requester.ticketToken);
    await expect(listSeekerInvites(moved)).resolves.toBeNull();
    await expect(listTeamsLookingForMembers(moved)).resolves.toBeNull();
  });

  it("pages a popular team's incoming requests oldest first", { timeout: 120_000 }, async () => {
    const event = await createEvent({ soloPolicy: SoloPolicy.SOLO_WITH_MATCHING, teamMaxSize: 4 });
    const { team } = await createTeam(event, "Popular");
    const auth = await leaderAuth(team.id);
    await setLookingForMembers(auth, true);
    for (let n = 0; n < 25; n += 1) {
      const seeker = await registerOk(event, `fan${n}`, { mode: "solo", seeker: { headline: `Fan ${n}`, skills: [] } });
      expect((await createJoinRequest({ direction: "REQUEST", seeker: await seekerHolder(seeker.ticketToken), teamId: team.id })).ok).toBe(true);
    }
    const page = await loadTeamPage(auth);
    expect(page?.incomingRequests.items).toHaveLength(20);
    expect(page?.incomingRequests.total).toBe(25);
    expect(page?.sentInvites.total).toBe(0);
    const rest = await listTeamJoinRequestsForLeader(auth, TeamJoinRequestDirection.REQUEST, { cursor: page!.incomingRequests.nextCursor });
    expect(rest).toMatchObject({ total: 25, nextCursor: null });
    expect(rest?.items).toHaveLength(5);
    const all = [...page!.incomingRequests.items, ...rest!.items].map((item) => item.id);
    const expected = await prisma.teamJoinRequest.findMany({
      where: { teamId: team.id, status: TeamJoinRequestStatus.PENDING },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    expect(all).toEqual(expected.map((row) => row.id));
    // Answering one refetches the first page with the new count.
    await respondToJoinRequest({ actor: { kind: "leader", auth }, requestId: all[0]!, accept: false });
    await expect(loadTeamPage(auth)).resolves.toMatchObject({ incomingRequests: { total: 24 } });
  });

  it("dashboard counts compare units, not people, with capacity on TEAM events", async () => {
    const event = await createEvent({ capacity: 3 });
    const alpha = await createTeam(event, "Count Alpha");
    await joinTeam(event, alpha.team.id);
    await joinTeam(event, alpha.team.id);
    const beta = await createTeam(event, "Count Beta");
    await joinTeam(event, beta.team.id);
    await registerOk(event, "count-solo");
    // 6 people in 3 units: the event is full in units.
    await expect(prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).resolves.toBe(6);
    await expect(countConfirmedForEvent(event.id, event.registrationMode)).resolves.toBe(3);
    const counts = await loadRsvpCounts([event.id], []);
    expect(counts.event.get(event.id)?.confirmed).toBe(6);
    expect(counts.units.get(event.id)).toBe(3);

    // INDIVIDUAL events: units equal confirmed people.
    const individual = await createEvent({ capacity: 5, registrationMode: RegistrationMode.INDIVIDUAL });
    await registerOk(individual, "count-one");
    await registerOk(individual, "count-two");
    await expect(countConfirmedForEvent(individual.id, individual.registrationMode)).resolves.toBe(2);
    const individualCounts = await loadRsvpCounts([individual.id], []);
    expect(individualCounts.units.get(individual.id)).toBe(2);
  });
});
