import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, type SpeakerProposalStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import {
  PROPOSAL_REVIEW_AUDIT,
  deleteProposalReview,
  listProposalsForReview,
  loadProposalForReview,
  proposalReviewCounts,
  resolveProposalReviewer,
  saveProposalReview,
  type ReviewContext,
} from "@/lib/core/proposalReviews";
import { createSpeakerCall, withdrawSpeakerProposal } from "@/lib/core/speakerCalls";
import { deleteProposalReviewAction, saveProposalReviewAction } from "@/app/actions/proposal-reviews";
import { GET as proposalsCsv } from "@/app/api/exports/events/[eventId]/proposals/route";
import { DEFAULT_REVIEW_FILTERS, type ReviewListFilters } from "@/lib/proposalReview";

/*
 * Proposal review (docs/SPEAKER_CALL.md, "Reviewing proposals"): who may
 * review, what each viewer sees (never their own proposals, never withdrawn
 * ones or contact details for reviewers, no names with anonymous review,
 * only their own scores), writing and removing reviews under the proposal
 * lock, the filters, and the organiser CSV.
 */

const suffix = randomUUID().replace(/-/g, "");
const DAY = 86_400_000;
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
const users: Record<string, string> = {};
const userIds: string[] = [];
let eventCounter = 0;

const LABELS = ["owner", "admin", "member", "memberReviewer", "reviewer", "reviewer2", "checkIn", "manager", "managerExports", "ownerB"] as const;

