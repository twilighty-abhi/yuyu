"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Maximize, Minimize, WifiOff } from "lucide-react";
import { Chip, ProgressBar } from "@/components/ui/display";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { formatDayLong, formatDayShort, formatTime } from "@/lib/format/datetime";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { safeTimeZone } from "@/lib/timeZone";
import { minutesUntil, NOW_SCREEN_POLL_MS, nowAndNext, type NowScreenData, type NowScreenSession } from "@/lib/nowScreen";

/*
 * The "Now and next" venue screen (docs/FEATURES.md). Read-only: it shows
 * the clock in the event's time zone, what runs now in each track with its
 * progress and what is next, and polls a small JSON endpoint every
 * 30 seconds with `If-None-Match`. Between polls it moves on by itself. It
 * keeps the screen awake where the browser allows and never records a page
 * visit.
 */

type Props = {
  initialData: NowScreenData;
  initialEtag: string;
  /** Site-relative JSON endpoint, filters included. */
  pollUrl: string;
  /** Server time when the page was rendered (ms), so the first render matches. */
  serverNow: number;
};

type Status = "live" | "stale" | "gone";

function dayKey(value: number | string, timeZone: string) {
  return cachedDateTimeFormat("en-CA", { timeZone: safeTimeZone(timeZone), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
}

function subscribeFullscreen(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

function subscribeNothing() {
  return () => undefined;
}

export function NowScreen({ initialData, initialEtag, pollUrl, serverNow }: Props) {
  const [data, setData] = useState(initialData);
  const [status, setStatus] = useState<Status>("live");
  const [lastUpdate, setLastUpdate] = useState(serverNow);
  // Server time minus this device's clock: venue screens often have a wrong clock.
  const offset = useRef(0);
  const [now, setNow] = useState(serverNow);
  const etag = useRef(initialEtag);
  const fullscreen = useSyncExternalStore(subscribeFullscreen, () => Boolean(document.fullscreenElement), () => false);
  const canFullscreen = useSyncExternalStore(subscribeNothing, () => typeof document.documentElement.requestFullscreen === "function", () => false);

  // The clock and the now/next roll-over, once a second.
  useEffect(() => {
    offset.current = serverNow - Date.now();
    const tick = () => setNow(Date.now() + offset.current);
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [serverNow]);

  const poll = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(pollUrl, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json", "If-None-Match": etag.current },
        signal,
      });
      const date = Date.parse(response.headers.get("date") ?? "");
      if (Number.isFinite(date)) offset.current = date - Date.now();
      if (response.status === 304) {
        setStatus("live");
        setLastUpdate(Date.now() + offset.current);
        return;
      }
      if (response.status === 404) {
        // The link was revoked or the event is no longer shown: stop showing its programme.
        setStatus("gone");
        return;
      }
      if (!response.ok) {
        setStatus((current) => (current === "gone" ? current : "stale"));
        return;
      }
      const next = (await response.json()) as NowScreenData;
      etag.current = response.headers.get("etag") ?? "";
      setData(next);
      setStatus("live");
      setLastUpdate(Date.now() + offset.current);
    } catch {
      if (signal?.aborted) return;
      setStatus((current) => (current === "gone" ? current : "stale"));
    }
  }, [pollUrl]);

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    const run = () => { if (current) void poll(controller.signal); };
    const timer = window.setInterval(run, NOW_SCREEN_POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") run(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      current = false;
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll]);

  // Keep the screen awake where the browser supports it; the lock is lost when
  // the tab is hidden, so ask again when it is shown.
  useEffect(() => {
    let current = true;
    let sentinel: WakeLockSentinel | null = null;
    const request = async () => {
      if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (!current) { void lock.release(); return; }
        sentinel = lock;
      } catch {
        // Refused (battery saver, permissions policy): the screen still works.
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") void request(); };
    void request();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      current = false;
      document.removeEventListener("visibilitychange", onVisible);
      if (sentinel) void sentinel.release().catch(() => undefined);
    };
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void document.documentElement.requestFullscreen().catch(() => undefined);
  };

  const zone = data.event.timezone;
  const today = dayKey(now, zone);
  const startsAt = Date.parse(data.event.start);
  const endsAt = Date.parse(data.event.end);
  const ended = now >= endsAt;
  const anyLeft = data.tracks.some((track) => track.sessions.some((session) => Date.parse(session.end) > now));

  const timeLabel = (session: NowScreenSession, field: "start" | "end") => {
    const value = session[field];
    return dayKey(value, zone) === today ? formatTime(value, zone) : `${formatDayShort(value, zone, now)}, ${formatTime(value, zone)}`;
  };

  return (
    <div className="flex min-h-dvh flex-col gap-6 bg-canvas px-5 py-6 sm:px-10 sm:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-body-ui font-semibold text-ink-muted">{formatDayLong(now, zone, now)}</p>
          <h1 className="mt-1 text-display-m text-ink wrap-anywhere">{data.event.title}</h1>
        </div>
        <div className="flex items-center gap-3">
          <p className="font-sans text-[clamp(2.5rem,6vw,4.5rem)] font-bold leading-none tabular-nums text-ink" aria-label="Time at the event">
            <time dateTime={new Date(now).toISOString()}>{formatTime(now, zone)}</time>
          </p>
          {canFullscreen ? (
            <Button variant="quiet" size="sm" onClick={toggleFullscreen} startIcon={fullscreen ? <Minimize /> : <Maximize />}>
              {fullscreen ? "Exit full screen" : "Full screen"}
            </Button>
          ) : null}
        </div>
      </header>

      {status === "gone" ? (
        <div role="status" className="flex flex-1 items-center justify-center">
          <p className="max-w-xl text-center text-title text-ink-muted">This screen is no longer available. Ask the organiser for a new link.</p>
        </div>
      ) : (
        <>
          {data.notice ? (
            <p role="status" aria-live="polite" className="rounded-lg bg-accent-soft px-5 py-4 text-[clamp(1.125rem,2.4vw,1.75rem)] font-bold leading-snug text-accent-text wrap-anywhere">
              {data.notice}
            </p>
          ) : null}

          {status === "stale" ? (
            <p role="status" className="flex items-center gap-2 text-sm font-semibold text-warning-fg">
              <WifiOff aria-hidden className="size-4" /> Can’t reach the server. Showing the programme as of {formatTime(lastUpdate, zone)}.
            </p>
          ) : null}

          {data.tracks.length === 0 ? (
            <p className="flex flex-1 items-center justify-center text-center text-title text-ink-muted">
              {data.filtered ? "No track matches this screen’s room or track." : "The programme hasn’t been published yet."}
            </p>
          ) : ended && !anyLeft ? (
            <p className="flex flex-1 items-center justify-center text-center text-title text-ink-muted">This event has ended. Thank you for coming.</p>
          ) : (
            <>
              {now < startsAt ? (
                <p className="text-body-ui font-semibold text-ink-secondary">
                  Starts {dayKey(startsAt, zone) === today ? "today" : formatDayLong(startsAt, zone, now)} at {formatTime(startsAt, zone)}
                </p>
              ) : null}
              <ul className={cn("grid flex-1 content-start gap-5", data.tracks.length > 1 && "md:grid-cols-2", data.tracks.length > 2 && "xl:grid-cols-3")}>
                {data.tracks.map((track) => {
                  const { current, next, progress } = nowAndNext(track.sessions, now);
                  return (
                    <li key={track.id} className="flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5" aria-labelledby={`now-track-${track.id}`}>
                      <h2 id={`now-track-${track.id}`} className="font-sans text-[clamp(1.125rem,2vw,1.5rem)] font-bold text-ink wrap-anywhere">{track.name}</h2>
                      <div>
                        <p className="text-xs font-bold uppercase tracking-wide text-accent-text">Now</p>
                        {current ? (
                          <div className="mt-1.5 flex flex-col gap-2">
                            <p className="text-[clamp(1.25rem,2.6vw,2rem)] font-bold leading-tight text-ink wrap-anywhere">{current.title}</p>
                            {current.speakers.length > 0 ? <p className="text-body-ui text-ink-secondary">{current.speakers.join(", ")}</p> : null}
                            <p className="text-sm font-semibold text-ink-secondary tabular-nums">
                              {timeLabel(current, "start")} – {timeLabel(current, "end")}{current.type ? ` · ${current.type}` : ""}
                            </p>
                            <ProgressBar value={Math.round((progress ?? 0) * 100)} max={100} label={`${current.title} progress`} />
                            {current.lateMinutes > 0 || current.overrunMinutes > 0 ? (
                              <span className="flex flex-wrap gap-2">
                                {current.lateMinutes > 0 ? <Chip tone="warning" size="sm">Running {current.lateMinutes} min late</Chip> : null}
                                {current.overrunMinutes > 0 ? <Chip tone="warning" size="sm">Running {current.overrunMinutes} min over</Chip> : null}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <p className="mt-1.5 text-body-ui text-ink-muted">{next ? "Nothing on right now." : "No more sessions here."}</p>
                        )}
                      </div>
                      {next ? (
                        <div className="border-t border-line pt-4">
                          <p className="text-xs font-bold uppercase tracking-wide text-ink-muted">Next</p>
                          <p className="mt-1.5 text-[clamp(1.0625rem,2vw,1.375rem)] font-bold leading-snug text-ink wrap-anywhere">{next.title}</p>
                          {next.speakers.length > 0 ? <p className="text-sm text-ink-secondary">{next.speakers.join(", ")}</p> : null}
                          <p className="mt-1 text-sm font-semibold text-ink-secondary tabular-nums">
                            {timeLabel(next, "start")}
                            {dayKey(next.start, zone) === today ? ` · in ${minutesUntil(next.start, now)} min` : ""}
                          </p>
                          {next.lateMinutes > 0 ? (
                            <span className="mt-2 inline-flex"><Chip tone="warning" size="sm">Delayed {next.lateMinutes} min (planned {formatTime(next.plannedStart, zone)})</Chip></span>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
