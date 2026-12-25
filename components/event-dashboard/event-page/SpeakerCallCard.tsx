import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import type { CallPhase } from "@/lib/speakerCall";

const PHASE_LABEL: Record<CallPhase, string> = { draft: "Draft", upcoming: "Opens later", open: "Taking proposals", closed: "Closed" };

/**
 * The call for speakers in "Page & programme" (docs/SPEAKER_CALL.md), for
 * owners and admins only: its state, a link to the call's page and, once
 * proposals arrive, to the review list.
 */
export function SpeakerCallCard({ href, reviewHref, phase, submitted }: { href: string; reviewHref?: string; phase: CallPhase | null; submitted: number }) {
  return (
    <section aria-labelledby="speaker-call-card-title" className="flex flex-wrap items-center gap-4 rounded-2xl border border-line bg-subtle p-5">
      <div className="min-w-0 flex-[1_1_240px]">
        <h2 id="speaker-call-card-title" className="flex flex-wrap items-center gap-2 text-h4 text-ink">
          Call for speakers {phase ? <Chip size="sm" tone={phase === "open" ? "success" : "outline"}>{PHASE_LABEL[phase]}</Chip> : null}
        </h2>
        <p className="mt-0.5 text-body-ui text-ink-secondary">
          {phase ? `${submitted === 1 ? "1 proposal" : `${submitted} proposals`} waiting.` : "Collect talk proposals on a page of your event."}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {phase && submitted > 0 && reviewHref ? (
          <Button asChild variant="quiet">
            <Link href={reviewHref}>Review proposals</Link>
          </Button>
        ) : null}
        <Button asChild variant="secondary">
          <Link href={href}>
            {phase ? "Manage the call" : "Set up a call"}
            <ArrowRight aria-hidden className="size-4" />
          </Link>
        </Button>
      </div>
    </section>
  );
}
