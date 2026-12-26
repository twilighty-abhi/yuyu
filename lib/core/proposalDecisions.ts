import "server-only";

import { createHash } from "node:crypto";
import { Prisma, type ProposalDecision, type SpeakerCallStatus, type SpeakerProposalStatus } from "@prisma/client";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { enqueueProposalDecisions, type ProposalDecisionPayload } from "@/lib/proposalDecisionMail";
import {
  DECIDABLE_STATUSES,
  DECISION_OUTBOX_KINDS,
  UNSCHEDULED_STATUSES,
  abstractToSessionHtml,
  canRespondToProposal,
  canSetDecision,
  respondSchema,
  scheduleProposalSchema,
  sendDecisionsSchema,
  setDecisionSchema,
  type DecisionSummary,
} from "@/lib/proposalDecisions";
import { isSpeakerOnProposal } from "@/lib/proposalReview";
import { sanitizeRichText } from "@/lib/richText";
import { slugifyTitle, withSlugSuffix } from "@/lib/slug";
import { generateProposalManageToken } from "@/lib/speakerCallTokens";
import { resolveProposalHandle, speakerCallOrganiser, type ProposalHandle } from "@/lib/core/speakerCalls";

/*
 * Call for speakers, part 3 (docs/SPEAKER_CALL.md, roadmap 4.4): decisions,
 * the speaker's confirmation, and the schedule's Unscheduled tray. Shared by
 * the thin Server Actions in app/actions/proposal-decisions.ts.
 *
 * - Organisers (`events.manage`) set a private `decision` on a proposal;
 *   nothing reaches the speaker until **Send decisions** turns every pending
 *   decision into the proposal's status and queues one email each
 *   (`proposal-accepted`, `proposal-waitlisted`, `proposal-rejected`). Never
 *   automatic (roadmap rule 6).
 * - An accepted speaker confirms or declines through the link in the
 *   acceptance email (a fresh 256-bit token, stored only as a SHA-256
 *   digest in `responseTokenHash`), their manage link, or signed in on the
 *   call page. Confirming creates a draft `EventSpeaker`.
 * - Accepted and confirmed proposals wait in the schedule editor's
 *   Unscheduled tray; placing one creates its draft `EventSession`.
 *
 * Lock order everywhere: the `SpeakerCall` row, then the `SpeakerProposal`
 * row (as submissions, edits and withdrawals in lib/core/speakerCalls.ts).
 * Reviews lock only the proposal row, so they never deadlock with these.
 *
 * Never log, audit or put in an error: tokens, email addresses or proposal
 * text. Audit rows carry ids, decisions and counts only.
 */

export const PROPOSAL_DECISION_AUDIT = {
  decisionSet: "SPEAKER_PROPOSAL_DECISION_SET",
  decisionsSent: "SPEAKER_PROPOSAL_DECISIONS_SENT",
  confirmed: "SPEAKER_PROPOSAL_CONFIRMED",
  declined: "SPEAKER_PROPOSAL_DECLINED",
  scheduled: "SPEAKER_PROPOSAL_SCHEDULED",
} as const;

class DecisionRefusal extends Error {}

const NO_PERMISSION = "Only owners, admins and roles that manage every event can decide on proposals.";
const NOT_FOUND = "This proposal was not found.";

function refusal(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof DecisionRefusal) return { ok: false, error: error.message };
  console.error("[proposal-decisions] change failed", { error: error instanceof Error ? error.name : "unknown" });
  return { ok: false, error: fallback };
}

type LockedCall = { id: string; status: SpeakerCallStatus };
type LockedProposal = {
  id: string;
  callId: string;
  status: SpeakerProposalStatus;
  decision: ProposalDecision | null;
  userId: string | null;
  submitterEmail: string;
  submitterName: string;
  eventSpeakerId: string | null;
  eventSessionId: string | null;
};

