import type { ProposalView } from "@/lib/core/speakerCalls";
import { formatDayTime } from "@/lib/format/datetime";
import type { ProposalCardData } from "./ProposalCard";

/** A proposal for the speaker's own card; dates shown in the event's time zone. Server-side only (holds no secret). */
export function toProposalCardData(proposal: ProposalView, timeZone: string): ProposalCardData {
  return {
    id: proposal.id,
    status: proposal.status,
    title: proposal.title,
    formatId: proposal.formatId,
    formatName: proposal.formatName,
    level: proposal.level,
    abstract: proposal.abstract,
    details: proposal.details,
    coSpeakers: proposal.coSpeakers,
    answers: proposal.answers,
    submittedLabel: proposal.submittedAt ? formatDayTime(proposal.submittedAt, timeZone) : null,
  };
}
