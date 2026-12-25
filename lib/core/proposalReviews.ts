import "server-only";

import { EventPermission, Prisma, type ProposalDecision, type ProposalLevel, type ProposalRecommendation, type SpeakerProposalStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { DECIDABLE_STATUSES } from "@/lib/proposalDecisions";
import {
  HIDDEN_FROM_REVIEWERS,
  ORGANISER_ONLY_ANSWER_TYPES,
  PROPOSAL_CSV_HEADER,
  REVIEW_LIST_CAP,
  REVIEW_PAGE_SIZE,
  REVIEWABLE_PROPOSAL_STATUSES,
  answerText,
  isSpeakerOnProposal,
  proposalCsvRow,
  reviewerIsNowSpeaker,
  reviewInputSchema,
  sortProposalsForReview,
  summariseReviews,
  type ReviewListFilters,
  type ReviewSummary,
  type ReviewViewer,
} from "@/lib/proposalReview";

/*
 * Call for speakers, part 2: reviewing proposals (docs/SPEAKER_CALL.md,
 * roadmap 4.4). Shared by the review pages under
 * /dashboard/:orgSlug/event/:eventId/proposals, the thin Server Actions in
 * app/actions/proposal-reviews.ts and the CSV route
 * /api/exports/events/:eventId/proposals.
 *
 * Two kinds of viewer:
 * - Call organisers (`events.manage`: owners, admins, custom roles with it)
 *   see every proposal but drafts, with speaker names and emails, every
 *   review with its private comment, the averages and the CSV. They can't
 *   review a proposal they are a speaker on.
 * - Reviewers (the event's `REVIEW_PROPOSALS` grant) see submitted and
 *   decided proposals they are not a speaker on, never withdrawn ones, never
 *   an email address or an EMAIL/PHONE answer, and never another reviewer's
 *   score or comment. With anonymous review on, no speaker names either.
 *
 * A proposal a reviewer may not see answers exactly like a missing one.
 * Never log, audit or put in an error: comments, proposal text or emails.
 */

export const PROPOSAL_REVIEW_AUDIT = {
  saved: "PROPOSAL_REVIEW_SAVED",
  deleted: "PROPOSAL_REVIEW_DELETED",
  exported: "SPEAKER_PROPOSALS_EXPORTED",
} as const;

const NO_ACCESS = "You can't review proposals for this event.";
const NOT_FOUND = "This proposal was not found.";
const OWN_PROPOSAL = "You're a speaker on this proposal, so you can't review it.";
const NOT_REVIEWABLE = "Reviews close once a proposal is withdrawn or decided.";

class ReviewRefusal extends Error {}

const id = z.string().trim().min(1).max(64);
const eventTarget = z.object({ organisationSlug: z.string().trim().min(1).max(128), eventId: id });

/* ---------- Access ---------- */

export type ReviewContext = {
  userId: string;
  organisationId: string;
  organisationSlug: string;
  event: { id: string; title: string; slug: string; timezone: string };
  /** Holds `events.manage`: runs the call and sees every proposal and review. */
  organiser: boolean;
  viewer: ReviewViewer;
  call: { id: string; anonymousReview: boolean } | null;
  /** Speaker names are hidden from this viewer (anonymous review, reviewers only). */
  namesHidden: boolean;
};

/**
 * The viewer's review access to one event, or null. `events.manage` on the
 * event's organisation, or the exact `REVIEW_PROPOSALS` grant on this event
 * (a co-organiser grant, with or without a membership). Read from the
 * database on every call, so a removed grant applies at once.
 */
export async function resolveProposalReviewer(actorUserId: string | null, input: { organisationSlug: string; eventId: string }): Promise<ReviewContext | null> {
  if (!actorUserId) return null;
  const target = eventTarget.safeParse(input);
  if (!target.success) return null;
  const org = await prisma.organisation.findUnique({ where: { slug: target.data.organisationSlug }, select: { id: true, slug: true } });
  if (!org) return null;
  const event = await prisma.event.findFirst({
    where: { id: target.data.eventId, organisationId: org.id },
    select: { id: true, title: true, slug: true, timezone: true, speakerCall: { select: { id: true, anonymousReview: true } } },
  });
  if (!event) return null;
  const organiser = hasOrgPermission(await getMembership(actorUserId, org.id), "events.manage");
  if (!organiser) {
    const grant = await prisma.eventCollaborator.findFirst({ where: { eventId: event.id, userId: actorUserId, permissions: { has: EventPermission.REVIEW_PROPOSALS } }, select: { id: true } });
    if (!grant) return null;
  }
  const user = await prisma.user.findUnique({ where: { id: actorUserId }, select: { email: true } });
  const call = event.speakerCall;
  return {
    userId: actorUserId,
    organisationId: org.id,
    organisationSlug: org.slug,
    event: { id: event.id, title: event.title, slug: event.slug, timezone: event.timezone },
    organiser,
    viewer: { userId: actorUserId, email: user?.email?.trim().toLowerCase() || null },
    call: call ? { id: call.id, anonymousReview: call.anonymousReview } : null,
    namesHidden: Boolean(call?.anonymousReview) && !organiser,
  };
}

/** Conditions that leave out proposals the viewer is a speaker on (see `isSpeakerOnProposal`). */
function notSpeakerOn(viewer: ReviewViewer): Prisma.SpeakerProposalWhereInput[] {
  // `userId: { not }` alone would also drop proposals without an account (NULL).
  const parts: Prisma.SpeakerProposalWhereInput[] = [{ OR: [{ userId: null }, { userId: { not: viewer.userId } }] }];
  if (viewer.email) {
    parts.push({ NOT: { submitterEmail: { equals: viewer.email, mode: "insensitive" } } }, { speakers: { none: { email: { equals: viewer.email, mode: "insensitive" } } } });
  }
  return parts;
}

/** Every proposal of the call the viewer may see. */
function visibleWhere(ctx: ReviewContext & { call: NonNullable<ReviewContext["call"]> }): Prisma.SpeakerProposalWhereInput {
  if (ctx.organiser) return { callId: ctx.call.id, status: { not: "DRAFT" } };
  return { callId: ctx.call.id, status: { notIn: [...HIDDEN_FROM_REVIEWERS] }, AND: notSpeakerOn(ctx.viewer) };
}

function hasCall(ctx: ReviewContext): ctx is ReviewContext & { call: NonNullable<ReviewContext["call"]> } {
  return ctx.call !== null;
}

/** Proposals the viewer can still review: submitted, not reviewed by them, not their own. */
function toReviewWhere(ctx: ReviewContext): Prisma.SpeakerProposalWhereInput {
  return { status: { in: [...REVIEWABLE_PROPOSAL_STATUSES] }, reviews: { none: { reviewerUserId: ctx.userId } }, AND: notSpeakerOn(ctx.viewer) };
}

function filteredWhere(ctx: ReviewContext & { call: NonNullable<ReviewContext["call"]> }, filters: ReviewListFilters): Prisma.SpeakerProposalWhereInput {
  const and: Prisma.SpeakerProposalWhereInput[] = [visibleWhere(ctx)];
  // Withdrawn proposals are listed only when asked for (organisers: reviewers never see them).
  and.push(filters.status ? { status: filters.status } : { status: { notIn: [...HIDDEN_FROM_REVIEWERS] } });
  if (filters.formatId) and.push({ formatId: filters.formatId });
  if (filters.level) and.push({ level: filters.level });
  if (filters.q) {
    // Speaker names are searchable only by viewers who can see them.
    const title: Prisma.SpeakerProposalWhereInput = { title: { contains: filters.q, mode: "insensitive" } };
    and.push(
      ctx.namesHidden
        ? title
        : { OR: [title, { submitterName: { contains: filters.q, mode: "insensitive" } }, { speakers: { some: { name: { contains: filters.q, mode: "insensitive" } } } }] },
    );
  }
  if (filters.review === "mine") and.push({ reviews: { some: { reviewerUserId: ctx.userId } } });
  if (filters.review === "todo") and.push(toReviewWhere(ctx));
  // Reviewers never learn about other reviews, so "no reviews yet" is for organisers.
  if (filters.review === "none" && ctx.organiser) and.push({ reviews: { none: {} } });
  return { AND: and };
}

/* ---------- The list ---------- */

export type ReviewListRow = {
  id: string;
  title: string;
  status: SpeakerProposalStatus;
  formatName: string | null;
  level: ProposalLevel | null;
  submittedAt: Date | null;
  /** Submitter first, then co-speakers; null when names are hidden from this viewer. */
  speakerNames: string[] | null;
  myScore: number | null;
  myRecommendation: ProposalRecommendation | null;
  /** Organisers only (null for reviewers). */
  summary: ReviewSummary | null;
  /** The viewer is a speaker on it (organisers only: reviewers never see their own). */
  isOwn: boolean;
  canReview: boolean;
  /** The organisers' decision not emailed yet (part 3). Organisers only; null for reviewers. */
  pendingDecision: ProposalDecision | null;
};

export type ReviewList = {
  rows: ReviewListRow[];
  total: number;
  page: number;
  totalPages: number;
  /** More proposals matched than the list reads (`REVIEW_LIST_CAP`). */
  capped: boolean;
  formats: Array<{ id: string; name: string }>;
  /** Proposals the viewer can still review, whatever the filters. */
  toReview: number;
};

export async function listProposalsForReview(ctx: ReviewContext, filters: ReviewListFilters): Promise<ReviewList> {
  const empty: ReviewList = { rows: [], total: 0, page: 1, totalPages: 1, capped: false, formats: [], toReview: 0 };
  if (!hasCall(ctx)) return empty;
  const [matching, formats, toReview] = await Promise.all([
    prisma.speakerProposal.findMany({
      where: filteredWhere(ctx, filters),
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: REVIEW_LIST_CAP + 1,
      select: {
        id: true,
        title: true,
        status: true,
        level: true,
        submittedAt: true,
        createdAt: true,
        userId: true,
        submitterName: true,
        submitterEmail: true,
        decision: true,
        format: { select: { name: true } },
        speakers: { orderBy: { sortOrder: "asc" }, select: { name: true, email: true } },
        reviews: { ...(ctx.organiser ? {} : { where: { reviewerUserId: ctx.userId } }), select: { score: true, recommendation: true, reviewerUserId: true, reviewer: { select: { email: true } } } },
      },
    }),
    prisma.speakerCallFormat.findMany({ where: { callId: ctx.call.id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, name: true } }),
    prisma.speakerProposal.count({ where: { AND: [visibleWhere(ctx), toReviewWhere(ctx)] } }),
  ]);
  const capped = matching.length > REVIEW_LIST_CAP;
  const rows = (capped ? matching.slice(0, REVIEW_LIST_CAP) : matching).map((row) => {
    const mine = row.reviews.find((review) => review.reviewerUserId === ctx.userId) ?? null;
    const summary = ctx.organiser ? summariseReviews(row.reviews.map((review) => ({ ...review, notCounted: reviewerIsNowSpeaker(row, review) }))) : null;
    const isOwn = isSpeakerOnProposal(ctx.viewer, row);
    const view: ReviewListRow = {
      id: row.id,
      title: row.title,
      status: row.status,
      formatName: row.format?.name ?? null,
      level: row.level,
      submittedAt: row.submittedAt,
      speakerNames: ctx.namesHidden ? null : [row.submitterName, ...row.speakers.map((speaker) => speaker.name)],
      myScore: mine?.score ?? null,
      myRecommendation: mine?.recommendation ?? null,
      summary,
      isOwn,
      canReview: !isOwn && REVIEWABLE_PROPOSAL_STATUSES.includes(row.status),
      // Reviewers never learn of a decision before the speaker does.
      pendingDecision: ctx.organiser ? row.decision : null,
    };
    // The score column: the average for organisers, your own score for reviewers.
    return { id: row.id, submittedAt: row.submittedAt, createdAt: row.createdAt, score: ctx.organiser ? (summary?.average ?? null) : (mine?.score ?? null), reviewCount: summary?.count ?? 0, view };
  });
  // Reviewers can't sort by how many reviews others wrote.
  const sorted = sortProposalsForReview(rows, filters.sort === "reviews" && !ctx.organiser ? "newest" : filters.sort);
  const totalPages = Math.max(1, Math.ceil(sorted.length / REVIEW_PAGE_SIZE));
  const page = Math.min(filters.page, totalPages);
  const slice = sorted.slice((page - 1) * REVIEW_PAGE_SIZE, page * REVIEW_PAGE_SIZE).map((row) => row.view);
  return { rows: slice, total: sorted.length, page, totalPages, capped, formats, toReview };
}

/** The numbers behind the "Review proposals" links: proposals the viewer may see and can still review. */
export async function proposalReviewCounts(ctx: ReviewContext): Promise<{ visible: number; toReview: number }> {
  if (!hasCall(ctx)) return { visible: 0, toReview: 0 };
  const [visible, toReview] = await Promise.all([
    prisma.speakerProposal.count({ where: visibleWhere(ctx) }),
    prisma.speakerProposal.count({ where: { AND: [visibleWhere(ctx), toReviewWhere(ctx)] } }),
  ]);
  return { visible, toReview };
}

/* ---------- One proposal ---------- */

export type ReviewProposalDetail = {
  id: string;
  title: string;
  status: SpeakerProposalStatus;
  formatName: string | null;
  durationMinutes: number | null;
  level: ProposalLevel | null;
  submittedAt: Date | null;
  abstract: string;
  details: string;
  /** Submitter first, then co-speakers. Null when names are hidden; `email` only for organisers. */
  speakers: Array<{ name: string; email: string | null }> | null;
  answers: Array<{ label: string; text: string }>;
  isOwn: boolean;
  canReview: boolean;
  myReview: { score: number; recommendation: ProposalRecommendation | null; comment: string; updatedAt: Date } | null;
  /** Every review, organisers only. `notCounted`: its reviewer is now a speaker on the proposal, so it is left out of `summary`. */
  reviews: Array<{ id: string; reviewerName: string; mine: boolean; score: number; recommendation: ProposalRecommendation | null; comment: string; updatedAt: Date; notCounted: boolean }> | null;
  summary: ReviewSummary | null;
  /** The next proposal the viewer can still review, oldest first. */
  nextToReviewId: string | null;
  /** Decisions (part 3), organisers only: null for reviewers. */
  decision: {
    pending: ProposalDecision | null;
    /** The organiser may set or change the decision now. */
    canDecide: boolean;
    sentAt: Date | null;
    respondedAt: Date | null;
    /** Placed in the schedule (has a session). */
    scheduled: boolean;
  } | null;
};

export async function loadProposalForReview(ctx: ReviewContext, proposalId: string): Promise<ReviewProposalDetail | null> {
  if (!hasCall(ctx)) return null;
  const parsedId = id.safeParse(proposalId);
  if (!parsedId.success) return null;
  const row = await prisma.speakerProposal.findFirst({
    where: { AND: [visibleWhere(ctx), { id: parsedId.data }] },
    select: {
      id: true,
      title: true,
      status: true,
      level: true,
      submittedAt: true,
      abstract: true,
      details: true,
      userId: true,
      submitterName: true,
      submitterEmail: true,
      decision: true,
      decisionSentAt: true,
      respondedAt: true,
      eventSessionId: true,
      format: { select: { name: true, durationMinutes: true } },
      speakers: { orderBy: { sortOrder: "asc" }, select: { name: true, email: true } },
      answers: { select: { fieldId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true } },
      reviews: {
        ...(ctx.organiser ? {} : { where: { reviewerUserId: ctx.userId } }),
        orderBy: { createdAt: "asc" },
        select: { id: true, score: true, recommendation: true, comment: true, updatedAt: true, reviewerUserId: true, reviewer: { select: { name: true, email: true } } },
      },
    },
  });
  if (!row) return null;
  const isOwn = isSpeakerOnProposal(ctx.viewer, row);
  // Defence in depth: the query already leaves a reviewer's own proposals out.
  if (isOwn && !ctx.organiser) return null;
  const fields = await prisma.speakerCallField.findMany({ where: { callId: ctx.call.id }, orderBy: { sortOrder: "asc" }, select: { id: true, label: true, type: true } });
  const answers = fields
    .filter((field) => ctx.organiser || !ORGANISER_ONLY_ANSWER_TYPES.includes(field.type))
    .map((field) => ({ label: field.label, text: answerText(row.answers.filter((answer) => answer.fieldId === field.id)) }))
    .filter((answer) => answer.text !== "");
  const mine = row.reviews.find((review) => review.reviewerUserId === ctx.userId) ?? null;
  const reviews = row.reviews.map((review) => ({ ...review, notCounted: reviewerIsNowSpeaker(row, review) }));
  const next = await prisma.speakerProposal.findFirst({
    where: { AND: [visibleWhere(ctx), toReviewWhere(ctx), { id: { not: row.id } }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    formatName: row.format?.name ?? null,
    durationMinutes: row.format?.durationMinutes ?? null,
    level: row.level,
    submittedAt: row.submittedAt,
    abstract: row.abstract,
    details: row.details,
    speakers: ctx.namesHidden
      ? null
      : [{ name: row.submitterName, email: ctx.organiser ? row.submitterEmail : null }, ...row.speakers.map((speaker) => ({ name: speaker.name, email: ctx.organiser ? speaker.email : null }))],
    answers,
    isOwn,
    canReview: !isOwn && REVIEWABLE_PROPOSAL_STATUSES.includes(row.status),
    myReview: mine ? { score: mine.score, recommendation: mine.recommendation, comment: mine.comment, updatedAt: mine.updatedAt } : null,
    reviews: ctx.organiser
      ? reviews.map((review) => ({
          id: review.id,
          reviewerName: review.reviewer.name?.trim() || review.reviewer.email || "A reviewer",
          mine: review.reviewerUserId === ctx.userId,
          score: review.score,
          recommendation: review.recommendation,
          comment: review.comment,
          updatedAt: review.updatedAt,
          notCounted: review.notCounted,
        }))
      : null,
    summary: ctx.organiser ? summariseReviews(reviews) : null,
    nextToReviewId: next?.id ?? null,
    decision: ctx.organiser
      ? {
          pending: row.decision,
          canDecide: !isOwn && DECIDABLE_STATUSES.includes(row.status),
          sentAt: row.decisionSentAt,
          respondedAt: row.respondedAt,
          scheduled: Boolean(row.eventSessionId),
        }
      : null,
  };
}

/* ---------- Writing a review ---------- */

const saveInput = eventTarget.extend({ proposalId: id, review: z.unknown() }).strict();
const deleteInput = eventTarget.extend({ proposalId: id }).strict();

function refusal(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof ReviewRefusal) return { ok: false, error: error.message };
  console.error("[proposal-review] change failed", { error: error instanceof Error ? error.name : "unknown" });
  return { ok: false, error: fallback };
}

/**
 * Locks the proposal row and checks the viewer may review it now. A
 * withdrawal (lib/core/speakerCalls.ts) updates the same row, so a review
 * and a withdrawal never pass each other.
 */
async function lockReviewable(tx: Prisma.TransactionClient, ctx: ReviewContext & { call: NonNullable<ReviewContext["call"]> }, proposalId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string; callId: string; status: SpeakerProposalStatus; userId: string | null; submitterEmail: string }>>`
    SELECT "id", "callId", "status", "userId", "submitterEmail" FROM "SpeakerProposal" WHERE "id" = ${proposalId} FOR UPDATE`;
  const proposal = rows[0];
  if (!proposal || proposal.callId !== ctx.call.id || proposal.status === "DRAFT") throw new ReviewRefusal(NOT_FOUND);
  const speakers = await tx.proposalSpeaker.findMany({ where: { proposalId }, select: { email: true } });
  const own = isSpeakerOnProposal(ctx.viewer, { ...proposal, speakers });
  if (!ctx.organiser && (own || HIDDEN_FROM_REVIEWERS.includes(proposal.status))) throw new ReviewRefusal(NOT_FOUND);
  if (own) throw new ReviewRefusal(OWN_PROPOSAL);
  if (!REVIEWABLE_PROPOSAL_STATUSES.includes(proposal.status)) throw new ReviewRefusal(NOT_REVIEWABLE);
  return proposal;
}

/** Saves the viewer's score (1 to 5), recommendation and private comment on a proposal: one review per reviewer, edited in place. */
export async function saveProposalReview(actorUserId: string | null, input: unknown): Promise<ActionResult<{ created: boolean }>> {
  const target = saveInput.safeParse(input);
  if (!target.success) return { ok: false, error: "Invalid request." };
  const review = reviewInputSchema.safeParse(target.data.review);
  if (!review.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of review.error.issues) (fieldErrors[String(issue.path[0] ?? "form")] ??= []).push(issue.message);
    return { ok: false, error: review.error.issues[0]?.message ?? "Check the review.", fieldErrors };
  }
  const ctx = await resolveProposalReviewer(actorUserId, target.data);
  if (!ctx) return { ok: false, error: NO_ACCESS };
  if (!hasCall(ctx)) return { ok: false, error: NOT_FOUND };
  const proposalId = target.data.proposalId;
  try {
    const created = await prisma.$transaction(async (tx) => {
      await lockReviewable(tx, ctx, proposalId);
      const existing = await tx.proposalReview.findUnique({ where: { proposalId_reviewerUserId: { proposalId, reviewerUserId: ctx.userId } }, select: { id: true } });
      const data = { score: review.data.score, recommendation: review.data.recommendation, comment: review.data.comment };
      if (existing) await tx.proposalReview.update({ where: { id: existing.id }, data });
      else await tx.proposalReview.create({ data: { proposalId, reviewerUserId: ctx.userId, ...data } });
      return !existing;
    });
    await recordAuditEvent({
      action: PROPOSAL_REVIEW_AUDIT.saved,
      actorUserId: ctx.userId,
      organisationId: ctx.organisationId,
      targetType: "SpeakerProposal",
      targetId: proposalId,
      metadata: { eventId: ctx.event.id, created },
    });
    return { ok: true, data: { created } };
  } catch (error) {
    return refusal(error, "Could not save your review. Please try again.");
  }
}

/** Removes the viewer's own review while the proposal can still be reviewed. */
export async function deleteProposalReview(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const target = deleteInput.safeParse(input);
  if (!target.success) return { ok: false, error: "Invalid request." };
  const ctx = await resolveProposalReviewer(actorUserId, target.data);
  if (!ctx) return { ok: false, error: NO_ACCESS };
  if (!hasCall(ctx)) return { ok: false, error: NOT_FOUND };
  const proposalId = target.data.proposalId;
  try {
    await prisma.$transaction(async (tx) => {
      await lockReviewable(tx, ctx, proposalId);
      const deleted = await tx.proposalReview.deleteMany({ where: { proposalId, reviewerUserId: ctx.userId } });
      if (deleted.count !== 1) throw new ReviewRefusal("You haven't reviewed this proposal.");
    });
    await recordAuditEvent({ action: PROPOSAL_REVIEW_AUDIT.deleted, actorUserId: ctx.userId, organisationId: ctx.organisationId, targetType: "SpeakerProposal", targetId: proposalId, metadata: { eventId: ctx.event.id } });
    return { ok: true };
  } catch (error) {
    return refusal(error, "Could not remove your review. Please try again.");
  }
}

/* ---------- CSV (organisers) ---------- */

const CSV_BATCH = 200;

export type ProposalCsvPlan = { header: string[]; rows: number; batches: () => AsyncGenerator<string[][]> };

/**
 * The proposals CSV for call organisers: one row per proposal matching the
 * list's filters (oldest first), with the speakers' names and emails, the
 * review numbers and comments, and one column per question. Null for anyone
 * but an organiser. The caller checks `exports.attendees`.
 */
export async function planProposalCsv(ctx: ReviewContext, filters: ReviewListFilters): Promise<ProposalCsvPlan | null> {
  if (!ctx.organiser || !hasCall(ctx)) return null;
  const where = filteredWhere(ctx, filters);
  const [fields, rows] = await Promise.all([
    prisma.speakerCallField.findMany({ where: { callId: ctx.call.id }, orderBy: { sortOrder: "asc" }, select: { id: true, label: true } }),
    prisma.speakerProposal.count({ where }),
  ]);
  const header = [...PROPOSAL_CSV_HEADER, ...fields.map((field) => field.label)];
  async function* batches() {
    let cursor: string | undefined;
    for (;;) {
      const page = await prisma.speakerProposal.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: CSV_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          title: true,
          status: true,
          level: true,
          submittedAt: true,
          abstract: true,
          details: true,
          userId: true,
          submitterName: true,
          submitterEmail: true,
          format: { select: { name: true, durationMinutes: true } },
          speakers: { orderBy: { sortOrder: "asc" }, select: { name: true, email: true } },
          answers: { select: { fieldId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true } },
          reviews: { orderBy: { createdAt: "asc" }, select: { score: true, recommendation: true, comment: true, reviewerUserId: true, reviewer: { select: { name: true, email: true } } } },
        },
      });
      if (page.length === 0) return;
      yield page.map((row) =>
        proposalCsvRow({
          id: row.id,
          title: row.title,
          status: row.status,
          formatName: row.format?.name ?? null,
          durationMinutes: row.format?.durationMinutes ?? null,
          level: row.level,
          submittedAt: row.submittedAt,
          submitterName: row.submitterName,
          submitterEmail: row.submitterEmail,
          coSpeakers: row.speakers,
          reviews: row.reviews.map((review) => ({
            reviewerName: review.reviewer.name?.trim() || review.reviewer.email || "A reviewer",
            score: review.score,
            recommendation: review.recommendation,
            comment: review.comment,
            notCounted: reviewerIsNowSpeaker(row, review),
          })),
          abstract: row.abstract,
          details: row.details,
          answers: fields.map((field) => answerText(row.answers.filter((answer) => answer.fieldId === field.id))),
        }),
      );
      if (page.length < CSV_BATCH) return;
      cursor = page[page.length - 1]!.id;
    }
  }
  return { header, rows, batches };
}
