import { randomUUID } from "node:crypto";
import { EventPermission, EventStatus, MembershipRole, RegistrationMode, SoloPolicy, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { hashTeamManageToken } from "@/lib/teamToken";
import { resolveJudgingOrganiser, type JudgingOrganiserContext } from "@/lib/judgingAccess";
import {
  assignJudge,
  createEventAward,
  createJudgingCriterion,
  deleteJudgingCriterion,
  publishResults,
  removeAwardWinner,
  reorderJudgingCriteria,
  resolveEntrantByTeamManageToken,
  setAwardWinner,
  setJudgingStatus,
  submitSubmission,
  unassignJudge,
  updateJudgingCriterion,
  updateJudgingSettings,
} from "@/lib/core/judging";

/*
 * Organiser judging changes that decide the outcome are audited inside their
 * own transaction: rubric changes, judge assignment, and award winners
 * (with whether results were already public).
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `judging-audit-${suffix}`;
const HOUR = 3_600_000;
let organisationId = "";
let organiserId = "";
let judgeId = "";

async function createEvent(): Promise<Event> {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Audit ${suffix}`,
      slug: `judging-audit-${randomUUID().slice(0, 8)}`,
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

async function submittedProject(event: Event, organiser: JudgingOrganiserContext) {
  const registered = await submitRsvpCore(
    { orgSlug, eventSlug: event.slug, guestEmail: `audit-leader-${randomUUID().slice(0, 6)}@example.test`, name: "Audit Leader", answers: {} },
    { userId: null, team: { mode: "create", name: `Team ${randomUUID().slice(0, 6)}` } },
  );
  if (!registered.ok || !registered.data?.teamId) throw new Error("registration failed");
  const team = await prisma.team.findUniqueOrThrow({ where: { id: registered.data.teamId } });
  const messages = await prisma.outboxMessage.findMany({ where: { kind: "team-created", payload: { path: ["teamId"], equals: team.id } } });
  const token = messages.map((m) => (m.payload as { manageToken?: string }).manageToken).find((raw) => raw && hashTeamManageToken(raw) === team.manageTokenHash);
  const entrant = token ? await resolveEntrantByTeamManageToken(token) : null;
  if (!entrant) throw new Error("entrant missing");
  expect((await updateJudgingSettings(organiser, {
    submissionsEnabled: true,
    submissionsOpenAt: new Date(Date.now() - HOUR).toISOString(),
    submissionsCloseAt: new Date(Date.now() + HOUR).toISOString(),
    judgesSeeAll: true,
    projectGalleryPublic: false,
  })).ok).toBe(true);
  expect(await submitSubmission(entrant, { title: "Audited project", summary: "", repoUrl: "https://github.com/example/audited" })).toMatchObject({ ok: true });
  return prisma.submission.findFirstOrThrow({ where: { eventId: event.id, teamId: team.id } });
}

async function auditRows(eventId: string, action: string) {
  const rows = await prisma.auditEvent.findMany({ where: { organisationId, action }, orderBy: { createdAt: "asc" } });
  return rows.filter((row) => (row.metadata as { eventId?: string } | null)?.eventId === eventId);
}

describe.sequential("judging audit trail", () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `Judging audit ${suffix}`, slug: orgSlug } });
    organisationId = org.id;
    const [owner, judge] = await Promise.all([
      prisma.user.create({ data: { name: "Audit organiser", email: `judging-audit-organiser-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Audit judge", email: `judging-audit-judge-${suffix}@example.test`, emailVerified: new Date() } }),
    ]);
    organiserId = owner.id;
    judgeId = judge.id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.ADMIN } });
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [organiserId, judgeId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("audits rubric changes", async () => {
    const event = await createEvent();
    const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
    if (!organiser) throw new Error("organiser context missing");
    const first = await createJudgingCriterion(organiser, { name: "Impact", description: "", weight: 2, maxScore: 5 });
    const second = await createJudgingCriterion(organiser, { name: "Design", description: "", weight: 1, maxScore: 10 });
    if (!first.ok || !second.ok) throw new Error("criterion");
    expect((await updateJudgingCriterion(organiser, first.data.id, { name: "Impact", description: "", weight: 3, maxScore: 5 })).ok).toBe(true);
    expect((await reorderJudgingCriteria(organiser, [second.data.id, first.data.id])).ok).toBe(true);
    expect((await deleteJudgingCriterion(organiser, second.data.id)).ok).toBe(true);

    const created = await auditRows(event.id, "JUDGING_CRITERION_CREATED");
    expect(created.map((row) => row.targetId)).toEqual([first.data.id, second.data.id]);
    expect(created[0]).toMatchObject({ actorUserId: organiserId, targetType: "JudgingCriterion", metadata: { weight: 2, maxScore: 5 } });
    expect(await auditRows(event.id, "JUDGING_CRITERION_UPDATED")).toEqual([expect.objectContaining({ targetId: first.data.id, metadata: expect.objectContaining({ weight: 3 }) })]);
    expect(await auditRows(event.id, "JUDGING_CRITERIA_REORDERED")).toHaveLength(1);
    expect(await auditRows(event.id, "JUDGING_CRITERION_DELETED")).toEqual([expect.objectContaining({ targetId: second.data.id })]);
    // Criterion names are organiser text and stay out of the metadata.
    expect(JSON.stringify(created.map((row) => row.metadata))).not.toContain("Impact");
  });

  it("audits judge assignment and unassignment", async () => {
    const event = await createEvent();
    const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
    if (!organiser) throw new Error("organiser context missing");
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: judgeId, permissions: [EventPermission.JUDGE] } });
    const submission = await submittedProject(event, organiser);
    expect((await assignJudge(organiser, { submissionId: submission.id, judgeUserId: judgeId })).ok).toBe(true);
    // Assigning again changes nothing and writes no second row.
    expect((await assignJudge(organiser, { submissionId: submission.id, judgeUserId: judgeId })).ok).toBe(true);
    expect((await unassignJudge(organiser, { submissionId: submission.id, judgeUserId: judgeId })).ok).toBe(true);

    expect(await auditRows(event.id, "JUDGE_ASSIGNED")).toEqual([expect.objectContaining({ targetType: "User", targetId: judgeId, metadata: expect.objectContaining({ submissionId: submission.id }) })]);
    expect(await auditRows(event.id, "JUDGE_UNASSIGNED")).toEqual([expect.objectContaining({ targetType: "User", targetId: judgeId })]);
  });

  it("audits award winners, flagging changes after results are published", async () => {
    const event = await createEvent();
    const organiser = await resolveJudgingOrganiser(organiserId, orgSlug, event.id);
    if (!organiser) throw new Error("organiser context missing");
    const submission = await submittedProject(event, organiser);
    const runnerUp = await submittedProject(event, organiser);
    expect((await createJudgingCriterion(organiser, { name: "Impact", description: "", weight: 1, maxScore: 5 })).ok).toBe(true);
    expect((await setJudgingStatus(organiser, "OPEN")).ok).toBe(true);
    expect((await setJudgingStatus(organiser, "CLOSED")).ok).toBe(true);
    const award = await createEventAward(organiser, { name: "Overall", description: "" });
    if (!award.ok) throw new Error(award.error);
    expect((await setAwardWinner(organiser, { awardId: award.data.id, submissionId: runnerUp.id, place: 1 })).ok).toBe(true);
    // Replacing the first place records who held it.
    expect((await setAwardWinner(organiser, { awardId: award.data.id, submissionId: submission.id, place: 1 })).ok).toBe(true);
    expect((await publishResults(organiser)).ok).toBe(true);
    expect((await removeAwardWinner(organiser, { awardId: award.data.id, place: 1 })).ok).toBe(true);

    expect(await auditRows(event.id, "AWARD_WINNER_SET")).toEqual([
      expect.objectContaining({ targetId: runnerUp.id, metadata: expect.objectContaining({ replacedSubmissionId: null, previousPlace: null }) }),
      expect.objectContaining({ targetType: "Submission", targetId: submission.id, metadata: expect.objectContaining({ awardId: award.data.id, place: 1, resultsPublished: false, replacedSubmissionId: runnerUp.id }) }),
    ]);
    expect(await auditRows(event.id, "AWARD_WINNER_REMOVED")).toEqual([
      expect.objectContaining({ targetId: submission.id, metadata: expect.objectContaining({ awardId: award.data.id, place: 1, resultsPublished: true }) }),
    ]);
  });
});
