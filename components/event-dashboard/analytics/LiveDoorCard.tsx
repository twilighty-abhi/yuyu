"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/format/datetime";
import { LIVE_BACKOFF_MS, LIVE_POLL_MS, liveRate, liveSentence, parseLiveDoor, shouldPollLive, type LiveDoor } from "./doorOps";

/*
 * "Live now" on the event Analytics tab while the event is on. It asks
 * GET /api/events/:eventId/analytics/live for counts every 15 seconds while
 * the tab is visible and the browser is online, pauses while hidden, asks
 * once more on return, and stops for good after the event ends or on a 404
 * (access removed). A 429 waits a minute. Screen readers hear one polite
 * sentence when the numbers change.
 */

type Status = "live" | "paused" | "ended" | "stopped";

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";
const RETRY_MS = 30_000;

export function LiveDoorCard({
  eventId,
  initial,
  endsAt,
  timeZone,
  listNames,
}: {
  eventId: string;
  initial: LiveDoor;
  endsAt: string;
  timeZone: string;
  listNames: Record<string, string>;
}) {
  const [live, setLive] = useState(initial);
  const [status, setStatus] = useState<Status>("live");

  useEffect(() => {
    // Each effect run owns its timer and flag, so React's development
    // double-invoked effects never leave two pollers running.
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    const end = Date.parse(endsAt);
    const url = `/api/events/${encodeURIComponent(eventId)}/analytics/live`;

    const schedule = (delay: number) => {
      if (timer) clearTimeout(timer);
      timer = active ? setTimeout(() => void tick(), delay) : null;
    };

    const tick = async () => {
      if (!active || inFlight) return;
      if (Date.now() > end) {
        setStatus("ended");
        return;
      }
      if (!shouldPollLive({ visible: document.visibilityState === "visible", online: navigator.onLine, now: Date.now(), endsAt: end })) {
        setStatus("paused");
        return;
      }
      inFlight = true;
      try {
        const response = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" } });
        if (!active) return;
        if (response.status === 404) {
          setStatus("stopped");
          return;
        }
        if (response.status === 429) {
          schedule(LIVE_BACKOFF_MS);
          return;
        }
        const next = response.ok ? parseLiveDoor(await response.json().catch(() => null)) : null;
        if (!active) return;
        if (next) {
          setLive(next);
          setStatus("live");
          schedule(LIVE_POLL_MS);
        } else {
          schedule(RETRY_MS);
        }
      } catch {
        if (active) schedule(RETRY_MS);
      } finally {
        inFlight = false;
      }
    };

    const wake = () => {
      if (!active || document.visibilityState !== "visible" || !navigator.onLine) return;
      if (Date.now() > end) {
        setStatus("ended");
        return;
      }
      setStatus("live");
      if (timer) clearTimeout(timer);
      timer = null;
      void tick();
    };

    schedule(LIVE_POLL_MS);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [eventId, endsAt]);

  const rate = liveRate(live);
  const footer =
    status === "ended"
      ? "The event has ended. Reload the page for the final numbers."
      : status === "stopped"
        ? "Live numbers stopped. Reload the page to try again."
        : status === "paused"
          ? `Paused while this tab is in the background · updated ${formatTime(live.asOf, timeZone)}`
          : `Updated ${formatTime(live.asOf, timeZone)} · refreshes every 15 seconds while this tab is open`;
  const lists = live.lists.filter((list) => listNames[list.id]);

  return (
    <section aria-labelledby="analytics-live-title" className={card} data-testid="live-door-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="analytics-live-title" className="flex items-center gap-2 text-h4 text-ink">
          <span aria-hidden className={cn("size-2.5 rounded-full", status === "live" ? "bg-success-solid motion-safe:animate-pulse" : "bg-track")} />
          Live now
        </h2>
        <p className="text-caption text-ink-muted">{footer}</p>
      </div>

      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">
            {live.day ? `Checked in on day ${live.day}` : "Checked in"} · of {live.going} going
          </dt>
          <dd className="font-display text-3xl font-extrabold leading-none text-ink" data-testid="live-door-checked-in">
            {live.checkedIn}
          </dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Last 15 minutes · about {rate} a minute</dt>
          <dd className="font-display text-3xl font-extrabold leading-none text-ink" data-testid="live-door-last-15">
            {live.arrivalsLast15Minutes}
          </dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Last hour</dt>
          <dd className="font-display text-3xl font-extrabold leading-none text-ink">{live.arrivalsLastHour}</dd>
        </div>
      </dl>

      {lists.length > 0 ? (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-ink-secondary">Open check-in lists</h3>
          <ul className="flex flex-col gap-3">
            {lists.map((list) => {
              const share = list.eligible > 0 ? Math.min(1, list.collected / list.eligible) : 0;
              return (
                <li key={list.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
                  <span className="min-w-0 truncate text-sm font-semibold text-ink" title={listNames[list.id]}>
                    {listNames[list.id]}
                  </span>
                  <span className="text-right text-sm">
                    <strong className="text-ink">{list.collected}</strong>
                    <span className="text-ink-muted"> of {list.eligible}</span>
                  </span>
                  <span aria-hidden className="col-span-2 block h-2 w-full overflow-hidden rounded-full bg-track">
                    <span className="block h-full rounded-full bg-accent" style={{ width: `${share > 0 ? Math.max(2, Math.round(share * 100)) : 0}%` }} />
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <p className="sr-only" aria-live="polite">
        {liveSentence(live)}
      </p>
    </section>
  );
}
