import { DROP_OFF_MIN, loadEventFieldDropOff, loadEventFormFunnel, loadGroupFieldDropOff, loadGroupFormFunnel, type FieldDropOff } from "@/lib/formAnalytics/read";

/*
 * "Where people stop" (docs/FEATURES.md, "Registration form"): for people
 * who left the registration form without registering, the question they were
 * on and the furthest one they reached, and which questions asked for a fix
 * when Register was pressed. Counts per question key only; questions with
 * fewer than three of each are added up so no single person stands out.
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";

export function FieldDropOffCard({ rows, abandoned, blocked, scope = "event" }: { rows: FieldDropOff[]; abandoned: number; blocked: number; scope?: "event" | "group" }) {
  const enough = (abandoned >= DROP_OFF_MIN || blocked >= DROP_OFF_MIN) && rows.length > 0;
  return (
    <section aria-labelledby="form-drop-off-title" className={card}>
      <div>
        <h2 id="form-drop-off-title" className="text-h4 text-ink">
          Where people stop
        </h2>
        <p className="text-caption text-ink-muted">
          For people who started the registration form and left without registering: the question they were on when they left. Also the questions that asked for a fix when Register was pressed.
          {scope === "group" ? " Each child's name, age and events count together under Children." : null}
        </p>
      </div>
      {!enough ? (
        <p className="text-body-ui text-ink-secondary">Not enough people have left the form or needed a fix yet to show where they stop.</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[30rem] text-sm">
              <caption className="sr-only">Where people stop, in form order</caption>
              <thead>
                <tr className="border-b border-line text-left text-caption text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-semibold">Question</th>
                  <th scope="col" className="py-2 pr-3 text-right font-semibold">Left here</th>
                  <th scope="col" className="py-2 pr-3 text-right font-semibold">Furthest reached</th>
                  <th scope="col" className="py-2 text-right font-semibold">Needed a fix</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((row) => (
                  <tr key={`${row.kind}:${row.key}`}>
                    <th scope="row" className={row.kind === "other" || row.kind === "removed" ? "max-w-64 py-2 pr-3 text-left font-normal text-ink-muted" : "max-w-64 truncate py-2 pr-3 text-left font-semibold text-ink"} title={row.label}>
                      {row.label}
                    </th>
                    <td className="py-2 pr-3 text-right tabular-nums text-ink">
                      {row.lastTouched}
                      {row.shareOfAbandoned != null && row.lastTouched > 0 ? <span className="ml-1 text-caption text-ink-muted">({row.shareOfAbandoned}%)</span> : null}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums text-ink">{row.furthest}</td>
                    <td className="py-2 text-right tabular-nums text-ink">{row.blocked}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-caption text-ink-muted">
            Many people leaving at one question usually means it is unclear, too personal, or asks for something people don&apos;t have to hand. Questions where fewer than {DROP_OFF_MIN} people stopped or needed a fix are counted under &ldquo;Other questions&rdquo;. Answers are never recorded.
          </p>
        </>
      )}
    </section>
  );
}

/** The event Analytics tab's card, shown once someone has started the form. */
export async function EventFieldDropOffCard({ eventId, now }: { eventId: string; now: Date }) {
  const funnel = await loadEventFormFunnel(eventId, now);
  if (!funnel || funnel.started === 0) return null;
  const rows = await loadEventFieldDropOff(eventId, funnel.abandoned);
  return <FieldDropOffCard rows={rows} abandoned={funnel.abandoned} blocked={funnel.blocked} />;
}

/** The event group dashboard page's card, shown once someone has started the group's form. */
export async function GroupFieldDropOffCard({ groupId, now }: { groupId: string; now: Date }) {
  const funnel = await loadGroupFormFunnel(groupId, now);
  if (!funnel || funnel.started === 0) return null;
  const rows = await loadGroupFieldDropOff(groupId, funnel.abandoned);
  return <FieldDropOffCard rows={rows} abandoned={funnel.abandoned} blocked={funnel.blocked} scope="group" />;
}
