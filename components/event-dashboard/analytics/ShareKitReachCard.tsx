import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadShareKitReach } from "@/lib/eventDashboard/shareKitReach";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";

/*
 * "Sign-ups by speaker and sponsor links" on the Analytics tab
 * (docs/FEATURES.md, "Share kits"). Counts only, from page visits.
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";
const KIND_LABEL = { speaker: "Speaker", sponsor: "Sponsor", attendee: "Guests" } as const;

function count(value: number) {
  return value.toLocaleString("en-GB");
}

export async function ShareKitReachCard({ ctx }: { ctx: EventDashboardContext }) {
  const hasPeople = ctx.event.speakers.length > 0 || ctx.event.sponsors.length > 0;
  const [reach, countingOn] = await Promise.all([loadShareKitReach(ctx.event.id), isPageAnalyticsEnabled()]);
  if (!reach && !hasPeople) return null;
  return (
    <section aria-labelledby="share-kit-reach-title" className={card} data-testid="share-kit-reach-card">
      <div>
        <h2 id="share-kit-reach-title" className="text-h4 text-ink">
          Sign-ups by speaker and sponsor links
        </h2>
        <p className="text-caption text-ink-muted">
          Visits and sign-ups that came through the tracked link in a speaker&apos;s or sponsor&apos;s share kit, or from guests sharing that they&apos;re going. Counted with page visits; nothing identifies who visited.
        </p>
        {!countingOn ? <p className="mt-1 text-caption font-semibold text-ink-secondary">Page visits are not counted on this Yuyu site, so these numbers stay at the numbers from before.</p> : null}
      </div>
      {reach ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[420px] text-left text-sm">
            <caption className="sr-only">Visits and sign-ups for each share kit link</caption>
            <thead>
              <tr className="border-b border-line text-caption text-ink-muted">
                <th scope="col" className="py-2 pr-3 font-semibold">Link</th>
                <th scope="col" className="py-2 pr-3 font-semibold">From</th>
                <th scope="col" className="py-2 pr-3 text-right font-semibold">Visits</th>
                <th scope="col" className="py-2 text-right font-semibold">Sign-ups</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {reach.rows.map((row) => (
                <tr key={`${row.kind}:${row.id ?? ""}`}>
                  <td className={row.removed ? "py-2 pr-3 italic text-ink-muted [overflow-wrap:anywhere]" : "py-2 pr-3 font-semibold text-ink [overflow-wrap:anywhere]"}>{row.name}</td>
                  <td className="py-2 pr-3 text-ink-secondary">{KIND_LABEL[row.kind]}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-ink">{count(row.visits)}</td>
                  <td className="py-2 text-right tabular-nums text-ink">{count(row.registrations)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-line font-semibold text-ink">
                <th scope="row" colSpan={2} className="py-2 pr-3 text-left">Total</th>
                <td className="py-2 pr-3 text-right tabular-nums">{count(reach.visits)}</td>
                <td className="py-2 text-right tabular-nums">{count(reach.registrations)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : (
        <p className="text-sm text-ink-secondary">No visits from share kit links yet. Open a speaker or sponsor in <strong>Event page</strong> and choose <strong>Share kit</strong> to get their link and images.</p>
      )}
    </section>
  );
}
