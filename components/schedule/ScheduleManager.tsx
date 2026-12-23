"use client";
import { useState, useTransition } from "react";
import { Plus } from "lucide-react";
import { saveScheduleItem, setScheduleDelay } from "@/app/actions/schedule";
import { useToast } from "@/components/feedback/ToastProvider";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { formatDayTime, formatTime } from "@/lib/format/datetime";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";

type ScheduleItem = { id: string; title: string; description: string; startDateTime: string; endDateTime: string; delayMinutes: number; delayInstanceId?: string | null };

function nextSessionTimes(items: ScheduleItem[], defaultDate: string, timeZone: string) {
  if (items.length === 0) return { start: defaultDate ? `${defaultDate}T09:00` : "", end: defaultDate ? `${defaultDate}T10:00` : "" };
  const latestEnd = new Date(items[items.length - 1]!.endDateTime);
  const start = new Date(latestEnd.getTime() + 5 * 60_000);
  const end = new Date(start.getTime() + 60 * 60_000);
  return { start: zonedDatetimeLocalValue(start, timeZone), end: zonedDatetimeLocalValue(end, timeZone) };
}

/** Times are typed and shown in the series' time zone, whatever the browser's zone. */
function addMinutesLocal(value: string, minutes: number, timeZone: string) {
  const iso = zonedInputToIso(value, timeZone);
  return iso ? zonedDatetimeLocalValue(new Date(new Date(iso).getTime() + minutes * 60_000), timeZone) : "";
}

export function ScheduleManager({ organisationSlug, eventId, eventSeriesId, items, defaultDate = "", timeZone, liveOccurrence }: { organisationSlug: string; eventId?: string; eventSeriesId?: string; items: ScheduleItem[]; defaultDate?: string; timeZone: string; liveOccurrence: { id: string; startDateTime: string } | null }) {
  const defaults = nextSessionTimes(items, defaultDate, timeZone);
  const router = useRouter(); const { showToast } = useToast(); const [pending, startTransition] = useTransition(); const [title, setTitle] = useState(""); const [start, setStart] = useState(defaults.start); const [end, setEnd] = useState(defaults.end);
  const target = { organisationSlug, eventId, eventSeriesId };
  return (
    <section aria-labelledby="schedule-manager-title" className="flex flex-col gap-3">
      <Card as="section">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            startTransition(async () => {
              const res = await saveScheduleItem({ ...target, title, startDateTime: start, endDateTime: end });
              if (!res.ok) return showToast(res.error, "error");
              const nextStart = addMinutesLocal(end, 5, timeZone);
              setTitle("");
              setStart(nextStart);
              setEnd(nextStart ? addMinutesLocal(nextStart, 60, timeZone) : "");
              showToast("Schedule item added", "success");
              router.refresh();
            });
          }}
        >
          <div>
            <h2 id="schedule-manager-title" className="text-h4 text-ink">Schedule</h2>
            <p className="mt-1 text-body-ui text-ink-muted">Enter times for one date of the series, in its time zone ({timeZone}). Every date shows the same local times. New sessions begin five minutes after the previous session ends. A delay you set applies to the next or current date only.</p>
          </div>
          <Field label="Session title" required>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Starts" required>
              <Input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
            </Field>
            <Field label="Ends" required>
              <Input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
            </Field>
          </div>
          <div>
            <Button type="submit" disabled={pending} variant="primary" startIcon={<Plus />}>
              Add session
            </Button>
          </div>
        </form>
      </Card>
      {items.length > 0 ? (
        <ol className="flex flex-col gap-2.5">
          {items.map((item) => (
            <li key={item.id} className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-semibold text-ink">{item.title}</p>
                <p className="text-sm text-ink-muted">{formatDayTime(item.startDateTime, timeZone)} – {formatTime(item.endDateTime, timeZone)}</p>
              </div>
              {liveOccurrence ? (
              <Field label={`Running late on ${formatDayTime(liveOccurrence.startDateTime, timeZone)} (min)`} className="sm:w-56">
                <Input
                  type="number"
                  min={0}
                  defaultValue={item.delayInstanceId === liveOccurrence.id ? item.delayMinutes : 0}
                  disabled={pending}
                  className="py-2"
                  onBlur={(e) => {
                    const delayMinutes = Number(e.target.value);
                    const current = item.delayInstanceId === liveOccurrence.id ? item.delayMinutes : 0;
                    if (!Number.isInteger(delayMinutes) || delayMinutes < 0 || delayMinutes === current) return;
                    startTransition(async () => {
                      const res = await setScheduleDelay({ ...target, itemId: item.id, delayMinutes });
                      if (!res.ok) showToast(res.error, "error");
                      else {
                        showToast("Schedule delay updated", "success");
                        router.refresh();
                      }
                    });
                  }}
                />
              </Field>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
