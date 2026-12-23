import { randomUUID } from "node:crypto";
import { EventPermission, EventStatus, JudgingStatus, MembershipRole, RegistrationMode, RsvpStatus, SoloPolicy, SubmissionStatus, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { judgingCacheStats, resetJudgingCache } from "@/lib/judgingCache";
import { resolveJudgeContext, resolveJudgingOrganiser, type JudgeContext, type JudgingOrganiserContext } from "@/lib/judgingAccess";
import {
  assignJudge,
  createEventAward,
  createJudgingCriterion,
  deleteJudgingCriterion,
  disqualifySubmission,
  loadJudgeProgress,
  loadJudgingResults,
  loadJudgingResultsPage,
  loadPublicResults,
  publishResults,
  reinstateSubmission,
  reorderJudgingCriteria,
  resolveEntrantForUser,
  saveJudgeScores,
  searchAwardCandidates,
  setAwardWinner,
  setJudgingStatus,
  setScoreNormalization,
  submitJudgeReview,
  submitSubmission,
  unassignJudge,
  updateJudgingCriterion,
  updateJudgingSettings,
  withdrawSubmission,
} from "@/lib/core/judging";
import { applyAutoAssignment, loadJudgingProgress, loadJudgingProgressPage, previewAutoAssignment, setReviewsPerProject } from "@/lib/core/judgingOps";
import { organiserRenameTeam, resolveOrganiserEvent } from "@/lib/core/teams";
import { deleteRsvpForUser, restoreRsvpForUser, updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";

/*
 * The organiser judging aggregates are cached (lib/judgingCache.ts,
 * docs/PERFORMANCE.md). Each test warms the cache, proves the next read is a
 * hit, makes one change through the same core the Server Action or mobile
 * route uses (or, for changes outside judging, the way those features write),
 * and checks the very next read shows it. Then: the cache never answers for
 * another organisation, a judge, or the public.
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `judging-cache-${suffix}`;
const otherOrgSlug = `judging-cache-other-${suffix}`;
const HOUR = 3_600_000;
const users: Record<"owner" | "admin" | "j1" | "j2" | "j3" | "entrant" | "otherOwner" | "member", string> = { owner: "", admin: "", j1: "", j2: "", j3: "", entrant: "", otherOwner: "", member: "" };
let organisationId = "";
let otherOrganisationId = "";

async function createEvent(orgId: string, judgingStatus: JudgingStatus, window: "open" | "closed" = "closed"): Promise<Event> {
  const now = Date.now();
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Judging cache ${suffix}`,
      slug: `jc-${suffix}-${randomUUID().slice(0, 8)}`,
      startDateTime: new Date(now + 24 * HOUR),
      endDateTime: new Date(now + 48 * HOUR),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      registrationMode: RegistrationMode.TEAM,
      teamMaxSize: 4,
      soloPolicy: SoloPolicy.SOLO_ALLOWED,
      submissionsEnabled: true,
      submissionsOpenAt: new Date(now - 2 * HOUR),
      submissionsCloseAt: window === "open" ? new Date(now + 2 * HOUR) : new Date(now - HOUR),
      judgingStatus,
      page: { create: { isPublished: true } },
    },
  });
}

async function teamProject(event: Event, name: string, title: string) {
  const team = await prisma.team.create({ data: { eventId: event.id, name, nameKey: name.toLowerCase(), status: RsvpStatus.CONFIRMED, joinToken: randomUUID(), manageTokenHash: randomUUID() } });
  const guestEmail = `${randomUUID().slice(0, 8)}-${suffix}@example.test`;
  await prisma.rSVP.create({ data: { eventId: event.id, teamId: team.id, guestName: `${name} lead`, guestEmail, attendeeKey: `guest:${guestEmail}`, status: RsvpStatus.CONFIRMED } });
  const submission = await prisma.submission.create({ data: { eventId: event.id, teamId: team.id, title, status: SubmissionStatus.SUBMITTED, submittedAt: new Date() } });
  return { teamId: team.id, submissionId: submission.id };
}

async function soloProject(event: Event, guestName: string, title: string) {
  const guestEmail = `${randomUUID().slice(0, 8)}-${suffix}@example.test`;
  const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, guestName, guestEmail, attendeeKey: `guest:${guestEmail}`, status: RsvpStatus.CONFIRMED } });
  const submission = await prisma.submission.create({ data: { eventId: event.id, rsvpId: rsvp.id, title, status: SubmissionStatus.SUBMITTED, submittedAt: new Date() } });
  return { rsvpId: rsvp.id, submissionId: submission.id };
}

async function organiserFor(event: Event, slug = orgSlug, userId = users.owner): Promise<JudgingOrganiserContext> {
  const ctx = await resolveJudgingOrganiser(userId, slug, event.id);
  if (!ctx) throw new Error("organiser context missing");
  return ctx;
}

async function judgeFor(event: Event, userId: string): Promise<JudgeContext> {
  const ctx = await resolveJudgeContext(userId, orgSlug, event.id);
  if (!ctx) throw new Error("judge context missing");
  return ctx;
}

/** Read twice: the second read must come from the cache, so the change below is what makes the next read differ. */
async function warm<T>(read: () => Promise<T>): Promise<T> {
  await read();
  const before = judgingCacheStats().hits;
  const value = await read();
  expect(judgingCacheStats().hits).toBeGreaterThan(before);
  return value;
}

function expectOk(result: { ok: boolean; error?: string }) {
  if (!result.ok) throw new Error(result.error ?? "refused");
}

const row = async (ctx: JudgingOrganiserContext, submissionId: string) => (await loadJudgingResults(ctx))!.rows.find((entry) => entry.submissionId === submissionId);
const judgeRow = async (ctx: JudgingOrganiserContext, userId: string) => (await loadJudgeProgress(ctx))?.find((entry) => entry.userId === userId);

async function belowTarget(ctx: JudgingOrganiserContext, submissionId: string) {
  const result = await loadJudgingProgressPage(ctx, { section: "below-target", page: 1 });
  return result?.section === "below-target" ? result.page.rows.find((entry) => entry.submissionId === submissionId) : undefined;
}

describe.sequential("judging aggregate cache", () => {
  let open: Event;
  let ctx: JudgingOrganiserContext;
  let criterionId = "";
  let alpha: { teamId: string; submissionId: string };
  let beta: { teamId: string; submissionId: string };
  let solo: { rsvpId: string; submissionId: string };

  beforeAll(async () => {
    // Production caches events from JUDGING_CACHE_MIN_PROJECTS projects; these events are small.
    resetJudgingCache(undefined, { minProjects: 0 });
    const [org, other] = await Promise.all([
      prisma.organisation.create({ data: { name: `Judging cache ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Judging cache other ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = other.id;
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      const user = await prisma.user.create({ data: { name: `User ${key}`, email: `${key}-${suffix}@example.test`, emailVerified: new Date() } });
      users[key] = user.id;
    }
    await prisma.membership.createMany({
      data: [
        { userId: users.owner, organisationId, role: MembershipRole.OWNER },
        { userId: users.admin, organisationId, role: MembershipRole.ADMIN },
        { userId: users.member, organisationId, role: MembershipRole.MEMBER },
        { userId: users.otherOwner, organisationId: otherOrganisationId, role: MembershipRole.OWNER },
      ],
    });

    open = await createEvent(organisationId, JudgingStatus.OPEN);
    await prisma.eventCollaborator.createMany({ data: [users.j1, users.j2, users.j3].map((userId) => ({ eventId: open.id, userId, permissions: [EventPermission.JUDGE] })) });
    criterionId = (await prisma.judgingCriterion.create({ data: { eventId: open.id, name: "Impact", weight: 1, maxScore: 10 } })).id;
    alpha = await teamProject(open, `Alpha ${suffix.slice(0, 6)}`, "Alpha project");
    beta = await teamProject(open, `Beta ${suffix.slice(0, 6)}`, "Beta project");
    solo = await soloProject(open, "Solo Person", "Solo project");
    ctx = await organiserFor(open);
  });

  afterAll(async () => {
    resetJudgingCache();
    for (const id of [organisationId, otherOrganisationId]) if (id) await prisma.organisation.delete({ where: { id } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.$disconnect();
  });

  describe("every judging write reaches the next read", () => {
    it("a judge's saved scores, then their submitted review (web and mobile share these cores)", async () => {
      const judge = await judgeFor(open, users.j1);
      expect((await warm(() => belowTarget(ctx, alpha.submissionId)))?.inProgress).toBe(0);
      expectOk(await saveJudgeScores(judge, { submissionId: alpha.submissionId, scores: [{ criterionId, score: 7 }] }));
      expect((await belowTarget(ctx, alpha.submissionId))?.inProgress).toBe(1);

      expect((await warm(() => row(ctx, alpha.submissionId)))?.judgesCounted).toBe(0);
      expect((await warm(() => judgeRow(ctx, users.j1)))?.reviewsSubmitted).toBe(0);
      expectOk(await submitJudgeReview(judge, { submissionId: alpha.submissionId, comment: "", submit: true }));
      expect(await row(ctx, alpha.submissionId)).toMatchObject({ judgesCounted: 1, rawScore: 70 });
      expect((await judgeRow(ctx, users.j1))?.reviewsSubmitted).toBe(1);

      // A changed score after submitting moves the ranking too.
      await warm(() => row(ctx, alpha.submissionId));
      expectOk(await saveJudgeScores(judge, { submissionId: alpha.submissionId, scores: [{ criterionId, score: 3 }] }));
      expect(await row(ctx, alpha.submissionId)).toMatchObject({ rawScore: 30 });
    });

    it("assigning and unassigning a judge", async () => {
      expect((await warm(() => belowTarget(ctx, beta.submissionId)))?.assigned).toBe(0);
      expect((await warm(() => judgeRow(ctx, users.j2)))?.assigned).toBe(0);
      expectOk(await assignJudge(ctx, { judgeUserId: users.j2, submissionId: beta.submissionId }));
      expect((await belowTarget(ctx, beta.submissionId))?.assigned).toBe(1);
      expect((await judgeRow(ctx, users.j2))?.assigned).toBe(1);
      await warm(() => belowTarget(ctx, beta.submissionId));
      expectOk(await unassignJudge(ctx, { judgeUserId: users.j2, submissionId: beta.submissionId }));
      expect((await belowTarget(ctx, beta.submissionId))?.assigned).toBe(0);
    });

    it("automatic assignment", async () => {
      const judgeUserIds = [users.j1, users.j2, users.j3];
      await warm(() => belowTarget(ctx, solo.submissionId));
      const preview = await previewAutoAssignment(ctx, { perProject: 2, mode: "keep", judgeUserIds });
      if (!preview.ok) throw new Error(preview.error);
      expectOk(await applyAutoAssignment(ctx, { perProject: 2, mode: "keep", judgeUserIds, fingerprint: preview.data.fingerprint }));
      expect((await belowTarget(ctx, solo.submissionId))?.assigned).toBe(2);
      // It also switched judges to their assigned projects and set the target.
      expect((await loadJudgingProgress(ctx))?.summary).toMatchObject({ judgesSeeAll: false, target: 2 });
    });

    it("the review target and the judges-see-all setting", async () => {
      await warm(() => loadJudgingProgress(ctx));
      expectOk(await setReviewsPerProject(ctx, 3));
      expect((await loadJudgingProgress(ctx))?.summary.target).toBe(3);
      await warm(() => loadJudgingProgress(ctx));
      const event = await prisma.event.findUniqueOrThrow({ where: { id: open.id } });
      expectOk(
        await updateJudgingSettings(ctx, {
          submissionsEnabled: true,
          submissionsOpenAt: event.submissionsOpenAt!.toISOString(),
          submissionsCloseAt: event.submissionsCloseAt!.toISOString(),
          judgesSeeAll: true,
          projectGalleryPublic: false,
        }),
      );
      expect((await loadJudgingProgress(ctx))?.summary.judgesSeeAll).toBe(true);
    });

    it("disqualifying and reinstating a project", async () => {
      expect((await warm(() => row(ctx, beta.submissionId)))?.status).toBe(SubmissionStatus.SUBMITTED);
      expectOk(await disqualifySubmission(ctx, { submissionId: beta.submissionId, reason: "Rules" }));
      expect(await row(ctx, beta.submissionId)).toMatchObject({ status: SubmissionStatus.DISQUALIFIED, rank: null });
      await warm(() => row(ctx, beta.submissionId));
      expectOk(await reinstateSubmission(ctx, beta.submissionId));
      expect((await row(ctx, beta.submissionId))?.status).toBe(SubmissionStatus.SUBMITTED);
    });

    it("the score method", async () => {
      expect((await warm(() => loadJudgingResultsPage(ctx)))?.scoreNormalization).toBe("RAW");
      expectOk(await setScoreNormalization(ctx, "ZSCORE"));
      expect((await loadJudgingResultsPage(ctx))?.scoreNormalization).toBe("ZSCORE");
      expectOk(await setScoreNormalization(ctx, "RAW"));
    });

    it("awards (not part of the aggregates, still a judging write)", async () => {
      await warm(() => searchAwardCandidates(ctx, { query: "" }));
      const award = await createEventAward(ctx, { name: "Best", description: "" });
      if (!award.ok) throw new Error(award.error);
      const misses = judgingCacheStats().misses;
      await searchAwardCandidates(ctx, { query: "" });
      expect(judgingCacheStats().misses).toBe(misses + 1);
      await warm(() => searchAwardCandidates(ctx, { query: "" }));
      expectOk(await setAwardWinner(ctx, { awardId: award.data.id, submissionId: alpha.submissionId, place: 1 }));
      await searchAwardCandidates(ctx, { query: "" });
      expect(judgingCacheStats().misses).toBe(misses + 2);
    });
  });

  describe("changes made outside the judging cores", () => {
    it("a team renamed by an organiser", async () => {
      const teams = await resolveOrganiserEvent(users.owner, orgSlug, open.id);
      if (!teams) throw new Error("no organiser event context");
      await warm(() => row(ctx, alpha.submissionId));
      expectOk(await organiserRenameTeam(teams, alpha.teamId, `Renamed ${suffix.slice(0, 6)}`));
      expect((await row(ctx, alpha.submissionId))?.entrantName).toBe(`Renamed ${suffix.slice(0, 6)}`);
    });

    it("a solo entrant's name edited by an organiser", async () => {
      // Entrant names show the first name and an initial.
      expect((await warm(() => row(ctx, solo.submissionId)))?.entrantName).toBe("Solo P.");
      expectOk(await updateRsvpRegistrationForUser(users.owner, { organisationSlug: orgSlug, eventId: open.id, rsvpId: solo.rsvpId, name: "Renamed Entrant", answers: {} }));
      expect((await row(ctx, solo.submissionId))?.entrantName).toBe("Renamed E.");
    });

    it("a registration removed (its project goes with it) and restored with Undo", async () => {
      await warm(() => row(ctx, solo.submissionId));
      const deleted = await deleteRsvpForUser(users.owner, { organisationSlug: orgSlug, eventId: open.id, rsvpId: solo.rsvpId });
      if (!deleted.ok || !deleted.data) throw new Error(deleted.ok ? "no undo" : deleted.error);
      expect(await row(ctx, solo.submissionId)).toBeUndefined();
      await warm(() => loadJudgingResults(ctx));
      expectOk(await restoreRsvpForUser(users.owner, { organisationSlug: orgSlug, undoId: deleted.data.undoId }));
      expect(await row(ctx, solo.submissionId)).toBeDefined();
    });

    it("a judge's grant revoked, and given back", async () => {
      expect((await warm(() => row(ctx, alpha.submissionId)))?.judgesCounted).toBe(1);
      expect((await warm(() => judgeRow(ctx, users.j1)))?.reviewsSubmitted).toBe(1);
      await prisma.eventCollaborator.deleteMany({ where: { eventId: open.id, userId: users.j1 } });
      expect((await row(ctx, alpha.submissionId))?.judgesCounted).toBe(0);
      // A revoked judge stays listed for the record, with nothing counted.
      expect(await judgeRow(ctx, users.j1)).toMatchObject({ reviewsSubmitted: 0, visible: 0 });
      await prisma.eventCollaborator.create({ data: { eventId: open.id, userId: users.j1, permissions: [EventPermission.JUDGE] } });
      expect((await row(ctx, alpha.submissionId))?.judgesCounted).toBe(1);
    });

    it("an admin's review stops counting when they are no longer an admin", async () => {
      const admin = await judgeFor(open, users.admin);
      expectOk(await saveJudgeScores(admin, { submissionId: beta.submissionId, scores: [{ criterionId, score: 5 }] }));
      expectOk(await submitJudgeReview(admin, { submissionId: beta.submissionId, comment: "", submit: true }));
      expect((await warm(() => row(ctx, beta.submissionId)))?.judgesCounted).toBe(1);
      await prisma.membership.update({ where: { userId_organisationId: { userId: users.admin, organisationId } }, data: { role: MembershipRole.MEMBER } });
      expect((await row(ctx, beta.submissionId))?.judgesCounted).toBe(0);
      await prisma.membership.update({ where: { userId_organisationId: { userId: users.admin, organisationId } }, data: { role: MembershipRole.ADMIN } });
    });

    it("a judge registering on the entrant they reviewed (conflict of interest)", async () => {
      expect((await warm(() => row(ctx, beta.submissionId)))?.judgesCounted).toBe(1);
      await prisma.rSVP.create({ data: { eventId: open.id, userId: users.admin, teamId: beta.teamId, attendeeKey: `user:${users.admin}`, status: RsvpStatus.CONFIRMED } });
      expect((await row(ctx, beta.submissionId))?.judgesCounted).toBe(0);
    });

    it("stale reviews follow the clock of each request while the model is cached", async () => {
      const now = new Date();
      // The judge's partial scores on the solo project were saved moments ago.
      const judge = await judgeFor(open, users.j3);
      await prisma.judgeAssignment.createMany({ data: [{ eventId: open.id, judgeUserId: users.j3, submissionId: solo.submissionId }], skipDuplicates: true });
      expectOk(await saveJudgeScores(judge, { submissionId: solo.submissionId, scores: [{ criterionId, score: 4 }] }));
      expect((await warm(() => loadJudgingProgress(ctx, now)))?.stale.total).toBe(0);
      const hits = judgingCacheStats().hits;
      const later = await loadJudgingProgress(ctx, new Date(now.getTime() + 7 * 24 * HOUR));
      expect(judgingCacheStats().hits).toBe(hits + 1);
      expect(later?.stale.rows.map((entry) => entry.judgeUserId)).toContain(users.j3);
    });
  });

  it("rubric changes and entrant submissions before judging opens", async () => {
    const event = await createEvent(organisationId, JudgingStatus.NOT_STARTED, "open");
    const owner = await organiserFor(event);
    const first = await createJudgingCriterion(owner, { name: "First", weight: 1, maxScore: 10 });
    if (!first.ok) throw new Error(first.error);
    const criteria = async () => (await loadJudgingResults(owner))!.criteria.map((entry) => `${entry.name}:${entry.weight}`);

    await warm(criteria);
    const second = await createJudgingCriterion(owner, { name: "Second", weight: 2, maxScore: 10 });
    if (!second.ok) throw new Error(second.error);
    expect(await criteria()).toEqual(["First:1", "Second:2"]);
    await warm(criteria);
    expectOk(await updateJudgingCriterion(owner, second.data.id, { name: "Second", weight: 3, maxScore: 10 }));
    expect(await criteria()).toEqual(["First:1", "Second:3"]);
    await warm(criteria);
    expectOk(await reorderJudgingCriteria(owner, [second.data.id, first.data.id]));
    expect(await criteria()).toEqual(["Second:3", "First:1"]);
    await warm(criteria);
    expectOk(await deleteJudgingCriterion(owner, first.data.id));
    expect(await criteria()).toEqual(["Second:3"]);

    // An entrant submits and withdraws.
    await prisma.rSVP.create({ data: { eventId: event.id, userId: users.entrant, attendeeKey: `user:${users.entrant}`, status: RsvpStatus.CONFIRMED } });
    const entrant = await resolveEntrantForUser(users.entrant, event.id);
    if (!entrant) throw new Error("entrant missing");
    const projects = async () => (await loadJudgingResults(owner))!.rows.length;
    expect(await warm(projects)).toBe(0);
    expectOk(await submitSubmission(entrant, { title: "Entrant project", summary: "A project.", repoUrl: "https://github.com/example/project" }));
    expect(await projects()).toBe(1);
    await warm(projects);
    expectOk(await withdrawSubmission(entrant));
    expect(await projects()).toBe(0);
  });

  describe("permission separation", () => {
    it("serves an event's aggregates only to that organisation's owners and admins", async () => {
      await warm(() => loadJudgingResults(ctx));
      // Another organisation's owner can't resolve the event, nor read it with a forged context.
      expect(await resolveJudgingOrganiser(users.otherOwner, orgSlug, open.id)).toBeNull();
      expect(await resolveJudgingOrganiser(users.otherOwner, otherOrgSlug, open.id)).toBeNull();
      const forged = { ...ctx, userId: users.otherOwner, organisationId: otherOrganisationId, orgSlug: otherOrgSlug };
      expect(await loadJudgingResults(forged)).toBeNull();
      expect(await loadJudgingResultsPage(forged)).toBeNull();
      expect(await loadJudgingProgress(forged)).toBeNull();
      expect(await loadJudgeProgress(forged)).toBeNull();
      // Judges and plain members never get an organiser context.
      expect(await resolveJudgingOrganiser(users.j1, orgSlug, open.id)).toBeNull();
      expect(await resolveJudgingOrganiser(users.member, orgSlug, open.id)).toBeNull();
      // Every owner and admin of the event's organisation shares the same aggregates.
      const admin = await organiserFor(open, orgSlug, users.admin);
      const hits = judgingCacheStats().hits;
      expect(await loadJudgingResults(admin)).toBe(await loadJudgingResults(ctx));
      expect(judgingCacheStats().hits).toBeGreaterThan(hits);
    });

    it("keeps events apart: another event's writes leave it cached, its own come through", async () => {
      const other = await createEvent(otherOrganisationId, JudgingStatus.OPEN);
      await prisma.judgingCriterion.create({ data: { eventId: other.id, name: "Impact", weight: 1, maxScore: 10 } });
      await soloProject(other, "Elsewhere", "Other project");
      const otherCtx = await organiserFor(other, otherOrgSlug, users.otherOwner);
      const otherRows = await warm(() => loadJudgingResults(otherCtx));
      expectOk(await disqualifySubmission(ctx, { submissionId: alpha.submissionId, reason: "Rules" }));
      const hits = judgingCacheStats().hits;
      expect(await loadJudgingResults(otherCtx)).toBe(otherRows);
      expect(judgingCacheStats().hits).toBe(hits + 1);
      expect((await row(ctx, alpha.submissionId))?.status).toBe(SubmissionStatus.DISQUALIFIED);
      expect((await loadJudgingResults(otherCtx))!.rows.map((entry) => entry.title)).toEqual(["Other project"]);
    });

    it("never puts scores or ranks on the public results, even with the ranking cached", async () => {
      await warm(() => loadJudgingResults(ctx));
      expectOk(await setJudgingStatus(ctx, "CLOSED"));
      expectOk(await publishResults(ctx));
      await warm(() => loadJudgingResults(ctx));
      const published = await loadPublicResults(open.id);
      expect(published).not.toBeNull();
      expect(JSON.stringify(published)).not.toMatch(/rawScore|adjustedScore|judgesCounted|"rank"|countedReviewKeys/);
      expect((await loadJudgingResults(ctx))?.resultsPublishedAt).not.toBeNull();
    });
  });
});
