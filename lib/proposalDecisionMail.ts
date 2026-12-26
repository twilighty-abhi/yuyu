import "server-only";

import type { Prisma, ProposalDecision } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sendProposalDecisionEmail } from "@/lib/email/proposalDecisions";
import { DECISION_OUTBOX_KINDS, DECISION_OUTBOX_KIND_LIST, type DecisionOutboxKind } from "@/lib/proposalDecisions";
import { speakerCallPath } from "@/lib/speakerCall";
import { hashProposalManageToken, isProposalTokenShape, proposalManagePath } from "@/lib/speakerCallTokens";

/*
 * Outbox glue for the three call-for-speakers decision emails
 * (docs/SPEAKER_CALL.md, "Decisions"). Payloads carry the address, the
 * proposal id and, for an acceptance of a proposal sent without signing in,
 * the raw response token (a capability that exists nowhere else). Titles
 * and names are read at delivery.
 *
 * A message is dropped (not sent, not retried) when it no longer tells the
 * truth: the proposal is gone, its status is no longer the decision the
 * email announces (a waitlisted speaker accepted before the first email
 * went, an accepted speaker who already answered), or the response link was
 * replaced. All three are essential mail (lib/email/categories.ts): they
 * answer the person's own proposal.
 */

export type ProposalDecisionPayload = { to: string; proposalId: string; responseToken?: string };

type OutboxClient = Prisma.TransactionClient | typeof prisma;

const DECISION_BY_KIND: Readonly<Record<DecisionOutboxKind, ProposalDecision>> = {
  [DECISION_OUTBOX_KINDS.ACCEPTED]: "ACCEPTED",
  [DECISION_OUTBOX_KINDS.WAITLISTED]: "WAITLISTED",
  [DECISION_OUTBOX_KINDS.REJECTED]: "REJECTED",
};

export function isProposalDecisionKind(kind: string): kind is DecisionOutboxKind {
  return (DECISION_OUTBOX_KIND_LIST as readonly string[]).includes(kind);
}

const isAddress = (value: unknown): value is string => typeof value === "string" && value.length >= 3 && value.length <= 254 && value.includes("@");
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;

/** The payload, or null when malformed. Only an acceptance may carry a response token. */
export function asProposalDecisionPayload(kind: string, value: Prisma.JsonValue): ProposalDecisionPayload | null {
  if (!isProposalDecisionKind(kind) || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isAddress(payload.to) || !isId(payload.proposalId)) return null;
  if (payload.responseToken !== undefined && (kind !== DECISION_OUTBOX_KINDS.ACCEPTED || !isProposalTokenShape(payload.responseToken))) return null;
  return { to: payload.to, proposalId: payload.proposalId, ...(typeof payload.responseToken === "string" ? { responseToken: payload.responseToken } : {}) };
}

/** Whether a stored payload holds a bearer link (for the outbox's capability handling). */
export function proposalDecisionHasCapability(kind: string, value: Prisma.JsonValue): boolean {
  return kind === DECISION_OUTBOX_KINDS.ACCEPTED && Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof (value as Record<string, unknown>).responseToken === "string");
}

export async function enqueueProposalDecisions(client: OutboxClient, organisationId: string, messages: Array<{ kind: DecisionOutboxKind; payload: ProposalDecisionPayload }>) {
  if (messages.length === 0) return { count: 0 };
  return client.outboxMessage.createMany({
    data: messages.map((message) => ({ kind: message.kind, payload: message.payload as Prisma.InputJsonValue, organisationId })),
  });
}

/**
 * Deliver one decision email. "invalid": malformed payload (the worker
 * fails it permanently); "dropped": delete without sending.
 */
export async function deliverProposalDecision(
  kind: string,
  value: Prisma.JsonValue,
  options: { messageId: string; organisationId: string | null },
): Promise<"sent" | "dropped" | "invalid"> {
  const payload = asProposalDecisionPayload(kind, value);
  if (!payload) return "invalid";
  const decision = DECISION_BY_KIND[kind as DecisionOutboxKind];
  const proposal = await prisma.speakerProposal.findUnique({
    where: { id: payload.proposalId },
    select: {
      status: true,
      title: true,
      submitterName: true,
      submitterEmail: true,
      responseTokenHash: true,
      format: { select: { name: true } },
      call: { select: { event: { select: { title: true, slug: true, organisationId: true, organisation: { select: { slug: true } } } } } },
    },
  });
  if (!proposal || proposal.status !== decision || proposal.submitterEmail !== payload.to) return "dropped";
  const event = proposal.call.event;
  if (options.organisationId && event.organisationId !== options.organisationId) return "dropped";
  if (payload.responseToken !== undefined && proposal.responseTokenHash !== hashProposalManageToken(payload.responseToken)) return "dropped";
  const eventPath = `/${encodeURIComponent(event.organisation.slug)}/${encodeURIComponent(event.slug)}`;
  await sendProposalDecisionEmail({
    to: payload.to,
    decision,
    eventTitle: event.title,
    proposalTitle: proposal.title,
    formatName: proposal.format?.name ?? "",
    eventPath,
    ...(decision === "ACCEPTED"
      ? {
          // Signed-out speakers answer through their private link; signed-in ones on the call page.
          respondPath: payload.responseToken ? proposalManagePath(payload.responseToken) : speakerCallPath(event.organisation.slug, event.slug),
          privateLink: Boolean(payload.responseToken),
        }
      : {}),
    recipientName: proposal.submitterName,
    messageId: options.messageId,
    organisationId: options.organisationId,
  });
  return "sent";
}
