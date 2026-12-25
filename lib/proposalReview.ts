import type { ProposalLevel, ProposalRecommendation, RegistrationFieldType, SpeakerProposalStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import { PROPOSAL_LEVEL_LABELS, PROPOSAL_STATUS_LABELS } from "@/lib/speakerCall";

/*
 * Proposal review rules (docs/SPEAKER_CALL.md, "Reviewing proposals";
 * roadmap 4.4, part 2). Pure and client-safe: the review form, the list
 * filters, the cores in lib/core/proposalReviews.ts, the CSV route and the
 * tests share these. The database CHECKs `ProposalReview_score_range` and
 * `ProposalReview_comment_length` are the last word.
 */

export const REVIEW_SCORE_MIN = 1;
export const REVIEW_SCORE_MAX = 5;
export const REVIEW_COMMENT_MAX = 2000;
/** Proposals on one page of the review list. */
export const REVIEW_PAGE_SIZE = 50;
/** The review list reads at most this many matching proposals (it sorts by score in memory). */
export const REVIEW_LIST_CAP = 5000;
export const REVIEW_SEARCH_MAX = 100;

export const PROPOSAL_RECOMMENDATIONS: readonly ProposalRecommendation[] = ["ACCEPT", "MAYBE", "REJECT"];

export const RECOMMENDATION_LABELS: Readonly<Record<ProposalRecommendation, string>> = {
  ACCEPT: "Accept",
  MAYBE: "Maybe",
  REJECT: "Reject",
};

/** What each score means, shown beside the score buttons. */
export const SCORE_LABELS: Readonly<Record<number, string>> = {
  1: "Poor",
  2: "Weak",
  3: "Good",
  4: "Very good",
  5: "Excellent",
};

/** Statuses a review may be written or changed on. Decisions (part 3) freeze the reviews. */
export const REVIEWABLE_PROPOSAL_STATUSES: readonly SpeakerProposalStatus[] = ["SUBMITTED"];

/** Statuses reviewers (the `REVIEW_PROPOSALS` grant) never see: drafts and withdrawals. */
export const HIDDEN_FROM_REVIEWERS: readonly SpeakerProposalStatus[] = ["DRAFT", "WITHDRAWN"];

/**
 * Question types whose answers only the call's organisers see. Reviewers
 * judge the talk, not how to reach the speaker, so contact details stay with
 * the organisers whether or not the review is anonymous.
 */
export const ORGANISER_ONLY_ANSWER_TYPES: readonly RegistrationFieldType[] = ["EMAIL", "PHONE"];

/* ---------- The review form ---------- */

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const reviewInputSchema = z
  .object({
    score: z.coerce
      .number({ message: "Choose a score from 1 to 5." })
      .int("Choose a score from 1 to 5.")
      .min(REVIEW_SCORE_MIN, "Choose a score from 1 to 5.")
      .max(REVIEW_SCORE_MAX, "Choose a score from 1 to 5."),
    recommendation: z.preprocess((value) => (value === "" || value == null ? null : value), z.enum(["ACCEPT", "MAYBE", "REJECT"]).nullable()).optional().default(null),
    comment: z
      .string()
      .trim()
      .max(REVIEW_COMMENT_MAX, `Keep the comment to ${REVIEW_COMMENT_MAX.toLocaleString("en-GB")} characters.`)
      .refine((value) => !CONTROL_CHARACTERS.test(value), "Enter valid text for the comment.")
      .optional()
      .default(""),
  })
  .strict();
export type ReviewInput = z.infer<typeof reviewInputSchema>;

/* ---------- Who is a speaker on a proposal ---------- */

export type ReviewViewer = { userId: string; email: string | null };
export type ProposalPeople = { userId: string | null; submitterEmail: string; speakers: ReadonlyArray<{ email: string | null }> };

/**
 * Whether the viewer is a speaker on the proposal: they sent it signed in,
 * it was sent to their account email, or it names their account email as a
 * co-speaker. The account email counts whether or not it is verified: this
 * rule only ever hides a proposal from a reviewer, so matching more is the
 * safe side.
 */
export function isSpeakerOnProposal(viewer: ReviewViewer, proposal: ProposalPeople): boolean {
  if (proposal.userId && proposal.userId === viewer.userId) return true;
  const email = viewer.email?.trim().toLowerCase();
  if (!email) return false;
  if (proposal.submitterEmail.trim().toLowerCase() === email) return true;
  return proposal.speakers.some((speaker) => speaker.email?.trim().toLowerCase() === email);
}

/* ---------- Scores ---------- */

export type ReviewSummary = {
  /** Reviews that count (every review but the `notCounted` ones). */
  count: number;
  /** Rounded to one decimal place; null with no counted reviews. */
  average: number | null;
  recommendations: Record<ProposalRecommendation, number>;
  /** Reviews left out of the numbers because their reviewer is now a speaker on the proposal (`reviewerIsNowSpeaker`). */
  notCounted: number;
};

/**
 * Whether a review's author is now a speaker on the proposal. A speaker can
 * add co-speakers while the proposal is submitted, so a reviewer can become
 * a speaker after reviewing it. They then lose access to it (it answers like
 * a missing proposal), and organisers see their review flagged and left out
 * of the average, the counts and the CSV numbers.
 */
export function reviewerIsNowSpeaker(proposal: ProposalPeople, review: { reviewerUserId: string; reviewer: { email: string | null } }): boolean {
  return isSpeakerOnProposal({ userId: review.reviewerUserId, email: review.reviewer.email }, proposal);
}

export function summariseReviews(reviews: ReadonlyArray<{ score: number; recommendation: ProposalRecommendation | null; notCounted?: boolean }>): ReviewSummary {
  const recommendations: Record<ProposalRecommendation, number> = { ACCEPT: 0, MAYBE: 0, REJECT: 0 };
  let total = 0;
  let count = 0;
  let notCounted = 0;
  for (const review of reviews) {
    if (review.notCounted) {
      notCounted += 1;
      continue;
    }
    count += 1;
    total += review.score;
    if (review.recommendation) recommendations[review.recommendation] += 1;
  }
  return { count, average: count ? Math.round((total / count) * 10) / 10 : null, recommendations, notCounted };
}

export function formatAverage(average: number | null): string {
  return average == null ? "–" : average.toFixed(1);
}

/* ---------- List filters (the URL's query string) ---------- */

/** `todo`: SUBMITTED, not yet reviewed by me, and not my own. `none`: no reviews at all (organisers only). */
export const REVIEW_STATE_FILTERS = ["all", "todo", "mine", "none"] as const;
export type ReviewStateFilter = (typeof REVIEW_STATE_FILTERS)[number];

export const REVIEW_STATE_LABELS: Readonly<Record<ReviewStateFilter, string>> = {
  all: "All proposals",
  todo: "Not reviewed by me",
  mine: "Reviewed by me",
  none: "No reviews yet",
};

/** `score` is the average for organisers and your own score for reviewers; `reviews` puts the fewest reviews first (organisers only). */
export const REVIEW_SORTS = ["newest", "oldest", "score", "reviews"] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];

