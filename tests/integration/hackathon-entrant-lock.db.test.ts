import { randomUUID } from "node:crypto";
import { EventPermission, EventStatus, MembershipRole, RegistrationMode, SoloPolicy, SubmissionStatus, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { hashTeamManageToken } from "@/lib/teamToken";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { deleteRsvpForUser } from "@/lib/core/rsvpAdmin";
import { COMPETITION_ENTRY_NEEDS_JUDGING_MANAGER } from "@/lib/core/submissionLifecycle";
import {
  addTeamMemberByLeader,
  disbandTeam,
  joinTeamByToken,
  joinTeamWithExistingRsvp,
  leaveTeam,
  organiserDeleteTeam,
  organiserMoveMember,
  organiserRenameTeam,
  renameTeam,
  resolveOrganiserEvent,
  resolveRsvpByTicketToken,
  resolveTeamByManageToken,
} from "@/lib/core/teams";
import { resolveJudgeContext, resolveJudgingOrganiser } from "@/lib/judgingAccess";
import {
  createEventAward,
  createJudgingCriterion,
  loadEntrantSubmission,
  loadPublicResults,
  publishResults,
  resolveEntrantByTeamManageToken,
  resolveEntrantForUser,
  saveJudgeScores,
  saveSubmissionDraft,
  setAwardWinner,
  setJudgingStatus,
  submitJudgeReview,
  submitSubmission,
  updateJudgingSettings,
  withdrawSubmission,
} from "@/lib/core/judging";

/*
 * Submissions lock when judging opens (docs/HACKATHON.md): entrants can't
 * rewrite or withdraw a judged project, rename or withdraw a published winner,
 * or erase it by disbanding, cancelling or leaving as the last member.
 * Organisers keep their own paths.
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `hack-lock-${suffix}`;
const HOUR = 3_600_000;
let organisationId = "";
let organiserId = "";
let judgeId = "";
let soloUserId = "";
let registrarId = "";
let sequence = 0;

async function createEvent(): Promise<Event> {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Lock ${suffix}`,
      slug: `hack-lock-${randomUUID().slice(0, 8)}`,
      startDateTime: new Date(Date.now() - 2 * HOUR),
      endDateTime: new Date(Date.now() + 48 * HOUR),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      registrationMode: RegistrationMode.TEAM,
      teamMaxSize: 4,
      soloPolicy: SoloPolicy.SOLO_ALLOWED,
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

const openWindow = () => ({
  submissionsEnabled: true,
  submissionsOpenAt: new Date(Date.now() - HOUR).toISOString(),
  submissionsCloseAt: new Date(Date.now() + HOUR).toISOString(),
  judgesSeeAll: true,
  projectGalleryPublic: false,
});

/** Window open for another hour, one team project submitted, judging OPEN and the project reviewed. */
async function reviewedHackathon() {
  const event = await createEvent();
  const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
  if (!organiser) throw new Error("organiser context missing");
  await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: judgeId, permissions: [EventPermission.JUDGE] } });
  sequence += 1;
  const registered = await submitRsvpCore(
    { orgSlug, eventSlug: event.slug, guestEmail: `hack-lock-leader-${sequence}-${suffix}@example.test`, name: "Lock Leader", answers: {} },
    { userId: null, team: { mode: "create", name: `Team ${randomUUID().slice(0, 6)}` } },
  );
  if (!registered.ok || !registered.data?.teamId) throw new Error("registration failed");
  const manageToken = await manageTokenFor(registered.data.teamId);
  const entrant = await resolveEntrantByTeamManageToken(manageToken);
  if (!entrant) throw new Error("entrant missing");
  expect((await updateJudgingSettings(organiser, openWindow())).ok).toBe(true);
  expect(await submitSubmission(entrant, { title: "Honest project", summary: "What the judges saw.", repoUrl: "https://github.com/example/honest" })).toMatchObject({ ok: true });
  const criterion = await createJudgingCriterion(organiser, { name: "Impact", description: "", weight: 1, maxScore: 5 });
  if (!criterion.ok) throw new Error(criterion.error);
  expect((await setJudgingStatus(organiser, "OPEN")).ok).toBe(true);
  const submission = await prisma.submission.findFirstOrThrow({ where: { eventId: event.id, teamId: registered.data.teamId } });
  const judge = await resolveJudgeContext(judgeId, orgSlug, event.id);
  if (!judge) throw new Error("judge context missing");
  expect(await saveJudgeScores(judge, { submissionId: submission.id, scores: [{ criterionId: criterion.data.id, score: 5 }] })).toMatchObject({ ok: true });
  expect(await submitJudgeReview(judge, { submissionId: submission.id, comment: "", submit: true })).toMatchObject({ ok: true });
  return { event, organiser, entrant, submission, manageToken, teamId: registered.data.teamId, leaderTicket: registered.data.ticketToken };
}

