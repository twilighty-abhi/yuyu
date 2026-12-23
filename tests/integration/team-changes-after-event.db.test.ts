import { randomUUID } from "node:crypto";
import { EventStatus, MembershipRole, RegistrationMode, RsvpStatus, SoloPolicy, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { hashTeamManageToken } from "@/lib/teamToken";
import { createJoinRequest, respondToJoinRequest, resolveRsvpByTicketToken, resolveTeamByManageToken } from "@/lib/core/teams";

/*
 * Pending team invitations and requests can't move a registration into a team
 * once the event has ended, been cancelled or had its page withdrawn: the same
 * gate as the join link (lib/core/teams.ts takesTeamChanges).
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `team-after-${suffix}`;
const HOUR = 3_600_000;
let organisationId = "";

async function createEvent(): Promise<Event> {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Teams ${suffix}`,
      slug: `team-after-${randomUUID().slice(0, 8)}`,
      startDateTime: new Date(Date.now() + 24 * HOUR),
      endDateTime: new Date(Date.now() + 48 * HOUR),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      registrationMode: RegistrationMode.TEAM,
      teamMaxSize: 4,
      soloPolicy: SoloPolicy.SOLO_WITH_MATCHING,
      page: { create: { isPublished: true } },
    },
  });
}

async function manageTokenFor(teamId: string) {
  const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
  const messages = await prisma.outboxMessage.findMany({ where: { kind: "team-created", payload: { path: ["teamId"], equals: teamId } } });
  const token = messages.map((m) => (m.payload as { manageToken?: string }).manageToken).find((raw) => raw && hashTeamManageToken(raw) === team.manageTokenHash);
  if (!token) throw new Error("no manage token");
  return token;
}

/** A team, a visible seeker, and the leader's pending invitation to the seeker. */
async function pendingInvite() {
  const event = await createEvent();
  const created = await submitRsvpCore(
    { orgSlug, eventSlug: event.slug, guestEmail: `leader-${randomUUID().slice(0, 6)}@example.test`, name: "Team Leader", answers: {} },
    { userId: null, team: { mode: "create", name: `Inviters ${randomUUID().slice(0, 6)}` } },
  );
  if (!created.ok || !created.data?.teamId) throw new Error("team creation failed");
  const seeker = await submitRsvpCore(
    { orgSlug, eventSlug: event.slug, guestEmail: `seeker-${randomUUID().slice(0, 6)}@example.test`, name: "Seeker Person", answers: {} },
    { userId: null, team: { mode: "solo", seeker: { headline: "Backend", skills: ["go"] } } },
  );
  if (!seeker.ok || !seeker.data) throw new Error("seeker registration failed");
  const holder = await resolveRsvpByTicketToken(seeker.data.ticketToken!, null);
  if (!holder) throw new Error("holder missing");
  const profile = await prisma.teamSeekerProfile.findUniqueOrThrow({ where: { rsvpId: holder.rsvpId } });
  const leader = await resolveTeamByManageToken(await manageTokenFor(created.data.teamId));
  if (!leader) throw new Error("leader auth missing");
  const invite = await createJoinRequest({ direction: "INVITE", leader, seekerProfileId: profile.id });
  if (!invite.ok || !invite.data) throw new Error(invite.ok ? "no data" : invite.error);
  return { event, holder, leader, profileId: profile.id, requestId: invite.data.requestId, teamId: created.data.teamId };
}

describe.sequential("team invitations after the event", () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `Teams after ${suffix}`, slug: orgSlug } });
    organisationId = org.id;
    const owner = await prisma.user.create({ data: { name: "Team organiser", email: `team-after-owner-${suffix}@example.test`, emailVerified: new Date() } });
    await prisma.membership.create({ data: { userId: owner.id, organisationId, role: MembershipRole.OWNER } });
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { email: `team-after-owner-${suffix}@example.test` } });
    await prisma.$disconnect();
  });

  it("refuses to accept a pending invitation after the event has ended", async () => {
    const { event, holder, requestId } = await pendingInvite();
    await prisma.event.update({ where: { id: event.id }, data: { startDateTime: new Date(Date.now() - 48 * HOUR), endDateTime: new Date(Date.now() - 24 * HOUR) } });
    const accepted = await respondToJoinRequest({ actor: { kind: "seeker", holder }, requestId, accept: true });
    expect(accepted.ok).toBe(false);
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id: holder.rsvpId } });
    expect(row.teamId).toBeNull();
    expect(row.status).toBe(RsvpStatus.CONFIRMED);
    // Declining is still possible.
    expect(await respondToJoinRequest({ actor: { kind: "seeker", holder }, requestId, accept: false })).toMatchObject({ ok: true, data: { accepted: false } });
  });

  it("refuses to accept or send invitations once the event is cancelled", async () => {
    const { event, holder, leader, profileId, requestId, teamId } = await pendingInvite();
    await prisma.teamJoinRequest.update({ where: { id: requestId }, data: { status: "CANCELLED" } });
    await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.CANCELLED } });
    expect((await createJoinRequest({ direction: "INVITE", leader, seekerProfileId: profileId })).ok).toBe(false);
    await prisma.team.update({ where: { id: teamId }, data: { lookingForMembers: true } });
    expect((await createJoinRequest({ direction: "REQUEST", seeker: holder, teamId })).ok).toBe(false);
  });

  it("still accepts while the event is open (control)", async () => {
    const { holder, requestId, teamId } = await pendingInvite();
    expect(await respondToJoinRequest({ actor: { kind: "seeker", holder }, requestId, accept: true })).toMatchObject({ ok: true, data: { accepted: true } });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: holder.rsvpId } })).teamId).toBe(teamId);
  });
});