async function lockCallOfEvent(tx: Prisma.TransactionClient, eventId: string): Promise<LockedCall | null> {
  const rows = await tx.$queryRaw<LockedCall[]>`SELECT "id", "status" FROM "SpeakerCall" WHERE "eventId" = ${eventId} FOR UPDATE`;
  return rows[0] ?? null;
}

async function lockProposal(tx: Prisma.TransactionClient, proposalId: string): Promise<LockedProposal | null> {
  const rows = await tx.$queryRaw<LockedProposal[]>`
    SELECT "id", "callId", "status", "decision", "userId", "submitterEmail", "submitterName", "eventSpeakerId", "eventSessionId"
    FROM "SpeakerProposal" WHERE "id" = ${proposalId} FOR UPDATE`;
  return rows[0] ?? null;
}

async function viewerEmail(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  return user?.email?.trim().toLowerCase() || null;
}

/* ---------- Decisions (organisers) ---------- */

/**
 * Sets or clears the private decision on one proposal. Only while the
 * speaker is still waiting (submitted, or waitlisted moving on); never on a
 * proposal the organiser is a speaker on (as with reviews).
 */
export async function setProposalDecision(actorUserId: string | null, input: unknown): Promise<ActionResult<{ decision: ProposalDecision | null }>> {
  const parsed = setDecisionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const email = await viewerEmail(ctx.userId);
  const decision = parsed.data.decision;
  try {
    const changed = await prisma.$transaction(async (tx) => {
      const call = await lockCallOfEvent(tx, ctx.event.id);
      if (!call) throw new DecisionRefusal(NOT_FOUND);
      const proposal = await lockProposal(tx, parsed.data.proposalId);
      if (!proposal || proposal.callId !== call.id || proposal.status === "DRAFT") throw new DecisionRefusal(NOT_FOUND);
      const speakers = await tx.proposalSpeaker.findMany({ where: { proposalId: proposal.id }, select: { email: true } });
      if (isSpeakerOnProposal({ userId: ctx.userId, email }, { ...proposal, speakers })) throw new DecisionRefusal("You're a speaker on this proposal, so another organiser decides on it.");
      if (!canSetDecision(proposal.status, decision)) {
        throw new DecisionRefusal(proposal.status === "WITHDRAWN" ? "The speaker withdrew this proposal." : "The decision on this proposal was already sent.");
      }
      if (proposal.decision === decision) return false;
      await tx.speakerProposal.update({ where: { id: proposal.id }, data: { decision } });
      return true;
    });
    if (changed) {
      await recordAuditEvent({
        action: PROPOSAL_DECISION_AUDIT.decisionSet,
        actorUserId: ctx.userId,
        organisationId: ctx.org.id,
        targetType: "SpeakerProposal",
        targetId: parsed.data.proposalId,
        metadata: { eventId: ctx.event.id, decision: decision ?? "none" },
      });
    }
    return { ok: true, data: { decision } };
  } catch (error) {
    return refusal(error, "Could not save the decision. Please try again.");
  }
}

/** Which proposals Send decisions sends: a pending decision on a proposal that can still take one. */
function pendingDecisionWhere(callId: string): Prisma.SpeakerProposalWhereInput {
  return { callId, decision: { not: null }, status: { in: [...DECIDABLE_STATUSES] } };
}

/**
 * A fingerprint of the pending decisions: SHA-256 over the sorted
 * `id:decision` pairs. The panel shows it and Send decisions compares it
 * under the call lock, so a decision added, cleared or flipped by someone
 * else after the page loaded is never sent unseen, even when the total
 * stays the same.
 */
export function pendingDecisionDigest(rows: ReadonlyArray<{ id: string; decision: ProposalDecision | null }>): string {
  const pairs = rows.map((row) => `${row.id}:${row.decision ?? ""}`).sort();
  return createHash("sha256").update(pairs.join("\n")).digest("hex");
}

