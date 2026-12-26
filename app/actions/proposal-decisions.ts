"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { respondToProposal, scheduleProposal, sendProposalDecisions, setProposalDecision, type RespondOutcome, type ScheduleOutcome, type SendDecisionsOutcome } from "@/lib/core/proposalDecisions";
import { startOutboxWorker } from "@/lib/outboxWorker";
import type { ProposalDecision } from "@prisma/client";

/*
 * Server Actions for call-for-speakers decisions (docs/SPEAKER_CALL.md,
 * "Decisions"). Thin wrappers: access (`events.manage`, or the speaker's
 * link or account), validation, locking and audit live in
 * lib/core/proposalDecisions.ts. Organiser actions add the per-user rate
 * limit; the speaker's answer is limited per link or account
 * (`proposalManage`), like edits and withdrawals.
 */

const TOO_MANY = "Too many changes. Please try again in a minute.";

function target(input: unknown): { organisationSlug: string; eventId: string; proposalId?: string } | null {
  const value = input as { organisationSlug?: unknown; eventId?: unknown; proposalId?: unknown } | null;
  if (!value || typeof value.organisationSlug !== "string" || typeof value.eventId !== "string") return null;
  return { organisationSlug: value.organisationSlug, eventId: value.eventId, ...(typeof value.proposalId === "string" ? { proposalId: value.proposalId } : {}) };
}

function refreshDecisionPages(input: unknown) {
  const t = target(input);
  if (!t) return;
  const base = `/dashboard/${t.organisationSlug}/event/${t.eventId}`;
  revalidatePath(`${base}/proposals`);
  revalidatePath(`${base}/speaker-call`);
  if (t.proposalId) revalidatePath(`${base}/proposals/${t.proposalId}`);
}

async function organiser(): Promise<{ userId: string | null; limited: boolean }> {
  const userId = (await auth())?.user?.id ?? null;
  return { userId, limited: Boolean(userId) && (await isActionRateLimited("action", userId!)) };
}

export async function setProposalDecisionAction(input: unknown): Promise<ActionResult<{ decision: ProposalDecision | null }>> {
  const { userId, limited } = await organiser();
  if (limited) return { ok: false, error: TOO_MANY };
  const result = await setProposalDecision(userId, input);
  if (result.ok) refreshDecisionPages(input);
  return result;
}

export async function sendProposalDecisionsAction(input: unknown): Promise<ActionResult<SendDecisionsOutcome>> {
  const { userId, limited } = await organiser();
  if (limited) return { ok: false, error: TOO_MANY };
  const result = await sendProposalDecisions(userId, input);
  if (result.ok) {
    refreshDecisionPages(input);
    startOutboxWorker();
  }
  return result;
}

export async function scheduleProposalAction(input: unknown): Promise<ActionResult<ScheduleOutcome>> {
  const { userId, limited } = await organiser();
  if (limited) return { ok: false, error: TOO_MANY };
  const result = await scheduleProposal(userId, input);
  const t = target(input);
  if (result.ok && t) {
    // The new session is a draft, so no public page changes.
    revalidatePath(`/dashboard/${t.organisationSlug}/event/${t.eventId}`);
    revalidatePath(`/dashboard/${t.organisationSlug}/event/${t.eventId}/schedule`);
    refreshDecisionPages(input);
  }
  return result;
}

/** The speaker confirms or declines, through a proposal link (`token`) or signed in (`proposalId`). */
export async function respondToProposalAction(input: unknown): Promise<ActionResult<RespondOutcome>> {
  const value = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const { token, proposalId, response } = value;
  const userId = (await auth())?.user?.id ?? null;
  const subject = typeof token === "string" ? `token:${token}` : userId ? `user:${userId}` : undefined;
  if (!subject) return { ok: false, error: "This proposal was not found." };
  if (await isActionRateLimited("proposalManage", subject)) return { ok: false, error: "Too many attempts. Please try again later." };
  return typeof token === "string"
    ? respondToProposal({ kind: "token", token }, { response })
    : respondToProposal({ kind: "own", userId: userId!, proposalId }, { response });
}
