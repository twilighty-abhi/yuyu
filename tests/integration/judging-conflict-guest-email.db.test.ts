import { randomUUID } from "node:crypto";
import { EventPermission, EventStatus, MembershipRole, RegistrationMode, SoloPolicy, SubmissionStatus, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { hashTeamManageToken } from "@/lib/teamToken";
import { addTeamMemberByLeader, resolveTeamByManageToken } from "@/lib/core/teams";
import { resolveJudgeContext, resolveJudgingOrganiser } from "@/lib/judgingAccess";
import {
  assignJudge,
  createJudgingCriterion,
  listSubmissionsForJudge,
  loadJudgingResults,
  loadJudgingResultsPage,
  loadSubmissionForJudge,
  resolveEntrantByTeamManageToken,
  saveJudgeScores,
  setJudgingStatus,
  submitJudgeReview,
  submitSubmission,
  updateJudgingSettings,
} from "@/lib/core/judging";

/*
 * Conflict of interest covers registrations without an account
 * (docs/HACKATHON.md). A team leader adds teammates by email, which creates
 * guest registrations (userId null, attendeeKey guest:<email>), so
 * `conflictKeysFor` also matches the judge's account email, by attendeeKey or
 * by guestEmail. Otherwise a judge could read, be assigned, score and be
 * counted on their own team's project.
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `judge-coi-${suffix}`;

const HOUR = 3_600_000;
// Mixed case on purpose: the match is case-insensitive.
const judgeEmail = `Judge.COI-${suffix}@Example.Test`;
let otherJudgeId = "";
let organisationId = "";
let organiserId = "";
let judgeId = "";
let sequence = 0;

async function createEvent(): Promise<Event> {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Judge COI ${suffix}`,
      slug: `judge-coi-${randomUUID().slice(0, 8)}`,
      startDateTime: new Date(Date.now() + 24 * HOUR),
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

async function register(event: Event, label: string, team: { mode: "create"; name: string } | { mode: "join"; joinToken: string }, userId: string | null = null) {
  sequence += 1;
  const result = await submitRsvpCore(
    { orgSlug, eventSlug: event.slug, ...(userId ? {} : { guestEmail: `${label}-${sequence}-${suffix}@example.test` }), name: `${label} Person`, answers: {} },
    { userId, team },
  );
  if (!result.ok || !result.data) throw new Error(`registration failed: ${result.ok ? "no data" : result.error}`);
  return prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: result.data.ticketToken! } });
}

async function manageTokenFor(teamId: string) {
  const team = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
  const messages = await prisma.outboxMessage.findMany({ where: { kind: "team-created", payload: { path: ["teamId"], equals: teamId } } });
  const token = messages.map((m) => (m.payload as { manageToken?: string }).manageToken).find((raw) => raw && hashTeamManageToken(raw) === team.manageTokenHash);
  if (!token) throw new Error("no manage token");
  return token;
}

type Setup = { event: Event; leader: Awaited<ReturnType<typeof register>>; manageToken: string };

/**
 * A TEAM event with judging open, one criterion, and one submitted team
 * project. `beforeJudging` runs while entrants can still change the team.
 */
async function hackathon(beforeJudging?: (setup: Setup) => Promise<void>) {
  const event = await createEvent();
  const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
  if (!organiser) throw new Error("organiser context missing");
  await prisma.eventCollaborator.createMany({ data: [judgeId, otherJudgeId].map((userId) => ({ eventId: event.id, userId, permissions: [EventPermission.JUDGE] })) });
  const leader = await register(event, "leader", { mode: "create", name: `Team ${randomUUID().slice(0, 6)}` });
  const manageToken = await manageTokenFor(leader.teamId!);
  expect((await updateJudgingSettings(organiser, {
    submissionsEnabled: true,
    submissionsOpenAt: new Date(Date.now() - HOUR).toISOString(),
    submissionsCloseAt: new Date(Date.now() + HOUR).toISOString(),
    judgesSeeAll: true,
    projectGalleryPublic: false,
  })).ok).toBe(true);
  const entrant = await resolveEntrantByTeamManageToken(manageToken);
  if (!entrant) throw new Error("entrant missing");
  expect(await submitSubmission(entrant, { title: "Our project", summary: "A project.", repoUrl: "https://github.com/example/project" })).toMatchObject({ ok: true, data: { status: SubmissionStatus.SUBMITTED } });
  const criterion = await createJudgingCriterion(organiser, { name: "Impact", description: "", weight: 1, maxScore: 5 });
  if (!criterion.ok) throw new Error(criterion.error);
  await beforeJudging?.({ event, leader, manageToken });
  expect((await setJudgingStatus(organiser, "OPEN")).ok).toBe(true);
  const submission = await prisma.submission.findFirstOrThrow({ where: { eventId: event.id, teamId: leader.teamId! } });
  const judge = await resolveJudgeContext(judgeId, orgSlug, event.id);
  if (!judge) throw new Error("judge context missing");
  return { event, organiser, leader, manageToken, submission, criterionId: criterion.data.id, judge };
}

describe.sequential("judge conflict of interest covers guest registrations", () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `Judge COI ${suffix}`, slug: orgSlug } });
    organisationId = org.id;
    const [owner, judge, other] = await Promise.all([
      prisma.user.create({ data: { name: "COI organiser", email: `judge-coi-organiser-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "COI judge", email: judgeEmail, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Other judge", email: `judge-coi-other-${suffix}@example.test`, emailVerified: new Date() } }),
    ]);
    organiserId = owner.id;
    judgeId = judge.id;
    otherJudgeId = other.id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.ADMIN } });
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [organiserId, judgeId, otherJudgeId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("hides the project from a judge whose account owns a registration on the team", async () => {
    const { submission, criterionId, judge } = await hackathon(async ({ event, leader }) => {
      const team = await prisma.team.findUniqueOrThrow({ where: { id: leader.teamId! } });
      await register(event, "judge", { mode: "join", joinToken: team.joinToken }, judgeId);
    });
    expect(await loadSubmissionForJudge(judge, submission.id)).toBeNull();
    expect(await saveJudgeScores(judge, { submissionId: submission.id, scores: [{ criterionId, score: 5 }] })).toMatchObject({ ok: false, code: "NOT_VISIBLE" });
  });

  it("hides, refuses to assign and refuses to score when the leader added the judge to the team by email", async () => {
    const { event, organiser, leader, submission, criterionId, judge } = await hackathon(async ({ manageToken }) => {
      const leaderAuth = await resolveTeamByManageToken(manageToken);
      if (!leaderAuth) throw new Error("leader auth missing");
      expect((await addTeamMemberByLeader(leaderAuth, { name: "COI judge", email: judgeEmail })).ok).toBe(true);
    });
    const memberRow = await prisma.rSVP.findFirstOrThrow({ where: { teamId: leader.teamId!, guestEmail: judgeEmail.toLowerCase() } });
    expect(memberRow.userId).toBeNull();

    expect(await loadSubmissionForJudge(judge, submission.id)).toBeNull();
    const workspace = await listSubmissionsForJudge(judge, { query: "", filter: "all", cursor: null });
    expect(workspace?.submissions.map((row) => row.id)).not.toContain(submission.id);
    expect(await assignJudge(organiser, { submissionId: submission.id, judgeUserId: judgeId })).toMatchObject({ ok: false });
    expect(await saveJudgeScores(judge, { submissionId: submission.id, scores: [{ criterionId, score: 5 }] })).toMatchObject({ ok: false, code: "NOT_VISIBLE" });
    expect(await submitJudgeReview(judge, { submissionId: submission.id, comment: "", submit: true })).toMatchObject({ ok: false, code: "NOT_VISIBLE" });

    // A judge who is not on the team is unaffected.
    const other = await resolveJudgeContext(otherJudgeId, orgSlug, event.id);
    if (!other) throw new Error("other judge context missing");
    expect((await loadSubmissionForJudge(other, submission.id))?.submission.id).toBe(submission.id);
  });

  it("matches a registration whose guest email is the judge's even when its key differs", async () => {
    let rsvpId = "";
    const { organiser, leader, submission, judge } = await hackathon(async ({ manageToken }) => {
      const leaderAuth = await resolveTeamByManageToken(manageToken);
      if (!leaderAuth) throw new Error("leader auth missing");
      const added = await addTeamMemberByLeader(leaderAuth, { name: "Typo Person", email: `typo-${suffix}@example.test` });
      if (!added.ok || !added.data?.rsvpId) throw new Error(added.ok ? "no data" : added.error);
      rsvpId = added.data.rsvpId;
      // The address was corrected later: the attendee key still carries the first one.
      await prisma.rSVP.update({ where: { id: rsvpId }, data: { guestEmail: judgeEmail.toUpperCase() } });
    });
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvpId } });
    expect(row.attendeeKey).not.toBe(`guest:${judgeEmail.toLowerCase()}`);
    expect(row.teamId).toBe(leader.teamId);

    expect(await loadSubmissionForJudge(judge, submission.id)).toBeNull();
    expect(await assignJudge(organiser, { submissionId: submission.id, judgeUserId: judgeId })).toMatchObject({ ok: false });
  });

  it("refuses an entrant adding a judge's email to a scored team, so the review can't be voided", async () => {
    const { organiser, manageToken, submission, criterionId, judge } = await hackathon();
    expect(await saveJudgeScores(judge, { submissionId: submission.id, scores: [{ criterionId, score: 5 }] })).toMatchObject({ ok: true });
    expect(await submitJudgeReview(judge, { submissionId: submission.id, comment: "", submit: true })).toMatchObject({ ok: true });
    const leaderAuth = await resolveTeamByManageToken(manageToken);
    if (!leaderAuth) throw new Error("leader auth missing");
    expect((await addTeamMemberByLeader(leaderAuth, { name: "COI judge", email: judgeEmail })).ok).toBe(false);
    expect((await loadJudgingResults(organiser))?.rows[0]).toMatchObject({ submissionId: submission.id, judgesCounted: 1 });
  });

  it("keeps a review whose conflict appeared only after it was submitted, and flags it", async () => {
    const { event, organiser, leader, submission, criterionId, judge } = await hackathon();
    expect(await saveJudgeScores(judge, { submissionId: submission.id, scores: [{ criterionId, score: 5 }] })).toMatchObject({ ok: true });
    expect(await submitJudgeReview(judge, { submissionId: submission.id, comment: "", submit: true })).toMatchObject({ ok: true });
    // A registration under the judge's email appears on the team afterwards (any path that bypasses the entrant lock).
    await prisma.rSVP.create({ data: { eventId: event.id, teamId: leader.teamId!, userId: null, guestEmail: judgeEmail.toLowerCase(), guestName: "COI judge", attendeeKey: `guest:${judgeEmail.toLowerCase()}`, status: leader.status } });

    const results = await loadJudgingResults(organiser);
    expect(results?.rows[0]).toMatchObject({ submissionId: submission.id, judgesCounted: 1 });
    expect(results?.lateConflictReviewKeys).toEqual([`${submission.id}\u0000${judgeId}`]);
    expect((await loadJudgingResultsPage(organiser))?.lateConflictReviews).toBe(1);
    // The judge still can't open the entry.
    expect(await loadSubmissionForJudge(judge, submission.id)).toBeNull();
  });

  it("drops a review when the email registration already existed before it was submitted", async () => {
    const { event, organiser, leader, submission, criterionId, judge } = await hackathon();
    expect(await saveJudgeScores(judge, { submissionId: submission.id, scores: [{ criterionId, score: 5 }] })).toMatchObject({ ok: true });
    expect(await submitJudgeReview(judge, { submissionId: submission.id, comment: "", submit: true })).toMatchObject({ ok: true });
    await prisma.rSVP.create({ data: { eventId: event.id, teamId: leader.teamId!, userId: null, guestEmail: judgeEmail.toLowerCase(), guestName: "COI judge", attendeeKey: `guest:${judgeEmail.toLowerCase()}`, status: leader.status, createdAt: new Date(Date.now() - 2 * HOUR) } });
    const results = await loadJudgingResults(organiser);
    expect(results?.rows[0]).toMatchObject({ submissionId: submission.id, judgesCounted: 0 });
    expect(results?.lateConflictReviewKeys).toEqual([]);
  });
});
