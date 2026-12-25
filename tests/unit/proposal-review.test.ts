import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEW_FILTERS,
  NOT_COUNTED_NOTE,
  PROPOSAL_CSV_HEADER,
  REVIEW_LIST_CAP,
  REVIEW_SEARCH_MAX,
  activeReviewFilterNames,
  answerText,
  formatAverage,
  isSpeakerOnProposal,
  parseReviewListFilters,
  proposalCsvRow,
  reviewInputSchema,
  reviewerIsNowSpeaker,
  reviewListQuery,
  sortProposalsForReview,
  summariseReviews,
} from "@/lib/proposalReview";

describe("review input", () => {
  it("takes a whole score from 1 to 5, an optional recommendation and a trimmed comment", () => {
    expect(reviewInputSchema.parse({ score: "4", recommendation: "ACCEPT", comment: "  Clear and useful.  " })).toEqual({ score: 4, recommendation: "ACCEPT", comment: "Clear and useful." });
    expect(reviewInputSchema.parse({ score: 1 })).toEqual({ score: 1, recommendation: null, comment: "" });
    expect(reviewInputSchema.parse({ score: 5, recommendation: "" }).recommendation).toBeNull();
    for (const score of [0, 6, 2.5, "", "abc", null]) expect(reviewInputSchema.safeParse({ score }).success).toBe(false);
  });

  it("refuses unknown recommendations, extra keys, long comments and control characters", () => {
    expect(reviewInputSchema.safeParse({ score: 3, recommendation: "STRONG_ACCEPT" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ score: 3, reviewerUserId: "someone-else" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ score: 3, comment: "x".repeat(2001) }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ score: 3, comment: "x".repeat(2000) }).success).toBe(true);
    expect(reviewInputSchema.safeParse({ score: 3, comment: "bad\u0007bell" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ score: 3, comment: "nul\u0000byte" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ score: 3, comment: "line one\nline two\ttabbed" }).success).toBe(true);
  });
});

describe("speaker on a proposal", () => {
  const viewer = { userId: "u1", email: "reviewer@example.test" };
  const proposal = (overrides: Partial<{ userId: string | null; submitterEmail: string; speakers: Array<{ email: string | null }> }> = {}) => ({ userId: null, submitterEmail: "speaker@example.test", speakers: [], ...overrides });

  it("matches the account, the submitter address and co-speaker addresses, in any case", () => {
    expect(isSpeakerOnProposal(viewer, proposal())).toBe(false);
    expect(isSpeakerOnProposal(viewer, proposal({ userId: "u1" }))).toBe(true);
    expect(isSpeakerOnProposal(viewer, proposal({ submitterEmail: "Reviewer@Example.TEST" }))).toBe(true);
    expect(isSpeakerOnProposal(viewer, proposal({ speakers: [{ email: null }, { email: "REVIEWER@example.test" }] }))).toBe(true);
    expect(isSpeakerOnProposal(viewer, proposal({ userId: "u2", speakers: [{ email: "other@example.test" }] }))).toBe(false);
  });

  it("matches only the account when the viewer has no email", () => {
    expect(isSpeakerOnProposal({ userId: "u1", email: null }, proposal({ submitterEmail: "reviewer@example.test" }))).toBe(false);
    expect(isSpeakerOnProposal({ userId: "u1", email: null }, proposal({ userId: "u1" }))).toBe(true);
    expect(isSpeakerOnProposal({ userId: "u1", email: "  " }, proposal({ speakers: [{ email: "" }] }))).toBe(false);
  });
});

describe("reviewer now a speaker", () => {
  it("matches the reviewer's account and account email against the proposal's speakers", () => {
    const proposal = { userId: "s1", submitterEmail: "speaker@example.test", speakers: [{ email: "Kim@Example.test" }] };
    expect(reviewerIsNowSpeaker(proposal, { reviewerUserId: "k1", reviewer: { email: "kim@example.test" } })).toBe(true);
    expect(reviewerIsNowSpeaker(proposal, { reviewerUserId: "s1", reviewer: { email: null } })).toBe(true);
    expect(reviewerIsNowSpeaker(proposal, { reviewerUserId: "l1", reviewer: { email: "lee@example.test" } })).toBe(false);
  });

  it("leaves flagged reviews out of the summary and counts them apart", () => {
    expect(summariseReviews([{ score: 1, recommendation: "REJECT", notCounted: true }, { score: 4, recommendation: "ACCEPT" }])).toEqual({ count: 1, average: 4, recommendations: { ACCEPT: 1, MAYBE: 0, REJECT: 0 }, notCounted: 1 });
    expect(summariseReviews([{ score: 1, recommendation: null, notCounted: true }])).toEqual({ count: 0, average: null, recommendations: { ACCEPT: 0, MAYBE: 0, REJECT: 0 }, notCounted: 1 });
  });
});