/** Pending and sent decisions for the call's Send decisions panel. */
export async function loadDecisionSummary(eventId: string): Promise<DecisionSummary | null> {
  const call = await prisma.speakerCall.findUnique({ where: { eventId }, select: { id: true } });
  if (!call) return null;
  const [byStatus, pendingRows, undecided] = await Promise.all([
    prisma.speakerProposal.groupBy({ by: ["status"], where: { callId: call.id }, _count: { _all: true } }),
    prisma.speakerProposal.findMany({ where: pendingDecisionWhere(call.id), select: { id: true, decision: true } }),
    prisma.speakerProposal.count({ where: { callId: call.id, status: "SUBMITTED", decision: null } }),
  ]);
  const status = (value: SpeakerProposalStatus) => byStatus.find((row) => row.status === value)?._count._all ?? 0;
  const pending: Record<ProposalDecision, number> = { ACCEPTED: 0, WAITLISTED: 0, REJECTED: 0 };
  for (const row of pendingRows) if (row.decision) pending[row.decision] += 1;
  return {
    pending,
    pendingTotal: pendingRows.length,
    pendingDigest: pendingDecisionDigest(pendingRows),
    sent: { accepted: status("ACCEPTED"), waitlisted: status("WAITLISTED"), rejected: status("REJECTED"), confirmed: status("CONFIRMED"), declined: status("DECLINED") },
    undecided,
  };
}

export type SendDecisionsOutcome = { sent: number; accepted: number; waitlisted: number; rejected: number };
type SentDecisions = SendDecisionsOutcome & { callId: string };

/**
 * **Send decisions**: every pending decision becomes the proposal's status
 * and queues its email, in one transaction under the call lock. Refuses
 * when the pending decisions differ in any way from what the organiser saw
 * (`expected`, the panel's `pendingDigest`), so a decision set, cleared or
 * changed meanwhile by someone else is never sent unseen. An accepted proposal sent without signing in gets a fresh
 * response link; the raw token exists only in its queued email.
 */
export async function sendProposalDecisions(actorUserId: string | null, input: unknown, opts: { now?: Date } = {}): Promise<ActionResult<SendDecisionsOutcome>> {
  const parsed = sendDecisionsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const now = opts.now ?? new Date();
  try {
    const { callId, ...outcome } = await prisma.$transaction(
      async (tx): Promise<SentDecisions> => {
        const call = await lockCallOfEvent(tx, ctx.event.id);
        if (!call) throw new DecisionRefusal("Set up the call for speakers first.");
        const pending = await tx.speakerProposal.findMany({
          where: pendingDecisionWhere(call.id),
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { id: true, decision: true, userId: true, submitterEmail: true },
        });
        if (pending.length === 0) throw new DecisionRefusal("There are no decisions to send.");
        if (pendingDecisionDigest(pending) !== parsed.data.expected) throw new DecisionRefusal("The decisions changed since you opened this page. Check them and press Send decisions again.");
        const payloads: Array<{ kind: (typeof DECISION_OUTBOX_KINDS)[ProposalDecision]; payload: ProposalDecisionPayload }> = [];
        const plain: Record<ProposalDecision, string[]> = { ACCEPTED: [], WAITLISTED: [], REJECTED: [] };
        for (const proposal of pending) {
          const decision = proposal.decision!;
          if (decision === "ACCEPTED" && !proposal.userId) {
            // Signed-out speakers answer through a private link of their own.
            const token = generateProposalManageToken();
            await tx.speakerProposal.update({ where: { id: proposal.id }, data: { status: "ACCEPTED", decision: null, decisionSentAt: now, responseTokenHash: token.hash } });
            payloads.push({ kind: DECISION_OUTBOX_KINDS.ACCEPTED, payload: { to: proposal.submitterEmail, proposalId: proposal.id, responseToken: token.raw } });
          } else {
            plain[decision].push(proposal.id);
            payloads.push({ kind: DECISION_OUTBOX_KINDS[decision], payload: { to: proposal.submitterEmail, proposalId: proposal.id } });
          }
        }
        for (const decision of ["ACCEPTED", "WAITLISTED", "REJECTED"] as const) {
          if (plain[decision].length === 0) continue;
          await tx.speakerProposal.updateMany({ where: { id: { in: plain[decision] }, decision }, data: { status: decision, decision: null, decisionSentAt: now } });
        }
        await enqueueProposalDecisions(tx, ctx.org.id, payloads);
        const count = (decision: ProposalDecision) => pending.filter((proposal) => proposal.decision === decision).length;
        return { callId: call.id, sent: pending.length, accepted: count("ACCEPTED"), waitlisted: count("WAITLISTED"), rejected: count("REJECTED") };
      },
      { timeout: 30_000 },
    );
    await recordAuditEvent({
      action: PROPOSAL_DECISION_AUDIT.decisionsSent,
      actorUserId: ctx.userId,
      organisationId: ctx.org.id,
      targetType: "SpeakerCall",
      targetId: callId,
      metadata: { eventId: ctx.event.id, ...outcome },
    });
    return { ok: true, data: outcome };
  } catch (error) {
    return refusal(error, "Could not send the decisions. Please try again.");
  }
}