describe.sequential("hackathon entries lock when judging opens", () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `Hack lock ${suffix}`, slug: orgSlug } });
    organisationId = org.id;
    const [owner, judge, solo] = await Promise.all([
      prisma.user.create({ data: { name: "Lock organiser", email: `hack-lock-organiser-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Lock judge", email: `hack-lock-judge-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Solo Entrant", email: `hack-lock-solo-${suffix}@example.test`, emailVerified: new Date() } }),
    ]);
    organiserId = owner.id;
    judgeId = judge.id;
    soloUserId = solo.id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.ADMIN } });
    // A co-organiser who runs the guest list but not judging (MANAGE_REGISTRATIONS on each event, below).
    registrarId = (await prisma.user.create({ data: { name: "Lock registrar", email: `hack-lock-registrar-${suffix}@example.test`, emailVerified: new Date() } })).id;
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [organiserId, judgeId, soloUserId, registrarId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("opening judging closes a still-open submission window and it can't be reopened", async () => {
    const { event, organiser, entrant } = await reviewedHackathon();
    const stored = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.submissionsCloseAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "JUDGING_STATUS_CHANGED", targetId: event.id }, orderBy: { createdAt: "desc" } });
    expect(audit.metadata).toMatchObject({ from: "NOT_STARTED", to: "OPEN", submissionsClosedEarly: true });
    expect(await updateJudgingSettings(organiser, openWindow())).toMatchObject({ ok: false, fieldErrors: { submissionsCloseAt: [expect.any(String)] } });
    const view = await loadEntrantSubmission(entrant);
    expect(view?.canEdit).toBe(false);
  });

  it("refuses to rewrite a project after a judge has reviewed it, even if the window is open", async () => {
    const { event, entrant, submission } = await reviewedHackathon();
    // A window left open by a release before this rule (or edited directly).
    await prisma.event.update({ where: { id: event.id }, data: { submissionsCloseAt: new Date(Date.now() + HOUR) } });
    const edit = await saveSubmissionDraft(entrant, { title: "Swapped project", summary: "Not what the judges saw.", repoUrl: "https://github.com/example/swapped" });
    expect(edit.ok).toBe(false);
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: submission.id } })).repoUrl).toBe("https://github.com/example/honest");
    expect((await withdrawSubmission(entrant)).ok).toBe(false);
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: submission.id } })).status).toBe(SubmissionStatus.SUBMITTED);
  });

  it("refuses to rename, withdraw or disband a published winner", async () => {
    const { event, organiser, entrant, submission, manageToken, leaderTicket } = await reviewedHackathon();
    expect((await setJudgingStatus(organiser, "CLOSED")).ok).toBe(true);
    const award = await createEventAward(organiser, { name: "Overall winner", description: "" });
    if (!award.ok) throw new Error(award.error);
    expect((await setAwardWinner(organiser, { awardId: award.data.id, submissionId: submission.id, place: 1 })).ok).toBe(true);
    expect((await publishResults(organiser)).ok).toBe(true);
    await prisma.event.update({ where: { id: event.id }, data: { submissionsCloseAt: new Date(Date.now() + HOUR) } });

    expect((await saveSubmissionDraft(entrant, { title: "Rewritten winner", summary: "", repoUrl: "https://example.test/elsewhere" })).ok).toBe(false);
    expect((await withdrawSubmission(entrant)).ok).toBe(false);
    const leader = await resolveTeamByManageToken(manageToken);
    if (!leader) throw new Error("leader auth missing");
    expect((await disbandTeam(leader)).ok).toBe(false);
    // The only member leaving would delete the team and its project.
    expect((await leaveTeam(null, leaderTicket!)).ok).toBe(false);

    const results = await loadPublicResults(event.id);
    expect(results?.totalWinners).toBe(1);
    expect(results?.awards[0]?.winners[0]?.title).toBe("Honest project");
    expect(await prisma.judgeReview.count({ where: { submissionId: submission.id } })).toBe(1);
  });

  it("still lets a member who isn't the last one leave", async () => {
    const { event, teamId, submission } = await reviewedHackathon();
    // A member who joined before judging opened.
    const email = `hack-lock-second-${randomUUID().slice(0, 6)}@example.test`;
    const member = await prisma.rSVP.create({ data: { eventId: event.id, teamId, userId: null, guestEmail: email, guestName: "Second Member", attendeeKey: `guest:${email}`, status: "CONFIRMED" } });
    expect(await leaveTeam(null, member.checkInToken)).toMatchObject({ ok: true });
    expect(await prisma.team.count({ where: { id: teamId } })).toBe(1);
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: submission.id } })).status).toBe(SubmissionStatus.SUBMITTED);
  });

  it("refuses entrant roster changes and renames of a team in the competition; organisers keep theirs", async () => {
    const { event, manageToken, teamId } = await reviewedHackathon();
    const leader = await resolveTeamByManageToken(manageToken);
    if (!leader) throw new Error("leader auth missing");
    const before = await prisma.rSVP.count({ where: { teamId } });

    // The leader adds someone by email.
    expect((await addTeamMemberByLeader(leader, { name: "Late Member", email: `hack-lock-late-${randomUUID().slice(0, 6)}@example.test` })).ok).toBe(false);
    // Someone registers through the team's join link.
    const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
    expect((await joinTeamByToken({ orgSlug, eventSlug: event.slug, guestEmail: `hack-lock-joiner-${randomUUID().slice(0, 6)}@example.test`, name: "Joiner", answers: {} }, { userId: null, joinToken: team.joinToken })).ok).toBe(false);
    // A solo registrant pastes the join link on their ticket page.
    const solo = await submitRsvpCore({ orgSlug, eventSlug: event.slug, guestEmail: `hack-lock-mover-${randomUUID().slice(0, 6)}@example.test`, name: "Mover", answers: {} }, { userId: null, team: { mode: "solo" } });
    if (!solo.ok || !solo.data) throw new Error("solo registration failed");
    const holder = await resolveRsvpByTicketToken(solo.data.ticketToken!, null);
    if (!holder) throw new Error("holder missing");
    expect((await joinTeamWithExistingRsvp(holder, team.joinToken)).ok).toBe(false);
    expect(await prisma.rSVP.count({ where: { teamId } })).toBe(before);

    // The leader can't rename the entry; an organiser can.
    expect((await renameTeam(leader, { name: "Renamed by leader" })).ok).toBe(false);
    const organiser = await resolveOrganiserEvent(organiserId, orgSlug, event.id);
    if (!organiser) throw new Error("organiser context missing");
    expect(await organiserRenameTeam(organiser, teamId, "Renamed by organiser")).toMatchObject({ ok: true });
    expect((await prisma.team.findUniqueOrThrow({ where: { id: teamId } })).name).toBe("Renamed by organiser");
  });

  it("leaves an entry in the competition to judging managers: a registration manager can't delete, empty, move into or rename it", async () => {
    const { event, teamId, submission } = await reviewedHackathon();
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: registrarId, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    const registrar = await resolveOrganiserEvent(registrarId, orgSlug, event.id);
    const admin = await resolveOrganiserEvent(organiserId, orgSlug, event.id);
    if (!registrar || !admin) throw new Error("organiser context missing");
    const refused = { ok: false, error: COMPETITION_ENTRY_NEEDS_JUDGING_MANAGER };
    const leader = await prisma.rSVP.findFirstOrThrow({ where: { teamId } });
    const solo = await submitRsvpCore({ orgSlug, eventSlug: event.slug, guestEmail: `hack-lock-moved-${randomUUID().slice(0, 6)}@example.test`, name: "Moved", answers: {} }, { userId: null, team: { mode: "solo" } });
    if (!solo.ok) throw new Error(solo.error);
    const soloRsvp = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, teamId: null, guestName: "Moved" } });

    expect(await organiserDeleteTeam(registrar, teamId)).toEqual(refused);
    expect(await organiserRenameTeam(registrar, teamId, "Renamed by registrar")).toEqual(refused);
    expect(await organiserMoveMember(registrar, { rsvpId: soloRsvp.id, targetTeamId: teamId })).toEqual(refused);
    // Removing the team's only member would delete the team and its project.
    expect(await deleteRsvpForUser(registrarId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: leader.id })).toEqual(refused);
    expect(await prisma.team.count({ where: { id: teamId } })).toBe(1);
    expect(await prisma.judgeReview.count({ where: { submissionId: submission.id } })).toBe(1);

    // Someone who manages judging can still do it, with the undo snapshot.
    expect(await organiserRenameTeam(admin, teamId, "Renamed by admin")).toMatchObject({ ok: true });
    expect(await organiserDeleteTeam(admin, teamId)).toMatchObject({ ok: true });
    expect(await prisma.submission.count({ where: { id: submission.id } })).toBe(0);
  });

  it("lets a registration manager change a team before judging starts", async () => {
    const event = await createEvent();
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: registrarId, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    const registered = await submitRsvpCore(
      { orgSlug, eventSlug: event.slug, guestEmail: `hack-lock-early-${randomUUID().slice(0, 6)}@example.test`, name: "Early Leader", answers: {} },
      { userId: null, team: { mode: "create", name: `Early ${randomUUID().slice(0, 6)}` } },
    );
    if (!registered.ok || !registered.data?.teamId) throw new Error("registration failed");
    const registrar = await resolveOrganiserEvent(registrarId, orgSlug, event.id);
    if (!registrar) throw new Error("organiser context missing");
    expect(await organiserRenameTeam(registrar, registered.data.teamId, "Early renamed")).toMatchObject({ ok: true });
    expect(await organiserDeleteTeam(registrar, registered.data.teamId)).toMatchObject({ ok: true });
  });

  it("refuses a solo entrant's cancellation once judging has started", async () => {
    const event = await createEvent();
    const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
    if (!organiser) throw new Error("organiser context missing");
    const registered = await submitRsvpCore({ orgSlug, eventSlug: event.slug, name: "Solo Entrant", answers: {} }, { userId: soloUserId, team: { mode: "solo" } });
    if (!registered.ok || !registered.data) throw new Error(registered.ok ? "no data" : registered.error);
    expect((await updateJudgingSettings(organiser, openWindow())).ok).toBe(true);
    const entrant = await resolveEntrantForUser(soloUserId, event.id);
    if (!entrant) throw new Error("entrant missing");
    expect(await submitSubmission(entrant, { title: "Solo project", summary: "", repoUrl: "https://github.com/example/solo" })).toMatchObject({ ok: true });
    expect((await createJudgingCriterion(organiser, { name: "Impact", description: "", weight: 1, maxScore: 5 })).ok).toBe(true);
    expect((await setJudgingStatus(organiser, "OPEN")).ok).toBe(true);

    const cancelled = await cancelRsvpForUser(soloUserId, { checkInToken: registered.data.ticketToken });
    expect(cancelled.ok).toBe(false);
    expect(await prisma.rSVP.count({ where: { checkInToken: registered.data.ticketToken! } })).toBe(1);
    expect(await prisma.submission.count({ where: { eventId: event.id, status: SubmissionStatus.SUBMITTED } })).toBe(1);
  });

  it("allows the same cancellation before judging starts", async () => {
    const event = await createEvent();
    const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
    if (!organiser) throw new Error("organiser context missing");
    const registered = await submitRsvpCore({ orgSlug, eventSlug: event.slug, name: "Solo Entrant", answers: {} }, { userId: soloUserId, team: { mode: "solo" } });
    if (!registered.ok || !registered.data) throw new Error(registered.ok ? "no data" : registered.error);
    expect((await updateJudgingSettings(organiser, openWindow())).ok).toBe(true);
    const entrant = await resolveEntrantForUser(soloUserId, event.id);
    if (!entrant) throw new Error("entrant missing");
    expect(await submitSubmission(entrant, { title: "Solo project", summary: "", repoUrl: "https://github.com/example/solo" })).toMatchObject({ ok: true });
    expect(await cancelRsvpForUser(soloUserId, { checkInToken: registered.data.ticketToken })).toMatchObject({ ok: true });
  });
});