describe("scores", () => {
  it("averages to one decimal place and counts recommendations", () => {
    expect(summariseReviews([])).toEqual({ count: 0, average: null, recommendations: { ACCEPT: 0, MAYBE: 0, REJECT: 0 }, notCounted: 0 });
    expect(summariseReviews([{ score: 4, recommendation: "ACCEPT" }, { score: 5, recommendation: "ACCEPT" }, { score: 2, recommendation: null }])).toEqual({ count: 3, average: 3.7, recommendations: { ACCEPT: 2, MAYBE: 0, REJECT: 0 }, notCounted: 0 });
    expect(formatAverage(null)).toBe("–");
    expect(formatAverage(4)).toBe("4.0");
  });

  it("sorts by score with unscored last, by fewest reviews, and by time, with stable ties", () => {
    const at = (day: number) => new Date(Date.UTC(2027, 0, day));
    const rows = [
      { id: "a", submittedAt: at(1), createdAt: at(1), score: 3, reviewCount: 2 },
      { id: "b", submittedAt: at(3), createdAt: at(3), score: null, reviewCount: 0 },
      { id: "c", submittedAt: at(2), createdAt: at(2), score: 4.5, reviewCount: 1 },
      { id: "d", submittedAt: null, createdAt: at(4), score: 3, reviewCount: 2 },
    ];
    expect(sortProposalsForReview(rows, "newest").map((row) => row.id)).toEqual(["d", "b", "c", "a"]);
    expect(sortProposalsForReview(rows, "oldest").map((row) => row.id)).toEqual(["a", "c", "b", "d"]);
    expect(sortProposalsForReview(rows, "score").map((row) => row.id)).toEqual(["c", "d", "a", "b"]);
    expect(sortProposalsForReview(rows, "reviews").map((row) => row.id)).toEqual(["b", "c", "d", "a"]);
    // A copy: the input keeps its order.
    expect(rows.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("list filters", () => {
  it("reads known values and falls back to defaults for anything else", () => {
    expect(parseReviewListFilters({})).toEqual(DEFAULT_REVIEW_FILTERS);
    expect(parseReviewListFilters({ status: "WITHDRAWN", format: "fmt_1", level: "BEGINNER", review: "todo", sort: "score", q: " repair ", page: "3" })).toEqual({
      status: "WITHDRAWN",
      formatId: "fmt_1",
      level: "BEGINNER",
      review: "todo",
      sort: "score",
      q: "repair",
      page: 3,
    });
    expect(parseReviewListFilters({ status: "DRAFT", format: "x".repeat(65), level: "EXPERT", review: "everyone", sort: "random", page: "-2" })).toEqual(DEFAULT_REVIEW_FILTERS);
    expect(parseReviewListFilters({ format: "bad id!", page: "1e9" })).toMatchObject({ formatId: null, page: 1 });
    expect(parseReviewListFilters({ status: ["ACCEPTED", "REJECTED"] }).status).toBe("ACCEPTED");
    expect(parseReviewListFilters(new URLSearchParams("review=mine&q=x")).review).toBe("mine");
  });

  it("caps and cleans the search text", () => {
    expect(parseReviewListFilters({ q: "y".repeat(REVIEW_SEARCH_MAX + 50) }).q).toHaveLength(REVIEW_SEARCH_MAX);
    expect(parseReviewListFilters({ q: "a\u0000b\nc" }).q).toBe("a b c");
  });

  it("writes the query string without defaults and round-trips", () => {
    expect(reviewListQuery(DEFAULT_REVIEW_FILTERS)).toBe("");
    const filters = { ...DEFAULT_REVIEW_FILTERS, status: "SUBMITTED" as const, review: "none" as const, sort: "reviews" as const, q: "café & co", page: 2 };
    const query = reviewListQuery(filters);
    expect(parseReviewListFilters(new URLSearchParams(query.slice(1)))).toEqual(filters);
  });

  it("names the active filters for the audit, never their values", () => {
    expect(activeReviewFilterNames(DEFAULT_REVIEW_FILTERS)).toEqual({ status: false, format: false, level: false, review: false, search: false });
    expect(activeReviewFilterNames({ ...DEFAULT_REVIEW_FILTERS, q: "someone@example.test", review: "mine" })).toEqual({ status: false, format: false, level: false, review: true, search: true });
  });

  it("reads a bounded number of proposals", () => {
    expect(REVIEW_LIST_CAP).toBe(5000);
  });
});

describe("answers and CSV", () => {
  it("writes answers as text", () => {
    const blank = { valueText: null, valueBool: null, valueNumber: null, valueDate: null };
    expect(answerText([])).toBe("");
    expect(answerText([{ ...blank, valueBool: false }])).toBe("No");
    expect(answerText([{ ...blank, valueNumber: 12.5 }])).toBe("12.5");
    expect(answerText([{ ...blank, valueDate: new Date("2027-03-04T00:00:00.000Z") }])).toBe("2027-03-04");
    expect(answerText([{ ...blank, valueText: "Red" }, { ...blank, valueText: "Blue" }])).toBe("Red, Blue");
  });

  it("builds one row per proposal with review numbers and comments", () => {
    const row = proposalCsvRow({
      id: "p1",
      title: "Repairing everyday electronics",
      status: "SUBMITTED",
      formatName: "Talk",
      durationMinutes: 30,
      level: "BEGINNER",
      submittedAt: new Date("2027-02-01T10:00:00.000Z"),
      submitterName: "Robin Example",
      submitterEmail: "robin@example.test",
      coSpeakers: [{ name: "Sam Example", email: "sam@example.test" }, { name: "Alex Example", email: null }],
      reviews: [
        { reviewerName: "Kim Reviewer", score: 4, recommendation: "ACCEPT", comment: "Practical." },
        { reviewerName: "Lee Reviewer", score: 3, recommendation: null, comment: "" },
      ],
      abstract: "A practical look.",
      details: "Needs a bench.",
      answers: ["Yes", ""],
    });
    expect(row).toHaveLength(PROPOSAL_CSV_HEADER.length + 2);
    expect(row).toEqual([
      "p1",
      "Repairing everyday electronics",
      "Submitted",
      "Talk",
      "30",
      "Beginner",
      "2027-02-01T10:00:00.000Z",
      "Robin Example",
      "robin@example.test",
      "Sam Example <sam@example.test>; Alex Example",
      "2",
      "3.5",
      "1",
      "0",
      "0",
      "0",
      "A practical look.",
      "Needs a bench.",
      "Kim Reviewer (4, Accept): Practical.",
      "Yes",
      "",
    ]);
  });

  it("leaves a review out of the numbers and marks its comment when the reviewer is now a speaker", () => {
    const row = proposalCsvRow({
      id: "p3",
      title: "T",
      status: "SUBMITTED",
      formatName: null,
      durationMinutes: null,
      level: null,
      submittedAt: null,
      submitterName: "N",
      submitterEmail: "n@example.test",
      coSpeakers: [{ name: "Kim Reviewer", email: "kim@example.test" }],
      reviews: [
        { reviewerName: "Kim Reviewer", score: 1, recommendation: "REJECT", comment: "Before co-speaking.", notCounted: true },
        { reviewerName: "Lee Reviewer", score: 4, recommendation: "ACCEPT", comment: "Good." },
      ],
      abstract: "",
      details: "",
      answers: [],
    });
    expect(row.slice(10, 16)).toEqual(["1", "4.0", "1", "0", "0", "1"]);
    expect(row[PROPOSAL_CSV_HEADER.indexOf("Review comments")]).toBe(`Kim Reviewer (1, Reject, ${NOT_COUNTED_NOTE}): Before co-speaking.\n\nLee Reviewer (4, Accept): Good.`);
  });

  it("leaves the numbers empty without reviews", () => {
    const row = proposalCsvRow({ id: "p2", title: "T", status: "WITHDRAWN", formatName: null, durationMinutes: null, level: null, submittedAt: null, submitterName: "N", submitterEmail: "n@example.test", coSpeakers: [], reviews: [], abstract: "", details: "", answers: [] });
    expect(row.slice(2, 7)).toEqual(["Withdrawn", "", "", "", ""]);
    expect(row.slice(10, 16)).toEqual(["0", "", "0", "0", "0", "0"]);
  });
});
