import Link from "next/link";
import type { ProposalDecision, ProposalLevel, ProposalRecommendation, SpeakerProposalStatus } from "@prisma/client";
import { Chip } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { PENDING_DECISION_LABELS } from "@/lib/proposalDecisions";
import { RECOMMENDATION_LABELS, formatAverage, type ReviewSummary } from "@/lib/proposalReview";
import { PROPOSAL_LEVEL_LABELS, PROPOSAL_STATUS_LABELS } from "@/lib/speakerCall";

export type ReviewListTableRow = {
  id: string;
  href: string;
  title: string;
  status: SpeakerProposalStatus;
  formatName: string | null;
  level: ProposalLevel | null;
  submittedLabel: string | null;
  speakerNames: string[] | null;
  myScore: number | null;
  myRecommendation: ProposalRecommendation | null;
  summary: ReviewSummary | null;
  isOwn: boolean;
  /** Organisers only: a decision set but not sent yet. */
  pendingDecision?: ProposalDecision | null;
};

const STATUS_TONE: Partial<Record<SpeakerProposalStatus, "success" | "warning" | "outline" | "neutral">> = {
  SUBMITTED: "neutral",
  ACCEPTED: "success",
  CONFIRMED: "success",
  WAITLISTED: "warning",
  WITHDRAWN: "outline",
  REJECTED: "outline",
  DECLINED: "outline",
};

/**
 * The review list (docs/SPEAKER_CALL.md, "Reviewing proposals"). Organisers
 * get the average, the number of reviews and the recommendations; reviewers
 * get their own score only. Speaker names are left out entirely when the
 * server hid them (anonymous review).
 */
export function ReviewListTable({ rows, organiser }: { rows: ReviewListTableRow[]; organiser: boolean }) {
  return (
    <Table label="Proposals">
      <THead>
        <TR>
          <TH scope="col">Proposal</TH>
          <TH scope="col">Status</TH>
          <TH scope="col">Your score</TH>
          {organiser ? <TH scope="col">Average</TH> : null}
          {organiser ? <TH scope="col">Reviews</TH> : null}
        </TR>
      </THead>
      <TBody>
        {rows.map((row) => (
          <TR key={row.id}>
            <TD className="min-w-[240px]">
              <Link href={row.href} className="font-semibold text-ink underline-offset-4 hover:underline wrap-anywhere">{row.title}</Link>
              <p className="text-caption text-ink-muted wrap-anywhere">
                {[row.speakerNames?.join(", "), row.formatName, row.level ? PROPOSAL_LEVEL_LABELS[row.level] : null, row.submittedLabel].filter(Boolean).join(" · ")}
              </p>
              {row.isOwn ? <p className="text-caption text-ink-muted">You&apos;re a speaker on this proposal</p> : null}
            </TD>
            <TD>
              <Chip size="sm" tone={STATUS_TONE[row.status] ?? "neutral"}>{PROPOSAL_STATUS_LABELS[row.status]}</Chip>
              {row.pendingDecision ? <p className="mt-1 text-caption text-warning-fg">{PENDING_DECISION_LABELS[row.pendingDecision]}, not sent</p> : null}
            </TD>
            <TD>
              {row.myScore != null ? (
                <span className="text-body-ui text-ink">
                  {row.myScore}/5{row.myRecommendation ? <span className="text-ink-muted"> · {RECOMMENDATION_LABELS[row.myRecommendation]}</span> : null}
                </span>
              ) : (
                <span className="text-body-ui text-ink-muted">Not reviewed</span>
              )}
            </TD>
            {organiser ? <TD className="text-body-ui text-ink">{formatAverage(row.summary?.average ?? null)}</TD> : null}
            {organiser ? (
              <TD className="text-body-ui text-ink-secondary">
                {row.summary?.count ?? 0}
                {row.summary && row.summary.count > 0 ? (
                  <span className="block text-caption text-ink-muted">
                    {row.summary.recommendations.ACCEPT} accept · {row.summary.recommendations.MAYBE} maybe · {row.summary.recommendations.REJECT} reject
                  </span>
                ) : null}
                {row.summary && row.summary.notCounted > 0 ? (
                  <span className="block text-caption text-ink-muted">{row.summary.notCounted} not counted (reviewer now a speaker)</span>
                ) : null}
              </TD>
            ) : null}
          </TR>
        ))}
      </TBody>
    </Table>
  );
}
