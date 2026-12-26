import { card, CardHeading } from "./AnalyticsSections";
import { formatDayTime } from "@/lib/format/datetime";
import type { SessionAttendanceRow } from "@/lib/eventDashboard/sessionAttendance";

/**
 * "Session attendance" on the Analytics tab (docs/SESSION_CHECK_IN.md): who
 * came to each session, against how many starred it. Counts only.
 */
export function SessionAttendanceCard({ rows, timeZone }: { rows: SessionAttendanceRow[]; timeZone: string }) {
  const showStars = rows.some((row) => row.starred !== null);
  const total = rows.reduce((sum, row) => sum + row.attended, 0);
  return (
    <section aria-labelledby="analytics-sessions-title" className={card}>
      <CardHeading id="analytics-sessions-title" title="Session attendance">
        {showStars ? "Guests checked in to each session, beside how many starred it in their agenda." : "Guests checked in to each session."}
      </CardHeading>
      <p className="text-body-ui text-ink-secondary">{total === 0 ? "No session check-ins yet." : `${total} session check-in${total === 1 ? "" : "s"} across ${rows.length} session${rows.length === 1 ? "" : "s"}.`}</p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[480px] text-left text-sm">
          <caption className="sr-only">Attendance per session</caption>
          <thead>
            <tr className="border-b border-line text-caption text-ink-muted">
              <th scope="col" className="py-2 pr-3 font-semibold">Session</th>
              <th scope="col" className="py-2 pr-3 font-semibold">Room and time</th>
              <th scope="col" className="py-2 pr-3 text-right font-semibold">Attended</th>
              {showStars ? <th scope="col" className="py-2 pr-3 text-right font-semibold">Starred</th> : null}
              {showStars ? <th scope="col" className="py-2 text-right font-semibold">Starred and came</th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.sessionId} className="border-b border-line last:border-b-0">
                <th scope="row" className="max-w-[16rem] py-2.5 pr-3 font-semibold text-ink">
                  <span className="block truncate" title={row.title}>{row.title}</span>
                  {row.archived ? <span className="block text-caption font-normal text-ink-muted">Not tracked now</span> : null}
                </th>
                <td className="py-2.5 pr-3 text-ink-secondary">{row.trackName} · {formatDayTime(row.start, timeZone)}</td>
                <td className="py-2.5 pr-3 text-right font-semibold text-ink">{row.attended}</td>
                {showStars ? <td className="py-2.5 pr-3 text-right text-ink">{row.starred ?? "—"}</td> : null}
                {showStars ? <td className="py-2.5 text-right text-ink-secondary">{row.starred ? `${row.starredAttended ?? 0} (${Math.round(((row.starredAttended ?? 0) / row.starred) * 100)}%)` : "—"}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