/* ---------- The speaker's answer ---------- */

const MAX_SLUG_ATTEMPTS = 3;

async function uniqueSpeakerSlug(tx: Prisma.TransactionClient, eventId: string, name: string): Promise<string> {
  const base = slugifyTitle(name) || "speaker";
  let slug = base;
  let n = 0;
  while (await tx.eventSpeaker.findFirst({ where: { eventId, slug }, select: { id: true } })) slug = withSlugSuffix(base, ++n);
  return slug;
}

async function uniqueSessionSlug(tx: Prisma.TransactionClient, eventId: string, title: string): Promise<string> {
  const base = slugifyTitle(title) || "session";
  let slug = base;
  let n = 0;
  while (await tx.eventSession.findFirst({ where: { eventId, slug }, select: { id: true } })) slug = withSlugSuffix(base, ++n);
  return slug;
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * The programme entry an earlier confirmation by the same submitter (same
 * account, or the same email address) already created in this call, so one
 * person with several accepted talks stays one speaker on the programme.
 * Runs under the call lock, so two confirmations by one person can't both
 * miss it.
 */
async function confirmedSpeakerOfSubmitter(tx: Prisma.TransactionClient, proposal: LockedProposal): Promise<{ id: string } | null> {
  const sameSubmitter: Prisma.SpeakerProposalWhereInput[] = [{ submitterEmail: { equals: proposal.submitterEmail, mode: "insensitive" } }];
  if (proposal.userId) sameSubmitter.push({ userId: proposal.userId });
  const earlier = await tx.speakerProposal.findFirst({
    where: { callId: proposal.callId, id: { not: proposal.id }, status: "CONFIRMED", eventSpeakerId: { not: null }, OR: sameSubmitter },
    orderBy: [{ respondedAt: "asc" }, { id: "asc" }],
    select: { eventSpeakerId: true },
  });
  return earlier?.eventSpeakerId ? { id: earlier.eventSpeakerId } : null;
}

/**
 * A draft programme entry named as on the proposal; organisers complete and
 * publish it. It keeps the submitter's address as the speaker's private
 * address, so organisers can invite them to the speaker portal
 * (docs/SPEAKER_PORTAL.md) without typing it; nothing is sent until they do.
 */
async function createDraftSpeaker(tx: Prisma.TransactionClient, eventId: string, name: string, email: string): Promise<{ id: string }> {
  const max = await tx.eventSpeaker.aggregate({ where: { eventId }, _max: { sortOrder: true } });
  const address = email.trim().toLowerCase();
  return tx.eventSpeaker.create({
    data: { eventId, name, slug: await uniqueSpeakerSlug(tx, eventId, name), visibility: "DRAFT", sortOrder: (max._max.sortOrder ?? 0) + 1, email: address.length >= 3 && address.length <= 254 ? address : null },
    select: { id: true },
  });
}

export type RespondOutcome = { status: "CONFIRMED" | "DECLINED" };

/**
 * An accepted speaker confirms or declines, through a proposal link or
 * signed in. Confirming creates a draft `EventSpeaker` named as on the
 * proposal (organisers complete and publish it) and, when the proposal is
 * already placed in the schedule, adds that speaker to its session.
 */
export async function respondToProposal(handle: ProposalHandle, input: unknown, opts: { now?: Date } = {}): Promise<ActionResult<RespondOutcome>> {
  const parsed = respondSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const target = await resolveProposalHandle(handle);
  if (!target) return { ok: false, error: NOT_FOUND };
  const now = opts.now ?? new Date();
  const confirm = parsed.data.response === "CONFIRM";
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$transaction(async (tx) => {
        const call = await lockCallOfEvent(tx, target.eventId);
        if (!call) throw new DecisionRefusal(NOT_FOUND);
        const proposal = await lockProposal(tx, target.id);
        if (!proposal || proposal.callId !== call.id) throw new DecisionRefusal(NOT_FOUND);
        const event = await tx.event.findUniqueOrThrow({ where: { id: target.eventId }, select: { endDateTime: true } });
        if (!canRespondToProposal(proposal.status, event.endDateTime, now)) {
          throw new DecisionRefusal(proposal.status === "CONFIRMED" || proposal.status === "DECLINED" ? "You already answered." : "This proposal can't be confirmed any more.");
        }
        if (!confirm) {
          await tx.speakerProposal.update({ where: { id: proposal.id }, data: { status: "DECLINED", respondedAt: now } });
          return;
        }
        const speaker = (await confirmedSpeakerOfSubmitter(tx, proposal)) ?? (await createDraftSpeaker(tx, target.eventId, proposal.submitterName, proposal.submitterEmail));
        if (proposal.eventSessionId) {
          await tx.eventSessionSpeaker.create({ data: { eventSessionId: proposal.eventSessionId, speakerId: speaker.id, sortOrder: 0 } });
        }
        await tx.speakerProposal.update({ where: { id: proposal.id }, data: { status: "CONFIRMED", respondedAt: now, eventSpeakerId: speaker.id } });
      });
      break;
    } catch (error) {
      // Two speakers with the same name confirming at once: pick the next slug.
      if (isUniqueViolation(error) && attempt < MAX_SLUG_ATTEMPTS) continue;
      return refusal(error, "Could not save your answer. Please try again.");
    }
  }
  await recordAuditEvent({
    action: confirm ? PROPOSAL_DECISION_AUDIT.confirmed : PROPOSAL_DECISION_AUDIT.declined,
    actorUserId: target.actorUserId,
    organisationId: target.organisationId,
    targetType: "SpeakerProposal",
    targetId: target.id,
    metadata: { eventId: target.eventId, via: handle.kind === "token" ? "link" : "account" },
  });
  return { ok: true, data: { status: confirm ? "CONFIRMED" : "DECLINED" } };
}