async function makeEvent(organisationId: string) {
  eventCounter += 1;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Review event ${eventCounter}`,
      slug: `review-event-${eventCounter}-${suffix}`,
      startDateTime: new Date(Date.now() + 30 * DAY),
      endDateTime: new Date(Date.now() + 30 * DAY + 8 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
}

const target = (event: { id: string }, orgSlug = orgASlug) => ({ organisationSlug: orgSlug, eventId: event.id });

type Seeded = {
  event: { id: string; slug: string; title: string };
  callId: string;
  formats: Array<{ id: string; name: string }>;
  fields: { email: string; topic: string };
  ids: Record<string, string>;
};

let proposalCounter = 0;

/**
 * An event with a call, two reviewers on it, questions (one EMAIL, one TEXT)
 * and proposals in every interesting state.
 */
async function seed(options: { anonymous?: boolean } = {}): Promise<Seeded> {
  const event = await makeEvent(orgAId);
  const created = await createSpeakerCall(users.owner, target(event));
  if (!created.ok) throw new Error(created.error);
  const callId = created.data!.callId;
  await prisma.speakerCall.update({ where: { id: callId }, data: { status: "OPEN", anonymousReview: options.anonymous ?? false } });
  const formats = await prisma.speakerCallFormat.findMany({ where: { callId }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } });
  const email = await prisma.speakerCallField.create({ data: { callId, key: "contact", label: "Backup email", type: RegistrationFieldType.EMAIL, sortOrder: 1 } });
  const topic = await prisma.speakerCallField.create({ data: { callId, key: "topic", label: "Topic area", type: RegistrationFieldType.TEXT, sortOrder: 2 } });
  await prisma.eventCollaborator.createMany({
    data: [
      { eventId: event.id, userId: users.reviewer, permissions: [EventPermission.REVIEW_PROPOSALS] },
      { eventId: event.id, userId: users.reviewer2, permissions: [EventPermission.REVIEW_PROPOSALS] },
      { eventId: event.id, userId: users.memberReviewer, permissions: [EventPermission.REVIEW_PROPOSALS] },
      { eventId: event.id, userId: users.checkIn, permissions: [EventPermission.CHECK_IN] },
    ],
  });
  const make = async (title: string, data: { status?: SpeakerProposalStatus; userId?: string; submitterEmail?: string; submitterName?: string; coSpeakerEmail?: string; formatIndex?: number; level?: "BEGINNER" | "ADVANCED"; daysAgo?: number } = {}) => {
    proposalCounter += 1;
    const submittedAt = new Date(Date.now() - (data.daysAgo ?? proposalCounter) * 60_000);
    const row = await prisma.speakerProposal.create({
      data: {
        callId,
        title,
        abstract: `${title} abstract`,
        details: `${title} details`,
        formatId: formats[data.formatIndex ?? 0]!.id,
        level: data.level ?? null,
        status: data.status ?? "SUBMITTED",
        submitterName: data.submitterName ?? `Speaker ${proposalCounter}`,
        submitterEmail: data.submitterEmail ?? `speaker-${proposalCounter}-${suffix}@example.test`,
        userId: data.userId ?? null,
        submittedAt,
        createdAt: submittedAt,
        withdrawnAt: data.status === "WITHDRAWN" ? new Date() : null,
        speakers: data.coSpeakerEmail ? { create: [{ name: "Co Speaker", email: data.coSpeakerEmail, sortOrder: 1 }] } : undefined,
        answers: { create: [{ fieldId: email.id, valueText: `backup-${proposalCounter}@example.test` }, { fieldId: topic.id, valueText: "Repair" }] },
      },
    });
    return row.id;
  };
  const ids = {
    open: await make("Open talk", { submitterName: "Robin Visible", level: "BEGINNER" }),
    workshop: await make("Workshop on soldering", { formatIndex: 1, level: "ADVANCED" }),
    accepted: await make("Accepted talk", { status: "ACCEPTED" }),
    withdrawn: await make("Withdrawn talk", { status: "WITHDRAWN" }),
    draft: await make("Draft talk", { status: "DRAFT" }),
    // The reviewer's own: by account, by address (signed out) and as a co-speaker.
    reviewerAccount: await make("Reviewer's account talk", { userId: users.reviewer }),
    reviewerAddress: await make("Reviewer's address talk", { submitterEmail: `pr-reviewer-${suffix}@example.test` }),
    reviewerCoSpeaker: await make("Reviewer co-speaks", { coSpeakerEmail: `pr-reviewer-${suffix}@example.test` }),
    // The owner's own.
    ownerOwn: await make("Owner's own talk", { submitterEmail: `pr-owner-${suffix}@example.test` }),
  };
  return { event, callId, formats, fields: { email: email.id, topic: topic.id }, ids };
}

async function reviewer(userId: string, event: { id: string }, orgSlug = orgASlug): Promise<ReviewContext> {
  const ctx = await resolveProposalReviewer(userId, target(event, orgSlug));
  if (!ctx) throw new Error("no review access");
  return ctx;
}

const filters = (overrides: Partial<ReviewListFilters> = {}): ReviewListFilters => ({ ...DEFAULT_REVIEW_FILTERS, ...overrides });

async function titles(ctx: ReviewContext, overrides: Partial<ReviewListFilters> = {}) {
  return (await listProposalsForReview(ctx, filters(overrides))).rows.map((row) => row.title).sort();
}

describe.sequential("proposal review", () => {
  beforeAll(async () => {
    orgASlug = `pr-a-${suffix}`;
    orgBSlug = `pr-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Review org A", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Review org B", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    for (const label of LABELS) {
      // The reviewer's account email has capitals: matching ignores case.
      const email = label === "reviewer" ? `PR-Reviewer-${suffix}@Example.test` : `pr-${label.toLowerCase()}-${suffix}@example.test`;
      const user = await prisma.user.create({ data: { name: `Pr ${label}`, email, emailVerified: new Date() } });
      users[label] = user.id;
      userIds.push(user.id);
    }
    const manageRole = await prisma.organisationRole.create({ data: { organisationId: orgAId, name: `Programme ${suffix}`, permissions: ["events.manage"] } });
    const exportRole = await prisma.organisationRole.create({ data: { organisationId: orgAId, name: `Programme exports ${suffix}`, permissions: ["events.manage", "exports.attendees"] } });
    await prisma.membership.createMany({
      data: [
        { userId: users.owner, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: users.admin, organisationId: orgAId, role: MembershipRole.ADMIN },
        { userId: users.member, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: users.memberReviewer, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: users.manager, organisationId: orgAId, role: MembershipRole.MEMBER, customRoleId: manageRole.id },
        { userId: users.managerExports, organisationId: orgAId, role: MembershipRole.MEMBER, customRoleId: exportRole.id },
        { userId: users.ownerB, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("access", () => {
    it("opens review to events.manage and the event's REVIEW_PROPOSALS grant only", async () => {
      const { event } = await seed();
      for (const label of ["owner", "admin", "manager", "managerExports"] as const) {
        expect((await resolveProposalReviewer(users[label]!, target(event)))?.organiser).toBe(true);
      }
      for (const label of ["reviewer", "reviewer2", "memberReviewer"] as const) {
        expect((await resolveProposalReviewer(users[label]!, target(event)))?.organiser).toBe(false);
      }
      for (const label of ["member", "checkIn", "ownerB"] as const) {
        expect(await resolveProposalReviewer(users[label]!, target(event))).toBeNull();
      }
      expect(await resolveProposalReviewer(null, target(event))).toBeNull();
      // Another organisation's owner naming their own organisation and this event, and a malformed id.
      expect(await resolveProposalReviewer(users.ownerB!, target(event, orgBSlug))).toBeNull();
      expect(await resolveProposalReviewer(users.owner!, { organisationSlug: orgASlug, eventId: "x".repeat(65) })).toBeNull();
    });

    it("keeps a grant to its own event, and a removed grant applies at once", async () => {
      const first = await seed();
      const other = await makeEvent(orgAId);
      expect(await resolveProposalReviewer(users.reviewer!, target(other))).toBeNull();
      await prisma.eventCollaborator.deleteMany({ where: { eventId: first.event.id, userId: users.reviewer } });
      expect(await resolveProposalReviewer(users.reviewer!, target(first.event))).toBeNull();
      expect(await saveProposalReview(users.reviewer!, { ...target(first.event), proposalId: first.ids.open, review: { score: 4 } })).toMatchObject({ ok: false });
      expect(await prisma.proposalReview.count({ where: { proposalId: first.ids.open } })).toBe(0);
    });

    it("refuses wrong roles and other organisations when writing", async () => {
      const { event, ids } = await seed();
      for (const actor of [users.member, users.checkIn, users.ownerB, null]) {
        expect(await saveProposalReview(actor ?? null, { ...target(event), proposalId: ids.open, review: { score: 5 } })).toMatchObject({ ok: false });
      }
      expect(await saveProposalReview(users.ownerB!, { ...target(event, orgBSlug), proposalId: ids.open, review: { score: 5 } })).toMatchObject({ ok: false });
      expect(await prisma.proposalReview.count({ where: { proposalId: ids.open } })).toBe(0);
    });

    it("answers an event without a call with an empty list", async () => {
      const event = await makeEvent(orgAId);
      const ctx = await reviewer(users.owner!, event);
      expect(ctx.call).toBeNull();
      expect(await listProposalsForReview(ctx, filters())).toMatchObject({ rows: [], total: 0 });
      expect(await proposalReviewCounts(ctx)).toEqual({ visible: 0, toReview: 0 });
    });
  });

  describe("what each viewer sees", () => {
    it("never shows reviewers their own proposals, withdrawn ones or drafts", async () => {
      const { event, ids } = await seed();
      const ctx = await reviewer(users.reviewer!, event);
      expect(await titles(ctx)).toEqual(["Accepted talk", "Open talk", "Owner's own talk", "Workshop on soldering"]);
      // Asking for withdrawn proposals finds nothing for a reviewer.
      expect(await titles(ctx, { status: "WITHDRAWN" })).toEqual([]);
      for (const id of [ids.reviewerAccount, ids.reviewerAddress, ids.reviewerCoSpeaker, ids.withdrawn, ids.draft]) {
        expect(await loadProposalForReview(ctx, id)).toBeNull();
      }
      // Another reviewer sees the first reviewer's proposals.
      expect(await titles(await reviewer(users.reviewer2!, event))).toContain("Reviewer's account talk");
      // Without anonymous review, a reviewer's search matches co-speaker names as well.
      expect(await titles(await reviewer(users.reviewer2!, event), { q: "Co Speaker" })).toEqual(["Reviewer co-speaks"]);
    });

    it("shows organisers everything but drafts, with withdrawn ones on request and their own flagged", async () => {
      const { event, ids } = await seed();
      const ctx = await reviewer(users.owner!, event);
      expect(await titles(ctx)).toEqual(["Accepted talk", "Open talk", "Owner's own talk", "Reviewer co-speaks", "Reviewer's account talk", "Reviewer's address talk", "Workshop on soldering"]);
      expect(await titles(ctx, { status: "WITHDRAWN" })).toEqual(["Withdrawn talk"]);
      expect(await loadProposalForReview(ctx, ids.draft)).toBeNull();
      const own = await loadProposalForReview(ctx, ids.ownerOwn);
      expect(own).toMatchObject({ isOwn: true, canReview: false });
      const list = await listProposalsForReview(ctx, filters());
      expect(list.rows.find((row) => row.id === ids.ownerOwn)).toMatchObject({ isOwn: true, canReview: false });
      expect(list.rows.find((row) => row.id === ids.accepted)).toMatchObject({ isOwn: false, canReview: false });
      expect(await saveProposalReview(users.owner!, { ...target(event), proposalId: ids.ownerOwn, review: { score: 5 } })).toEqual({ ok: false, error: "You're a speaker on this proposal, so you can't review it." });
    });

    it("hides contact details from reviewers and shows them to organisers", async () => {
      const { event, ids } = await seed();
      const asReviewer = await loadProposalForReview(await reviewer(users.reviewer!, event), ids.open);
      expect(asReviewer?.speakers).toEqual([{ name: "Robin Visible", email: null }]);
      expect(asReviewer?.answers).toEqual([{ label: "Topic area", text: "Repair" }]);
      expect(JSON.stringify(asReviewer)).not.toContain("@example.test");
      const asOrganiser = await loadProposalForReview(await reviewer(users.owner!, event), ids.open);
      expect(asOrganiser?.speakers?.[0]).toMatchObject({ name: "Robin Visible", email: expect.stringContaining("@example.test") });
      expect(asOrganiser?.answers.map((answer) => answer.label)).toEqual(["Backup email", "Topic area"]);
    });

    it("hides speaker names from reviewers with anonymous review, and from their search", async () => {
      const { event, ids } = await seed({ anonymous: true });
      const ctx = await reviewer(users.reviewer!, event);
      expect(ctx.namesHidden).toBe(true);
      const list = await listProposalsForReview(ctx, filters());
      expect(list.rows.every((row) => row.speakerNames === null)).toBe(true);
      expect((await loadProposalForReview(ctx, ids.open))?.speakers).toBeNull();
      expect(JSON.stringify(list)).not.toContain("Robin Visible");
      expect(await titles(ctx, { q: "Robin Visible" })).toEqual([]);
      expect(await titles(ctx, { q: "soldering" })).toEqual(["Workshop on soldering"]);
      // Organisers keep the names and can search them.
      const organiser = await reviewer(users.owner!, event);
      expect(organiser.namesHidden).toBe(false);
      expect(await titles(organiser, { q: "robin visible" })).toEqual(["Open talk"]);
      // Co-speaker names too: searchable by organisers, never with names hidden.
      expect(await titles(ctx, { q: "co speaker" })).toEqual([]);
      expect(await titles(organiser, { q: "co speaker" })).toEqual(["Reviewer co-speaks"]);
      expect((await loadProposalForReview(organiser, ids.open))?.speakers?.[0]?.name).toBe("Robin Visible");
    });
  });

  describe("writing reviews", () => {
    it("saves one review per reviewer, edits it in place and audits ids only", async () => {
      const { event, ids } = await seed();
      const first = await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 4, recommendation: "ACCEPT", comment: "Private note about the talk" } });
      expect(first).toEqual({ ok: true, data: { created: true } });
      const again = await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 2, recommendation: "", comment: "" } });
      expect(again).toEqual({ ok: true, data: { created: false } });
      const rows = await prisma.proposalReview.findMany({ where: { proposalId: ids.open } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ reviewerUserId: users.reviewer, score: 2, recommendation: null, comment: "" });
      const audits = await prisma.auditEvent.findMany({ where: { action: PROPOSAL_REVIEW_AUDIT.saved, targetId: ids.open } });
      expect(audits.map((row) => (row.metadata as { created: boolean }).created).sort()).toEqual([false, true]);
      expect(JSON.stringify(audits)).not.toContain("Private note");
    });

    it("validates the review", async () => {
      const { event, ids } = await seed();
      const bad = await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 9 } });
      expect(bad).toMatchObject({ ok: false, fieldErrors: { score: ["Choose a score from 1 to 5."] } });
      expect(await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 3, comment: "x".repeat(2001) } })).toMatchObject({ ok: false });
      expect(await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 3 }, reviewerUserId: users.reviewer2 })).toEqual({ ok: false, error: "Invalid request." });
      expect(await prisma.proposalReview.count({ where: { proposalId: ids.open } })).toBe(0);
    });

    it("refuses proposals a reviewer may not see exactly like missing ones", async () => {
      const { event, ids } = await seed();
      const other = await seed();
      const missing = { ok: false, error: "This proposal was not found." };
      for (const proposalId of [ids.reviewerAccount, ids.reviewerAddress, ids.reviewerCoSpeaker, ids.withdrawn, ids.draft, other.ids.open, "no-such-proposal"]) {
        expect(await saveProposalReview(users.reviewer!, { ...target(event), proposalId, review: { score: 3 } })).toEqual(missing);
      }
      // A decided proposal can be seen but no longer reviewed.
      expect(await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.accepted, review: { score: 3 } })).toEqual({ ok: false, error: "Reviews close once a proposal is withdrawn or decided." });
      expect(await saveProposalReview(users.owner!, { ...target(event), proposalId: ids.withdrawn, review: { score: 3 } })).toEqual({ ok: false, error: "Reviews close once a proposal is withdrawn or decided." });
      expect(await prisma.proposalReview.count({ where: { proposal: { callId: { in: [other.callId] } } } })).toBe(0);
    });

    it("shows reviewers only their own score, and organisers every review with the average", async () => {
      const { event, ids } = await seed();
      await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 5, recommendation: "ACCEPT", comment: "Reviewer one comment" } });
      await saveProposalReview(users.reviewer2!, { ...target(event), proposalId: ids.open, review: { score: 2, recommendation: "REJECT", comment: "Reviewer two comment" } });
      const asReviewer = await reviewer(users.reviewer!, event);
      const row = (await listProposalsForReview(asReviewer, filters())).rows.find((candidate) => candidate.id === ids.open);
      expect(row).toMatchObject({ myScore: 5, myRecommendation: "ACCEPT", summary: null });
      const detail = await loadProposalForReview(asReviewer, ids.open);
      expect(detail).toMatchObject({ reviews: null, summary: null, myReview: { score: 5, comment: "Reviewer one comment" } });
      expect(JSON.stringify(detail)).not.toContain("Reviewer two comment");

      const asOwner = await reviewer(users.owner!, event);
      const ownerRow = (await listProposalsForReview(asOwner, filters())).rows.find((candidate) => candidate.id === ids.open);
      expect(ownerRow?.summary).toEqual({ count: 2, average: 3.5, recommendations: { ACCEPT: 1, MAYBE: 0, REJECT: 1 }, notCounted: 0 });
      const ownerDetail = await loadProposalForReview(asOwner, ids.open);
      expect(ownerDetail?.reviews?.map((review) => [review.reviewerName, review.score, review.comment])).toEqual([
        ["Pr reviewer", 5, "Reviewer one comment"],
        ["Pr reviewer2", 2, "Reviewer two comment"],
      ]);
    });

    it("flags and leaves out a review whose reviewer became a co-speaker after writing it", async () => {
      const { event, ids } = await seed();
      await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 1, recommendation: "REJECT", comment: "Written before co-speaking" } });
      await saveProposalReview(users.reviewer2!, { ...target(event), proposalId: ids.open, review: { score: 4, recommendation: "ACCEPT", comment: "Still independent" } });
      // The speaker edits the proposal while it is submitted and adds the first reviewer's address
      // as a co-speaker: what updateSpeakerProposal's content write does (stored in lower case).
      await prisma.proposalSpeaker.create({ data: { proposalId: ids.open, name: "New co-speaker", email: `pr-reviewer-${suffix}@example.test`, sortOrder: 1 } });

      const asOwner = await reviewer(users.owner!, event);
      const row = (await listProposalsForReview(asOwner, filters())).rows.find((candidate) => candidate.id === ids.open);
      expect(row?.summary).toEqual({ count: 1, average: 4, recommendations: { ACCEPT: 1, MAYBE: 0, REJECT: 0 }, notCounted: 1 });
      const detail = await loadProposalForReview(asOwner, ids.open);
      expect(detail?.summary).toEqual({ count: 1, average: 4, recommendations: { ACCEPT: 1, MAYBE: 0, REJECT: 0 }, notCounted: 1 });
      expect(detail?.reviews?.map((review) => [review.reviewerName, review.notCounted])).toEqual([
        ["Pr reviewer", true],
        ["Pr reviewer2", false],
      ]);
      // The score sort uses the counted average.
      const byScore = (await listProposalsForReview(asOwner, filters({ sort: "score" }))).rows.map((candidate) => candidate.title);
      expect(byScore[0]).toBe("Open talk");

      // The new co-speaker now answers like a missing proposal, as for any of their own.
      const asFormerReviewer = await reviewer(users.reviewer!, event);
      expect(await loadProposalForReview(asFormerReviewer, ids.open)).toBeNull();
      expect(await titles(asFormerReviewer)).not.toContain("Open talk");

      // The CSV numbers leave it out too, and its comment is marked.
      identity.id = users.owner!;
      const response = await proposalsCsv(new Request(`http://localhost/api/exports/events/${event.id}/proposals?q=open%20talk`), { params: Promise.resolve({ eventId: event.id }) });
      const text = await response.text();
      expect(text).toContain("Pr reviewer (1, Reject, not counted: now a speaker on this proposal): Written before co-speaking");
      const header = text.split(/\r?\n/)[0]!.split(",");
      const line = text.trim().split(/\r?\n/)[1]!;
      expect(header.slice(10, 16)).toEqual(["Reviews", "Average score", "Accept", "Maybe", "Reject", "Reviews not counted"]);
      expect(line).toContain(",1,4.0,1,0,0,1,");
    });

    it("removes the viewer's own review only", async () => {
      const { event, ids } = await seed();
      await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 4 } });
      await saveProposalReview(users.reviewer2!, { ...target(event), proposalId: ids.open, review: { score: 3 } });
      expect(await deleteProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open })).toEqual({ ok: true });
      expect(await deleteProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open })).toEqual({ ok: false, error: "You haven't reviewed this proposal." });
      expect(await prisma.proposalReview.findMany({ where: { proposalId: ids.open }, select: { reviewerUserId: true } })).toEqual([{ reviewerUserId: users.reviewer2 }]);
      expect(await prisma.auditEvent.count({ where: { action: PROPOSAL_REVIEW_AUDIT.deleted, targetId: ids.open } })).toBe(1);
    });

    it("keeps one row when the same reviewer saves several times at once", async () => {
      const { event, ids } = await seed();
      const results = await Promise.all([1, 2, 3, 4, 5].map((score) => saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.workshop, review: { score } })));
      expect(results.every((result) => result.ok)).toBe(true);
      expect(results.filter((result) => result.ok && result.data?.created)).toHaveLength(1);
      expect(await prisma.proposalReview.count({ where: { proposalId: ids.workshop } })).toBe(1);
    });

    it("waits for a withdrawal holding the proposal lock, then refuses", async () => {
      const { event, ids } = await seed();
      let review: Promise<Awaited<ReturnType<typeof saveProposalReview>>> | null = null;
      await prisma.$transaction(async (tx) => {
        // What withdrawSpeakerProposal's update does: lock the row and change the status.
        await tx.$queryRaw`SELECT "id" FROM "SpeakerProposal" WHERE "id" = ${ids.open} FOR UPDATE`;
        await tx.speakerProposal.update({ where: { id: ids.open }, data: { status: "WITHDRAWN", withdrawnAt: new Date() } });
        review = saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 4 } });
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      // The review read the row only after the withdrawal committed.
      expect(await review!).toEqual({ ok: false, error: "This proposal was not found." });
      expect(await prisma.proposalReview.count({ where: { proposalId: ids.open } })).toBe(0);
      // And a withdrawal through the speaker's own handle closes reviews too.
      await prisma.speakerProposal.update({ where: { id: ids.workshop }, data: { userId: users.member } });
      expect(await withdrawSpeakerProposal({ kind: "own", userId: users.member!, proposalId: ids.workshop })).toEqual({ ok: true });
      expect(await saveProposalReview(users.owner!, { ...target(event), proposalId: ids.workshop, review: { score: 4 } })).toEqual({ ok: false, error: "Reviews close once a proposal is withdrawn or decided." });
    });

    it("works through the Server Actions for the signed-in reviewer", async () => {
      const { event, ids } = await seed();
      identity.id = users.member!;
      expect(await saveProposalReviewAction({ ...target(event), proposalId: ids.open, review: { score: 4 } })).toMatchObject({ ok: false });
      identity.id = users.memberReviewer!;
      expect(await saveProposalReviewAction({ ...target(event), proposalId: ids.open, review: { score: 4 } })).toEqual({ ok: true, data: { created: true } });
      expect(await deleteProposalReviewAction({ ...target(event), proposalId: ids.open })).toEqual({ ok: true });
    });

    it("deletes a reviewer's reviews with their account", async () => {
      const { event, ids } = await seed();
      const temp = await prisma.user.create({ data: { name: "Temporary reviewer", email: `pr-temp-${suffix}@example.test` } });
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: temp.id, permissions: [EventPermission.REVIEW_PROPOSALS] } });
      expect(await saveProposalReview(temp.id, { ...target(event), proposalId: ids.open, review: { score: 3, comment: "Gone soon" } })).toMatchObject({ ok: true });
      await prisma.user.delete({ where: { id: temp.id } });
      expect(await prisma.proposalReview.count({ where: { reviewerUserId: temp.id } })).toBe(0);
    });
  });

  describe("filters", () => {
    it("filters by review state, status, format and level, and sorts by score", async () => {
      const { event, ids, formats } = await seed();
      await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 2 } });
      await saveProposalReview(users.reviewer2!, { ...target(event), proposalId: ids.workshop, review: { score: 5 } });
      const ctx = await reviewer(users.reviewer!, event);
      expect(await titles(ctx, { review: "mine" })).toEqual(["Open talk"]);
      expect(await titles(ctx, { review: "todo" })).toEqual(["Owner's own talk", "Workshop on soldering"]);
      // Reviewers can't ask which proposals have no reviews at all.
      expect(await titles(ctx, { review: "none" })).toEqual(await titles(ctx));
      expect(await titles(ctx, { status: "ACCEPTED" })).toEqual(["Accepted talk"]);
      expect(await titles(ctx, { formatId: formats[1]!.id })).toEqual(["Workshop on soldering"]);
      expect(await titles(ctx, { level: "BEGINNER" })).toEqual(["Open talk"]);
      expect((await proposalReviewCounts(ctx))).toEqual({ visible: 4, toReview: 2 });

      const owner = await reviewer(users.owner!, event);
      expect(await titles(owner, { review: "none" })).toEqual(["Accepted talk", "Owner's own talk", "Reviewer co-speaks", "Reviewer's account talk", "Reviewer's address talk"]);
      // The owner's to-do list leaves out their own proposal.
      expect(await titles(owner, { review: "todo" })).not.toContain("Owner's own talk");
      const byScore = (await listProposalsForReview(owner, filters({ sort: "score" }))).rows.map((row) => row.title);
      expect(byScore.slice(0, 2)).toEqual(["Workshop on soldering", "Open talk"]);
      // A reviewer's score sort uses their own score.
      expect((await listProposalsForReview(ctx, filters({ sort: "score" }))).rows[0]?.title).toBe("Open talk");
    });

    it("finds the next proposal to review", async () => {
      const { event, ids } = await seed();
      const ctx = await reviewer(users.reviewer!, event);
      const detail = await loadProposalForReview(ctx, ids.open);
      expect(detail?.nextToReviewId).toBeTruthy();
      expect([ids.workshop, ids.ownerOwn]).toContain(detail!.nextToReviewId);
    });
  });

  describe("CSV", () => {
    const csv = (eventId: string, query = "") => proposalsCsv(new Request(`http://localhost/api/exports/events/${eventId}/proposals${query}`), { params: Promise.resolve({ eventId }) });

    it("downloads every proposal with emails, reviews and answers for organisers who may export", async () => {
      const { event, ids } = await seed();
      await saveProposalReview(users.reviewer!, { ...target(event), proposalId: ids.open, review: { score: 4, recommendation: "ACCEPT", comment: "Strong practical session" } });
      identity.id = users.owner!;
      const response = await csv(event.id);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const text = await response.text();
      expect(text).toContain("Proposal ID,Title,Status");
      expect(text).toContain("Backup email,Topic area");
      expect(text).toContain("Robin Visible");
      expect(text).toContain("Pr reviewer (4, Accept): Strong practical session");
      expect(text).not.toContain("Withdrawn talk");
      expect(text).not.toContain("Draft talk");
      const lines = text.trim().split(/\r?\n/);
      expect(lines.length).toBe(1 + 7);
      const audit = await prisma.auditEvent.findFirst({ where: { action: PROPOSAL_REVIEW_AUDIT.exported, targetId: event.id }, orderBy: { createdAt: "desc" } });
      expect(audit?.metadata).toMatchObject({ rows: 7, filters: "none" });

      const filtered = await (await csv(event.id, "?status=WITHDRAWN&q=withdrawn")).text();
      expect(filtered).toContain("Withdrawn talk");
      const filteredAudit = await prisma.auditEvent.findFirst({ where: { action: PROPOSAL_REVIEW_AUDIT.exported, targetId: event.id }, orderBy: { createdAt: "desc" } });
      expect(filteredAudit?.metadata).toMatchObject({ rows: 1, filters: "status,search" });
      expect(JSON.stringify(filteredAudit?.metadata)).not.toContain("withdrawn");
    });

    it("is an empty 404 for reviewers, members, organisers without export, other organisations and signed-out callers", async () => {
      const { event } = await seed();
      for (const actor of ["", users.reviewer, users.memberReviewer, users.member, users.manager, users.ownerB, users.checkIn]) {
        identity.id = actor ?? "";
        const response = await csv(event.id);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
      }
      identity.id = users.managerExports!;
      expect((await csv(event.id)).status).toBe(200);
      identity.id = users.owner!;
      expect((await csv("x".repeat(129))).status).toBe(404);
      expect((await csv("no-such-event")).status).toBe(404);
    });
  });
});
