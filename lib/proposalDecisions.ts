import type { ProposalDecision, SpeakerProposalStatus } from "@prisma/client";
import { z } from "@/lib/zod";

/*
 * Call for speakers, part 3: decisions, confirmation and the schedule's
 * Unscheduled tray (docs/SPEAKER_CALL.md, roadmap 4.4). Pure and
 * client-safe: the organiser screens, the speaker's card, the cores in
 * lib/core/proposalDecisions.ts and the tests share these rules.
 *
 * A proposal's `status` is what the speaker has been told. Organisers set a
 * `decision` first; it stays private (the speaker sees no change) until
 * **Send decisions** turns every pending decision into the status and
 * queues the matching email. The SpeakerProposal_decision_pending_only
 * CHECK holds the same rule as `canSetDecision`.
 */

export const PROPOSAL_DECISIONS: readonly ProposalDecision[] = ["ACCEPTED", "WAITLISTED", "REJECTED"];

export const DECISION_LABELS: Readonly<Record<ProposalDecision, string>> = {
  ACCEPTED: "Accept",
  WAITLISTED: "Waitlist",
  REJECTED: "Reject",
};

/** How a pending decision reads next to the proposal ("Accepted, not sent yet"). */
export const PENDING_DECISION_LABELS: Readonly<Record<ProposalDecision, string>> = {
  ACCEPTED: "Accepted",
  WAITLISTED: "Waitlisted",
  REJECTED: "Not selected",
};

/** The outbox kind (and organisation email template) each decision sends. */
export const DECISION_OUTBOX_KINDS = {
  ACCEPTED: "proposal-accepted",
  WAITLISTED: "proposal-waitlisted",
  REJECTED: "proposal-rejected",
} as const satisfies Record<ProposalDecision, string>;

export type DecisionOutboxKind = (typeof DECISION_OUTBOX_KINDS)[ProposalDecision];

export const DECISION_OUTBOX_KIND_LIST: readonly DecisionOutboxKind[] = Object.values(DECISION_OUTBOX_KINDS);

/** Statuses that can still take a (new) decision: never decided, or waitlisted. */
export const DECIDABLE_STATUSES: readonly SpeakerProposalStatus[] = ["SUBMITTED", "WAITLISTED"];

/**
 * Whether organisers may set `decision` on a proposal whose status (what the
 * speaker was told) is `status`. A submitted proposal takes any decision; a
 * waitlisted one may move to accepted or not selected. An emailed
 * acceptance or rejection is final, and so are withdrawn, confirmed and
 * declined proposals. `null` (clear the pending decision) is allowed
 * wherever a decision is.
 */
export function canSetDecision(status: SpeakerProposalStatus, decision: ProposalDecision | null): boolean {
  if (status === "SUBMITTED") return true;
  if (status === "WAITLISTED") return decision !== "WAITLISTED";
  return false;
}

/** Statuses whose proposals wait in the schedule's Unscheduled tray until placed. */
export const UNSCHEDULED_STATUSES: readonly SpeakerProposalStatus[] = ["ACCEPTED", "CONFIRMED"];

/**
 * Whether the speaker can still confirm or decline: the proposal was
 * accepted (and the acceptance emailed), they haven't answered, and the
 * event hasn't ended.
 */
export function canRespondToProposal(status: SpeakerProposalStatus, eventEnd: Date, now: Date): boolean {
  return status === "ACCEPTED" && now.getTime() < eventEnd.getTime();
}

/** What a speaker sees about a decision once it was sent. */
export const SPEAKER_STATUS_NOTES: Partial<Record<SpeakerProposalStatus, string>> = {
  ACCEPTED: "The organisers accepted this proposal. Please confirm whether you can speak.",
  WAITLISTED: "This proposal is on the waiting list. The organisers will email you if a place opens up.",
  REJECTED: "The organisers didn't select this proposal this time.",
  CONFIRMED: "You confirmed. The organisers will be in touch about your session.",
  DECLINED: "You let the organisers know you can't speak.",
};

/* ---------- Input schemas ---------- */

const id = z.string().trim().min(1).max(64);
const organiserTarget = z.object({ organisationSlug: z.string().trim().min(1).max(128), eventId: id });

export const setDecisionSchema = organiserTarget
  .extend({
    proposalId: id,
    decision: z.enum(["ACCEPTED", "WAITLISTED", "REJECTED"]).nullable(),
  })
  .strict();

export const sendDecisionsSchema = organiserTarget
  .extend({
    /**
     * The fingerprint of the pending decisions the organiser saw when they
     * pressed the button (`DecisionSummary.pendingDigest`). Sending refuses
     * when any pending decision changed meanwhile (added, cleared or flipped
     * by another organiser), so nobody emails decisions they didn't see.
     */
    expected: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const respondSchema = z.object({ response: z.enum(["CONFIRM", "DECLINE"]) }).strict();
export type ProposalResponse = z.infer<typeof respondSchema>["response"];

/** The longest session the tray creates, matching the format limit (24 hours). */
export const MAX_SCHEDULED_MINUTES = 1440;

export const scheduleProposalSchema = organiserTarget
  .extend({
    proposalId: id,
    trackId: id,
    startDateTime: z.iso.datetime({ message: "Choose a start time." }).transform((value) => new Date(value)),
    endDateTime: z.iso.datetime({ message: "Choose an end time." }).transform((value) => new Date(value)),
  })
  .strict()
  .superRefine((data, ctx) => {
    // Zod still runs this when a time failed to parse; that failure is reported already.
    if (!(data.startDateTime instanceof Date) || !(data.endDateTime instanceof Date)) return;
    const minutes = (data.endDateTime.getTime() - data.startDateTime.getTime()) / 60_000;
    if (minutes <= 0) ctx.addIssue({ code: "custom", path: ["endDateTime"], message: "End the session after it starts." });
    else if (minutes > MAX_SCHEDULED_MINUTES) ctx.addIssue({ code: "custom", path: ["endDateTime"], message: "A session can last up to 24 hours." });
  });

/** The default length of a placed session: the proposal's format, or 30 minutes without one. */
export function defaultSessionMinutes(durationMinutes: number | null | undefined): number {
  return durationMinutes && durationMinutes > 0 ? Math.min(durationMinutes, MAX_SCHEDULED_MINUTES) : 30;
}

/** Escapes plain text for HTML. */
function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/**
 * A placed session's description: the proposal's public abstract (plain
 * text) as escaped paragraphs. Notes for reviewers and answers are never
 * copied to the programme.
 */
export function abstractToSessionHtml(abstract: string): string {
  return abstract
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll("\n", "<br>")}</p>`)
    .join("");
}

export type DecisionSummary = {
  /** Unsent decisions by kind. */
  pending: Record<ProposalDecision, number>;
  pendingTotal: number;
  /**
   * SHA-256 of the pending `id:decision` pairs (lib/core/proposalDecisions.ts,
   * `pendingDecisionDigest`). Send decisions passes it back so the server
   * sends exactly what the panel showed.
   */
  pendingDigest: string;
  /** What speakers have been told. */
  sent: { accepted: number; waitlisted: number; rejected: number; confirmed: number; declined: number };
  /** Submitted proposals with no decision yet. */
  undecided: number;
};

export function pendingDecisionLine(pending: Record<ProposalDecision, number>): string {
  const parts = [
    pending.ACCEPTED ? `${pending.ACCEPTED} accepted` : null,
    pending.WAITLISTED ? `${pending.WAITLISTED} waitlisted` : null,
    pending.REJECTED ? `${pending.REJECTED} not selected` : null,
  ].filter(Boolean);
  return parts.join(", ");
}