export const REVIEW_SORT_LABELS: Readonly<Record<ReviewSort, string>> = {
  newest: "Newest first",
  oldest: "Oldest first",
  score: "Highest score",
  reviews: "Fewest reviews",
};

/** Statuses the status filter offers (never DRAFT). Empty means every status the viewer may see. */
export const REVIEW_STATUS_FILTERS: readonly SpeakerProposalStatus[] = ["SUBMITTED", "ACCEPTED", "WAITLISTED", "REJECTED", "CONFIRMED", "DECLINED", "WITHDRAWN"];

export type ReviewListFilters = {
  status: SpeakerProposalStatus | null;
  formatId: string | null;
  level: ProposalLevel | null;
  review: ReviewStateFilter;
  sort: ReviewSort;
  q: string;
  page: number;
};

export const DEFAULT_REVIEW_FILTERS: ReviewListFilters = { status: null, formatId: null, level: null, review: "all", sort: "newest", q: "", page: 1 };

type SearchParamsLike = Record<string, string | string[] | undefined> | URLSearchParams;

function one(params: SearchParamsLike, key: string): string {
  const raw = params instanceof URLSearchParams ? params.get(key) : params[key];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

const pick = <T extends string>(allowed: readonly T[], value: string, fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);

/**
 * Reads the list filters from a query string. Anything unknown or malformed
 * falls back to its default, so a hand-edited URL never errors and never
 * widens what the viewer may see (the cores apply access first).
 */
export function parseReviewListFilters(params: SearchParamsLike): ReviewListFilters {
  const status = one(params, "status");
  const level = one(params, "level");
  const formatId = one(params, "format").trim();
  const page = Number.parseInt(one(params, "page"), 10);
  return {
    status: REVIEW_STATUS_FILTERS.includes(status as SpeakerProposalStatus) ? (status as SpeakerProposalStatus) : null,
    formatId: /^[A-Za-z0-9_-]{1,64}$/.test(formatId) ? formatId : null,
    level: (Object.keys(PROPOSAL_LEVEL_LABELS) as ProposalLevel[]).includes(level as ProposalLevel) ? (level as ProposalLevel) : null,
    review: pick(REVIEW_STATE_FILTERS, one(params, "review"), "all"),
    sort: pick(REVIEW_SORTS, one(params, "sort"), "newest"),
    q: one(params, "q").replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, REVIEW_SEARCH_MAX),
    page: Number.isFinite(page) && page >= 1 && page <= 10_000 ? page : 1,
  };
}

