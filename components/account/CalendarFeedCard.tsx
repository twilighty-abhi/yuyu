"use client";

import { useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CalendarSync, Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { cn } from "@/lib/cn";
import { calendarSubscribeLinks } from "@/lib/calendarInvite";
import { formatRelativeTime, viewerTimeZone } from "@/lib/format/datetime";
import { createPersonalCalendarFeed, revokePersonalCalendarFeed } from "@/app/actions/calendar-feed";
import type { PersonalCalendarFeedStatus } from "@/lib/core/calendarFeeds";

const subscribe = () => () => {};

/** A stored time in the viewer's own zone, filled in by the browser (the server renders nothing). */
function LocalTime({ value }: { value: string }) {
  const label = useSyncExternalStore(subscribe, () => formatRelativeTime(value, viewerTimeZone()), () => null);
  return <time dateTime={value}>{label ?? ""}</time>;
}

/**
 * Account → Registrations → "Subscribe in your calendar" (docs/FEATURES.md,
 * "Calendar feeds"). The link is shown once, right after it is made: only
 * its digest is stored, so a lost link is replaced rather than shown again.
 */
export function CalendarFeedCard({ status, className }: { status: PersonalCalendarFeedStatus; className?: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedUrl, setFeedUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const create = () => {
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await createPersonalCalendarFeed();
      if (!result.ok || !result.data) {
        setError(result.ok ? "We couldn't make your link. Please try again." : result.error);
        return;
      }
      setFeedUrl(result.data.feedUrl);
      setConfirmReplace(false);
      setCopied(false);
      setNotice(result.data.replaced ? "Your new link is ready. The old one has stopped working." : null);
      router.refresh();
    });
  };

  const turnOff = () => {
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await revokePersonalCalendarFeed();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setFeedUrl(null);
      setConfirmReplace(false);
      setNotice("Your calendar link is off. Calendars subscribed to it will stop updating.");
      router.refresh();
    });
  };

  const copy = async () => {
    if (!feedUrl) return;
    try {
      await navigator.clipboard.writeText(feedUrl);
      setCopied(true);
    } catch {
      setError("Copy didn't work in this browser. Select the link and copy it yourself.");
    }
  };

  const links = feedUrl ? calendarSubscribeLinks(feedUrl) : null;

  return (
    <section id="calendar-feed" aria-labelledby="calendar-feed-title" className={cn("rounded-2xl border border-line bg-canvas p-5 sm:p-6", className)}>
      <div className="flex flex-col gap-4 md:flex-row md:items-start">
        <div className="min-w-0 flex-1">
          <h2 id="calendar-feed-title" className="text-h4 text-ink">Subscribe in your calendar</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">
            A private link that shows your confirmed registrations in Google Calendar, Apple Calendar, Outlook or any calendar app, and keeps them up to date when times change or an event is cancelled. It links to event pages, never to your tickets.
          </p>
        </div>
        {!status && !feedUrl ? (
          <Button type="button" variant="secondary" onClick={create} loading={pending} loadingLabel="Making your link…" startIcon={<CalendarSync />} className="self-start">
            Make a calendar link
          </Button>
        ) : null}
      </div>

      {links ? (
        <div className="mt-4 flex flex-col gap-3">
          <Field label="Your calendar link" helperText="Shown only now. Anyone with this link can see your registrations, so keep it to yourself.">
            <Input readOnly value={links.feed} onFocus={(event) => event.currentTarget.select()} className="font-mono text-sm" />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="primary" size="sm" onClick={copy} startIcon={copied ? <Check /> : <Copy />}>
              {copied ? "Link copied" : "Copy link"}
            </Button>
            <Button asChild variant="secondary" size="sm">
              <a href={links.webcal}>Open in Apple Calendar or Outlook</a>
            </Button>
            <Button asChild variant="secondary" size="sm">
              <a href={links.google} target="_blank" rel="noopener noreferrer">Add to Google Calendar</a>
            </Button>
          </div>
        </div>
      ) : null}

      {status ? (
        <div className="mt-4 flex flex-col gap-3">
          <p className="text-body-ui text-ink">
            Your calendar link is on. Made <LocalTime value={status.createdAt} />
            {status.lastUsedAt ? (
              <>
                {" "}· last read by a calendar app <LocalTime value={status.lastUsedAt} />
              </>
            ) : (
              " · not read by a calendar app yet"
            )}
            .
          </p>
          {confirmReplace ? (
            <Callout
              tone="warning"
              title="Make a new link?"
              action={
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="primary" size="sm" onClick={create} loading={pending} loadingLabel="Making your link…">
                    Make a new link
                  </Button>
                  <Button type="button" variant="quiet" size="sm" onClick={() => setConfirmReplace(false)} disabled={pending}>
                    Keep the current link
                  </Button>
                </div>
              }
            >
              The current link stops working straight away. Calendars subscribed to it stop updating until you add the new one.
            </Callout>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => setConfirmReplace(true)} disabled={pending}>
                Make a new link
              </Button>
              <Button type="button" variant="dangerQuiet" size="sm" onClick={turnOff} loading={pending && !confirmReplace} loadingLabel="Turning off…">
                Turn off
              </Button>
            </div>
          )}
          {!feedUrl ? <p className="text-caption text-ink-muted">Lost the link? Make a new one: for your privacy, Yuyu can&apos;t show a link again after it&apos;s made.</p> : null}
        </div>
      ) : null}

      <div aria-live="polite">
        {error ? <Callout tone="danger" role="alert" className="mt-4">{error}</Callout> : null}
        {notice && !error ? <p className="mt-3 text-sm text-ink-muted">{notice}</p> : null}
      </div>
    </section>
  );
}