/* ---------- The Unscheduled tray ---------- */

export type UnscheduledProposal = {
  id: string;
  title: string;
  status: SpeakerProposalStatus;
  formatName: string | null;
  durationMinutes: number | null;
  speakerNames: string[];
  /** The confirmed speaker's programme entry (added to the session when placed). */
  hasSpeaker: boolean;
};

/** Accepted and confirmed proposals without a session yet, oldest first. Call only for a call organiser. */
export async function loadUnscheduledProposals(eventId: string): Promise<UnscheduledProposal[]> {
  const rows = await prisma.speakerProposal.findMany({
    where: { call: { eventId }, status: { in: [...UNSCHEDULED_STATUSES] }, eventSessionId: null },
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    take: 500,
    select: {
      id: true,
      title: true,
      status: true,
      submitterName: true,
      eventSpeakerId: true,
      format: { select: { name: true, durationMinutes: true } },
      speakers: { orderBy: { sortOrder: "asc" }, select: { name: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    formatName: row.format?.name ?? null,
    durationMinutes: row.format?.durationMinutes ?? null,
    speakerNames: [row.submitterName, ...row.speakers.map((speaker) => speaker.name)],
    hasSpeaker: Boolean(row.eventSpeakerId),
  }));
}

export type ScheduleOutcome = { sessionId: string; conflictingSessions: Array<{ id: string; title: string }> };

/**
 * Places an accepted or confirmed proposal in the schedule: a draft
 * `EventSession` in the chosen track and time, titled as the proposal, with
 * its abstract as the description, its format as the type and the confirmed
 * speaker attached. Call organisers only (`events.manage`, which also
 * covers the schedule grant). Overlaps are allowed and reported, as in the
 * session editor.
 */
export async function scheduleProposal(actorUserId: string | null, input: unknown): Promise<ActionResult<ScheduleOutcome>> {
  const parsed = scheduleProposalSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const { proposalId, trackId, startDateTime, endDateTime } = parsed.data;
  let sessionId = "";
  for (let attempt = 1; ; attempt += 1) {
    try {
      sessionId = await prisma.$transaction(async (tx) => {
        const call = await lockCallOfEvent(tx, ctx.event.id);
        if (!call) throw new DecisionRefusal(NOT_FOUND);
        const proposal = await lockProposal(tx, proposalId);
        if (!proposal || proposal.callId !== call.id) throw new DecisionRefusal(NOT_FOUND);
        if (proposal.eventSessionId) throw new DecisionRefusal("This proposal is already in the schedule.");
        if (!UNSCHEDULED_STATUSES.includes(proposal.status)) throw new DecisionRefusal("Only accepted proposals can be placed in the schedule.");
        const track = await tx.eventScheduleTrack.findFirst({ where: { id: trackId, eventId: ctx.event.id }, select: { id: true } });
        if (!track) throw new DecisionRefusal("Choose a track belonging to this event.");
        const content = await tx.speakerProposal.findUniqueOrThrow({ where: { id: proposal.id }, select: { title: true, abstract: true, format: { select: { name: true } } } });
        const sortOrder = await tx.eventSession.count({ where: { eventId: ctx.event.id, trackId: track.id } });
        const session = await tx.eventSession.create({
          data: {
            eventId: ctx.event.id,
            title: content.title,
            slug: await uniqueSessionSlug(tx, ctx.event.id, content.title),
            descriptionHtml: sanitizeRichText(abstractToSessionHtml(content.abstract)),
            startDateTime,
            endDateTime,
            type: content.format?.name ?? "Talk",
            trackId: track.id,
            visibility: "DRAFT",
            sortOrder,
          },
          select: { id: true },
        });
        if (proposal.eventSpeakerId) {
          await tx.eventSessionSpeaker.create({ data: { eventSessionId: session.id, speakerId: proposal.eventSpeakerId, sortOrder: 0 } });
        }
        await tx.speakerProposal.update({ where: { id: proposal.id }, data: { eventSessionId: session.id } });
        return session.id;
      });
      break;
    } catch (error) {
      if (isUniqueViolation(error) && attempt < MAX_SLUG_ATTEMPTS) continue;
      return refusal(error, "Could not place the proposal. Please try again.");
    }
  }
  const conflicts = await prisma.eventSession.findMany({
    where: { eventId: ctx.event.id, trackId, id: { not: sessionId }, startDateTime: { lt: endDateTime }, endDateTime: { gt: startDateTime } },
    select: { id: true, title: true },
    take: 20,
  });
  await recordAuditEvent({
    action: PROPOSAL_DECISION_AUDIT.scheduled,
    actorUserId: ctx.userId,
    organisationId: ctx.org.id,
    targetType: "SpeakerProposal",
    targetId: proposalId,
    metadata: { eventId: ctx.event.id, sessionId },
  });
  return { ok: true, data: { sessionId, conflictingSessions: conflicts } };
}