/** The query string for a set of filters, leaving out defaults (page 1 included). */
export function reviewListQuery(filters: Partial<ReviewListFilters>): string {
  const params = new URLSearchParams();
  if (filters.status) params.set("status", filters.status);
  if (filters.formatId) params.set("format", filters.formatId);
  if (filters.level) params.set("level", filters.level);
  if (filters.review && filters.review !== "all") params.set("review", filters.review);
  if (filters.sort && filters.sort !== "newest") params.set("sort", filters.sort);
  if (filters.q) params.set("q", filters.q);
  if (filters.page && filters.page > 1) params.set("page", String(filters.page));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Filter names for audit metadata: which filters were on, never their values. */
export function activeReviewFilterNames(filters: ReviewListFilters): Record<string, boolean> {
  return { status: Boolean(filters.status), format: Boolean(filters.formatId), level: Boolean(filters.level), review: filters.review !== "all", search: Boolean(filters.q) };
}

/* ---------- Sorting ---------- */

export type SortableProposal = { id: string; submittedAt: Date | null; createdAt: Date; score: number | null; reviewCount: number };

/** Sorts a copy. Ties fall back to newest first, then id, so pages are stable. */
export function sortProposalsForReview<T extends SortableProposal>(rows: readonly T[], sort: ReviewSort): T[] {
  const time = (row: T) => (row.submittedAt ?? row.createdAt).getTime();
  const newest = (a: T, b: T) => time(b) - time(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const copy = [...rows];
  switch (sort) {
    case "oldest":
      return copy.sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    case "score":
      // Unscored last.
      return copy.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || newest(a, b));
    case "reviews":
      return copy.sort((a, b) => a.reviewCount - b.reviewCount || newest(a, b));
    default:
      return copy.sort(newest);
  }
}

/* ---------- Answers ---------- */

export type StoredAnswerValue = { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null };

/** One question's answer as text ("Yes"/"No", numbers, YYYY-MM-DD dates; multi-select choices joined). */
export function answerText(rows: readonly StoredAnswerValue[]): string {
  return rows
    .map((row) => {
      if (row.valueBool != null) return row.valueBool ? "Yes" : "No";
      if (row.valueNumber != null) return String(row.valueNumber);
      if (row.valueDate != null) return row.valueDate.toISOString().slice(0, 10);
      return row.valueText ?? "";
    })
    .filter((text) => text !== "")
    .join(", ");
}

/* ---------- CSV ---------- */

export const PROPOSAL_CSV_HEADER = [
  "Proposal ID",
  "Title",
  "Status",
  "Format",
  "Length (minutes)",
  "Level",
  "Sent at (UTC)",
  "Speaker",
  "Speaker email",
  "Co-speakers",
  "Reviews",
  "Average score",
  "Accept",
  "Maybe",
  "Reject",
  "Reviews not counted",
  "Abstract",
  "Notes for reviewers",
  "Review comments",
] as const;

export type ProposalCsvInput = {
  id: string;
  title: string;
  status: SpeakerProposalStatus;
  formatName: string | null;
  durationMinutes: number | null;
  level: ProposalLevel | null;
  submittedAt: Date | null;
  submitterName: string;
  submitterEmail: string;
  coSpeakers: ReadonlyArray<{ name: string; email: string | null }>;
  /** `notCounted`: the reviewer is now a speaker on the proposal (`reviewerIsNowSpeaker`). */
  reviews: ReadonlyArray<{ reviewerName: string; score: number; recommendation: ProposalRecommendation | null; comment: string; notCounted?: boolean }>;
  abstract: string;
  details: string;
  /** One answer per question, in the header's question order. */
  answers: readonly string[];
};

/** How a review left out of the numbers is marked (`reviewerIsNowSpeaker`). */
export const NOT_COUNTED_NOTE = "not counted: now a speaker on this proposal";

/** One CSV row (cells are neutralised against spreadsheet formulas by `buildCsv`). */
export function proposalCsvRow(row: ProposalCsvInput): string[] {
  const summary = summariseReviews(row.reviews);
  const comments = row.reviews
    .filter((review) => review.comment)
    .map((review) => `${review.reviewerName} (${review.score}${review.recommendation ? `, ${RECOMMENDATION_LABELS[review.recommendation]}` : ""}${review.notCounted ? `, ${NOT_COUNTED_NOTE}` : ""}): ${review.comment}`)
    .join("\n\n");
  return [
    row.id,
    row.title,
    PROPOSAL_STATUS_LABELS[row.status],
    row.formatName ?? "",
    row.durationMinutes == null ? "" : String(row.durationMinutes),
    row.level ? PROPOSAL_LEVEL_LABELS[row.level] : "",
    row.submittedAt ? row.submittedAt.toISOString() : "",
    row.submitterName,
    row.submitterEmail,
    row.coSpeakers.map((speaker) => (speaker.email ? `${speaker.name} <${speaker.email}>` : speaker.name)).join("; "),
    String(summary.count),
    summary.average == null ? "" : summary.average.toFixed(1),
    String(summary.recommendations.ACCEPT),
    String(summary.recommendations.MAYBE),
    String(summary.recommendations.REJECT),
    String(summary.notCounted),
    row.abstract,
    row.details,
    comments,
    ...row.answers,
  ];
}
