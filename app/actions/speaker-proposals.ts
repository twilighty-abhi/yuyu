"use server";

import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { mailboxKey } from "@/lib/mailboxKey";
import { submitSpeakerProposal, updateSpeakerProposal, withdrawSpeakerProposal, type SubmitOutcome } from "@/lib/core/speakerCalls";
import { startOutboxWorker } from "@/lib/outboxWorker";

/*
 * Public call-for-speakers actions (docs/SPEAKER_CALL.md). Sending a proposal
 * is limited per client address and per email (`proposalSubmit`; each one
 * queues a receipt). Edits and withdrawals take the manage link or the
 * signed-in account as their capability and are limited per link or account
 * (`proposalManage`). Business rules live in lib/core/speakerCalls.ts.
 */

const TOO_MANY = "Too many attempts. Please try again later.";

async function currentUserId() {
  return (await auth())?.user?.id ?? null;
}

export async function submitProposalAction(input: unknown): Promise<ActionResult<SubmitOutcome>> {
  const userId = await currentUserId();
  const email = typeof (input as { email?: unknown } | null)?.email === "string" ? (input as { email: string }).email : undefined;
  if (await isActionRateLimited("proposalSubmit", userId ?? (email === undefined ? undefined : mailboxKey(email)))) return { ok: false, error: TOO_MANY };
  const result = await submitSpeakerProposal(input, { userId });
  if (result.ok) startOutboxWorker();
  return result;
}

function manageTarget(input: unknown): { token?: unknown; proposalId?: unknown; proposal?: unknown } {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

/** Edits through the private link (`token`) or, signed in, one's own proposal (`proposalId`). */
export async function updateProposalAction(input: unknown): Promise<ActionResult> {
  const { token, proposalId, proposal } = manageTarget(input);
  const userId = await currentUserId();
  const subject = typeof token === "string" ? `token:${token}` : userId ? `user:${userId}` : undefined;
  if (!subject) return { ok: false, error: "This proposal was not found." };
  if (await isActionRateLimited("proposalManage", subject)) return { ok: false, error: TOO_MANY };
  return typeof token === "string" ? updateSpeakerProposal({ kind: "token", token }, proposal) : updateSpeakerProposal({ kind: "own", userId: userId!, proposalId }, proposal);
}

export async function withdrawProposalAction(input: unknown): Promise<ActionResult> {
  const { token, proposalId } = manageTarget(input);
  const userId = await currentUserId();
  const subject = typeof token === "string" ? `token:${token}` : userId ? `user:${userId}` : undefined;
  if (!subject) return { ok: false, error: "This proposal was not found." };
  if (await isActionRateLimited("proposalManage", subject)) return { ok: false, error: TOO_MANY };
  return typeof token === "string" ? withdrawSpeakerProposal({ kind: "token", token }) : withdrawSpeakerProposal({ kind: "own", userId: userId!, proposalId });
}
