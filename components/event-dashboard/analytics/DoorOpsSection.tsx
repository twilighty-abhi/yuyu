import { cn } from "@/lib/cn";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadDoorOps, loadLiveDoor, type DoorOps } from "@/lib/eventDashboard/doorOps";
import { formatDate, formatDayTime, formatTime, formatTimeRange } from "@/lib/format/datetime";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { prisma } from "@/lib/db";
import { DOOR_SOURCE_LABELS, SUSTAINED_WINDOW_MINUTES, isDoorLive, type DoorSource, type MinuteSummary } from "./doorOps";
import { LiveDoorCard } from "./LiveDoorCard";

/*
 * Door operations on the event Analytics tab: the "Live now" card while the
 * event is on, then how the door ran (busiest minute, best five minutes,
 * desk / app / station / offline, undos, staff, each day, check-in lists).
 * The panel only renders this for viewers with `canViewAnalytics`; operator
 * names are loaded for organisation owners and admins only.
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";

const SOURCE_ORDER: Array<{ key: DoorSource; tone: string }> = [
  { key: "desk", tone: "bg-accent" },
  { key: "mobile", tone: "bg-primary" },
  { key: "station", tone: "bg-success-solid" },
  { key: "offline", tone: "bg-brand-marigold" },
  { key: "api", tone: "bg-ink-muted" },
];

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

export async function DoorOpsSection({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, now } = ctx;
  if (!permissions.canViewAnalytics) return null;
  const live = isDoorLive(event, now);
  const [ops, liveDoor, openLists] = await Promise.all([
    loadDoorOps(event, permissions.isAdmin),
    live ? loadLiveDoor(event, now) : null,
    live
      ? prisma.checkInList.findMany({ where: { eventId: event.id, archived: false, sessionId: null }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, name: true } })
      : [],
  ]);
  if (!ops && !liveDoor) return null;
  return (
    <>
      {liveDoor ? (
        <LiveDoorCard
          eventId={event.id}
          initial={liveDoor}
          endsAt={event.endDateTime.toISOString()}
          timeZone={event.timezone}
          listNames={Object.fromEntries(openLists.map((list) => [list.id, list.name]))}
        />
      ) : null}
      {ops && ops.checkIns + ops.undos + ops.lists.length > 0 ? <DoorOpsCard ops={ops} timeZone={event.timezone} multiDay={formatDate(event.startDateTime, event.timezone) !== formatDate(event.endDateTime, event.timezone)} isAdmin={permissions.isAdmin} /> : null}
    </>
  );
}

function when(at: Date, timeZone: string, multiDay: boolean) {
  return multiDay ? formatDayTime(at, timeZone) : formatTime(at, timeZone);
}

function stretch(summary: MinuteSummary, timeZone: string) {
  if (!summary.sustained) return "—";
  const end = new Date(summary.sustained.start.getTime() + SUSTAINED_WINDOW_MINUTES * 60_000);
  return formatTimeRange(summary.sustained.start, end, timeZone, { withZone: false });
}

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="flex flex-col-reverse gap-0.5">
      <dt className="text-caption text-ink-muted">
        {label}
        {detail ? <span className="block">{detail}</span> : null}
      </dt>
      <dd className="font-display text-xl font-extrabold text-ink">{value}</dd>
    </div>
  );
}

function DoorOpsCard({ ops, timeZone, multiDay, isAdmin }: { ops: DoorOps; timeZone: string; multiDay: boolean; isAdmin: boolean }) {
  const staffLine = ops.staff === 0 ? (ops.station ? "Only the door station checked guests in" : "No team member checked guests in") : `${plural(ops.staff, "person", "people")} checked guests in${ops.station ? ", plus the door station" : ""}`;
  return (
    <section aria-labelledby="analytics-door-ops-title" className={card}>
      <div>
        <h2 id="analytics-door-ops-title" className="text-h4 text-ink">
          How the door ran
        </h2>
        <p className="text-caption text-ink-muted">
          Every check-in and undo, in the event&apos;s timezone. Unlike the guest counts above, a guest checked in twice (or once a day) counts each time.
        </p>
      </div>

      {ops.checkIns + ops.undos > 0 ? (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Check-ins" value={String(ops.checkIns)} />
            <Stat label="Busiest minute" value={ops.peak ? String(ops.peak.count) : "—"} detail={ops.peak ? when(ops.peak.minute, timeZone, multiDay) : undefined} />
            <Stat label={`Best ${SUSTAINED_WINDOW_MINUTES} minutes, per minute`} value={ops.sustained ? String(ops.sustained.perMinute) : "—"} detail={ops.sustained ? stretch(ops, timeZone) : undefined} />
            <Stat label="Check-ins undone" value={String(ops.undos)} />
          </dl>
          <p className="text-sm text-ink-secondary" data-testid="door-ops-staff">
            {staffLine}.
          </p>

          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold text-ink-secondary">How check-ins were made</h3>
            <ul className="flex flex-col divide-y divide-line">
              {SOURCE_ORDER.map((part) => {
                const value = ops.sources[part.key];
                const percent = ops.checkIns > 0 ? Math.round((value / ops.checkIns) * 100) : 0;
                return (
                  <li key={part.key} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5 first:pt-0 last:pb-0">
                    <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", part.tone)} />
                    <span className="flex flex-col">
                      <span className="text-sm font-semibold text-ink">{DOOR_SOURCE_LABELS[part.key].label}</span>
                      <span className="text-caption text-ink-muted">{DOOR_SOURCE_LABELS[part.key].hint}</span>
                    </span>
                    <span className="text-right">
                      <strong className="text-ink">{value}</strong>
                      <span className="block text-caption text-ink-muted">{percent}%</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      ) : null}

      {ops.days ? (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-ink-secondary">Each day</h3>
          <Table label="Check-ins on each day">
            <THead>
              <tr>
                <TH>Day</TH>
                <TH className="text-right">Check-ins</TH>
                <TH className="text-right">Undone</TH>
                <TH>Busiest minute</TH>
                <TH>Best {SUSTAINED_WINDOW_MINUTES} minutes</TH>
              </tr>
            </THead>
            <TBody>
              {ops.days.map((day) => (
                <TR key={day.date}>
                  <TD>{day.label}</TD>
                  <TD className="text-right tabular-nums">{day.checkIns}</TD>
                  <TD className="text-right tabular-nums">{day.undos}</TD>
                  <TD>{day.peak ? `${day.peak.count} at ${formatTime(day.peak.minute, timeZone)}` : "—"}</TD>
                  <TD>{day.sustained ? `${day.sustained.perMinute} a minute, ${stretch(day, timeZone)}` : "—"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      ) : null}

      {isAdmin && ops.operators && ops.operators.rows.length > 0 ? (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-ink-secondary">Who checked people in</h3>
          <Table label="Check-ins by team member">
            <THead>
              <tr>
                <TH>Checked in by</TH>
                <TH className="text-right">Check-ins</TH>
                <TH className="text-right">Undone</TH>
              </tr>
            </THead>
            <TBody>
              {ops.operators.rows.map((row, index) => (
                <TR key={`${row.kind}-${index}`}>
                  <TD className={row.kind === "person" ? undefined : "text-ink-muted"}>{row.label}</TD>
                  <TD className="text-right tabular-nums">{row.checkIns}</TD>
                  <TD className="text-right tabular-nums">{row.undos}</TD>
                </TR>
              ))}
              {ops.operators.others ? (
                <TR>
                  <TD className="text-ink-muted">{plural(ops.operators.others.people, "other person", "other people")}</TD>
                  <TD className="text-right tabular-nums">{ops.operators.others.checkIns}</TD>
                  <TD className="text-right tabular-nums">{ops.operators.others.undos}</TD>
                </TR>
              ) : null}
            </TBody>
          </Table>
          <p className="text-caption text-ink-muted">Only owners, admins and roles that manage every event see names here.</p>
        </div>
      ) : null}

      {ops.lists.length > 0 ? (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-ink-secondary">Check-in lists</h3>
          <Table label="Check-ins on each check-in list">
            <THead>
              <tr>
                <TH>List</TH>
                <TH className="text-right">Check-ins</TH>
                <TH className="text-right">Undone</TH>
                <TH>Busiest minute</TH>
              </tr>
            </THead>
            <TBody>
              {ops.lists.map((list) => (
                <TR key={list.id}>
                  <TD>
                    {list.name}
                    {list.archived ? <span className="text-ink-muted"> (archived)</span> : null}
                  </TD>
                  <TD className="text-right tabular-nums">{list.checkIns}</TD>
                  <TD className="text-right tabular-nums">{list.undos}</TD>
                  <TD>{list.peak ? `${list.peak.count} at ${when(list.peak.minute, timeZone, multiDay)}` : "—"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      ) : null}

      {ops.truncated ? <p className="text-caption text-ink-muted">This event has more check-in activity than this card reads, so the busiest times cover its first week.</p> : null}
    </section>
  );
}
