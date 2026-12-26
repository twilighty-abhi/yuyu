import type { Metadata } from "next";
import Link from "next/link";
import { ProposalCard } from "@/components/speaker-call/ProposalCard";
import { toProposalCardData } from "@/components/speaker-call/proposalCardData";
import { EmptyState } from "@/components/ui/display";
import { loadProposalByManageToken } from "@/lib/core/speakerCalls";
import { formatDayTime } from "@/lib/format/datetime";
import { speakerCallPath } from "@/lib/speakerCall";
import { accentStyle } from "@/lib/theme/accent";

type Props = { params: Promise<{ token: string }> };

export const dynamic = "force-dynamic";

/** The manage token is a capability: never index, cache or leak it through the referrer. */
export const metadata: Metadata = {
  title: "Your proposal",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * `/proposal/{token}` (docs/SPEAKER_CALL.md): the private link from the
 * proposal receipt. Anyone with it can edit or withdraw the proposal, so the
 * page shows the proposal and never the speaker's email address.
 */
export default async function ProposalManagePage({ params }: Props) {
  const { token } = await params;
  const managed = await loadProposalByManageToken(token);
  if (!managed) {
    return (
      <div className="mx-auto flex w-full max-w-[520px] flex-col gap-4 py-6">
        <EmptyState title="This link is no longer valid" mood="waiting">
          The proposal may have been removed, or the link may be incomplete. Check that you copied the whole link from your receipt email.
        </EmptyState>
      </div>
    );
  }
  const { event, call, organisation, proposal } = managed;
  return (
    <div style={accentStyle(event.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[720px] flex-col gap-5 py-2 sm:py-6">
      <div className="flex flex-col gap-1">
        <Link href={speakerCallPath(organisation.slug, event.slug)} className="self-start text-sm font-semibold text-ink-secondary underline-offset-4 hover:underline">
          {event.title} · Call for speakers
        </Link>
        <h1 className="text-display-m text-ink">Your proposal</h1>
        <p className="text-body-ui text-ink-muted">
          Sent by {proposal.submitterName}. Keep this page private: anyone with its link can change or withdraw the proposal.
          {call.phase === "open" && call.closesAt ? ` You can edit it until ${formatDayTime(call.closesAt, event.timezone)}.` : ""}
          {call.phase === "closed" ? " The call is closed, so the proposal can no longer be edited." : ""}
        </p>
      </div>
      <ProposalCard handle={{ kind: "token", token }} proposal={toProposalCardData(proposal, event.timezone)} formats={managed.formats} fields={managed.fields} canEdit={managed.canEdit} canWithdraw={managed.canWithdraw} canRespond={managed.canRespond} />
    </div>
  );
}
