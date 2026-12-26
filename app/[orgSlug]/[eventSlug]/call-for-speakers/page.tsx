import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Breadcrumb } from "@/components/event/Breadcrumb";
import { ProposalCard } from "@/components/speaker-call/ProposalCard";
import { ProposalForm } from "@/components/speaker-call/ProposalForm";
import { toProposalCardData } from "@/components/speaker-call/proposalCardData";
import { Callout, Chip } from "@/components/ui/display";
import { auth } from "@/lib/auth";
import { loadPublicSpeakerCall } from "@/lib/core/speakerCalls";
import { formatDayTime } from "@/lib/format/datetime";
import { canRespondToProposal } from "@/lib/proposalDecisions";
import { EDITABLE_PROPOSAL_STATUSES, speakerCallPath } from "@/lib/speakerCall";
import { accentStyle } from "@/lib/theme/accent";

type Props = { params: Promise<{ orgSlug: string; eventSlug: string }> };

export const dynamic = "force-dynamic";

// A page for speakers who were sent the link; it is never indexed.
export const metadata: Metadata = { title: "Call for speakers", robots: { index: false, follow: false } };

/**
 * `/{orgSlug}/{eventSlug}/call-for-speakers` (docs/SPEAKER_CALL.md): the
 * public call page and proposal form. Same visibility as the event page; a
 * draft call shows only to organisers who can preview the page.
 */
export default async function CallForSpeakersPage({ params }: Props) {
  const { orgSlug, eventSlug } = await params;
  const session = await auth();
  const userId = session?.user?.id ?? null;
  const loaded = await loadPublicSpeakerCall(orgSlug, eventSlug, userId);
  if (!loaded) notFound();
  const { event, call, organisation } = loaded;
  const zone = event.timezone;
  const signInHref = `/login?callbackUrl=${encodeURIComponent(speakerCallPath(organisation.slug, event.slug))}`;
  const open = call.phase === "open";
  const now = new Date();
  return (
    <div style={accentStyle(event.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[760px] flex-col gap-7">
      <Breadcrumb items={[{ label: event.title, href: `/${organisation.slug}/${event.slug}` }, { label: "Call for speakers" }]} />
      <header className="flex flex-col gap-2">
        <h1 className="text-display-m wrap-anywhere text-ink">Call for speakers</h1>
        <p className="text-body-l text-ink-secondary">
          {event.title} · {formatDayTime(event.startDateTime, zone)}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={open ? "success" : "outline"}>{open ? "Taking proposals" : call.phase === "upcoming" ? "Opening soon" : call.phase === "draft" ? "Draft" : "Closed"}</Chip>
          {open && call.closesAt ? <span className="text-body-ui text-ink-muted">Closes {formatDayTime(call.closesAt, zone)}</span> : null}
          {call.phase === "upcoming" && call.opensAt ? <span className="text-body-ui text-ink-muted">Opens {formatDayTime(call.opensAt, zone)}</span> : null}
        </div>
      </header>
      {loaded.preview && call.phase === "draft" ? <Callout tone="info" title="Preview">This call is a draft: only organisers can see this page, and it doesn&apos;t take proposals until you open it.</Callout> : null}
      {call.intro ? <p className="whitespace-pre-line wrap-anywhere text-body-l text-ink">{call.intro}</p> : null}
      {loaded.formats.length > 0 ? (
        <section aria-labelledby="call-formats" className="flex flex-col gap-2">
          <h2 id="call-formats" className="text-h3 text-ink">Formats</h2>
          <ul className="flex flex-col gap-2">
            {loaded.formats.map((format) => (
              <li key={format.id} className="rounded-xl border border-line bg-canvas px-4 py-3">
                <p className="text-label text-ink">{format.name} <span className="font-normal text-ink-muted">· {format.durationMinutes} min</span></p>
                {format.description ? <p className="text-caption text-ink-muted">{format.description}</p> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {loaded.ownProposals.length > 0 ? (
        <section aria-labelledby="own-proposals" className="flex flex-col gap-3">
          <h2 id="own-proposals" className="text-h3 text-ink">Your proposals</h2>
          {loaded.ownProposals.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              handle={{ kind: "own" }}
              proposal={toProposalCardData(proposal, zone)}
              formats={loaded.formats}
              fields={loaded.fields}
              canEdit={open && EDITABLE_PROPOSAL_STATUSES.includes(proposal.status)}
              canWithdraw={proposal.status === "SUBMITTED"}
              canRespond={canRespondToProposal(proposal.status, loaded.event.endDateTime, now)}
            />
          ))}
        </section>
      ) : null}
      <section aria-labelledby="send-proposal" className="flex flex-col gap-3">
        <h2 id="send-proposal" className="text-h3 text-ink">{loaded.ownProposals.length > 0 ? "Send another proposal" : "Send a proposal"}</h2>
        {open ? (
          <>
            {userId ? null : (
              <p className="text-body-ui text-ink-muted">
                <Link href={signInHref} className="font-semibold text-ink underline underline-offset-4">Sign in</Link> to keep your proposals in your account, or send one with just your email.
              </p>
            )}
            {call.maxProposalsPerPerson > 1 ? <p className="text-caption text-ink-muted">Up to {call.maxProposalsPerPerson} proposals per person.</p> : <p className="text-caption text-ink-muted">One proposal per person.</p>}
            <ProposalForm mode={{ kind: "new", orgSlug: organisation.slug, eventSlug: event.slug, viewer: loaded.viewer }} formats={loaded.formats} fields={loaded.fields} />
          </>
        ) : (
          <p className="text-body-ui text-ink-muted">
            {call.phase === "upcoming" ? "Proposals open soon. Come back then." : call.phase === "draft" ? "The form appears here once the call is open." : "This call is closed and no longer takes proposals."}
          </p>
        )}
      </section>
    </div>
  );
}
