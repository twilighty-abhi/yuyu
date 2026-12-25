"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Clock, Star } from "lucide-react";
import { keepLocalAgendaStars, toggleAgendaStar } from "@/app/actions/agenda";
import { StarButton } from "@/components/agenda/StarButton";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { agendaClashes, localAgendaKey, parseLocalAgenda, type AgendaSession } from "@/lib/agenda";
import { formatDayShort, formatTimeRange } from "@/lib/format/datetime";

/*
 * "My agenda" (docs/FEATURES.md, "Personal agenda") on the ticket page and in
 * Account → Registrations: the starred sessions at live times with clash
 * warnings, a way to star more from the programme, and, on the ticket page,
 * an offer to keep stars made in this browser before registering.
 */

export type AgendaHolderProp = { kind: "ticket"; ticketToken: string } | { kind: "account" };

function readLocal(key: string) {
  try {
    return parseLocalAgenda(window.localStorage.getItem(key));
  } catch {
    return [];
  }
}

function clearLocal(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage turned off: nothing was kept.
  }
}

export function AgendaPanel({
  holder,
  orgSlug,
  eventSlug,
  eventId,
  eventTitle,
  timeZone,
  programme,
  initialStarredIds,
  offerLocalStars = false,
  headingLevel = "h2",
}: {
  holder: AgendaHolderProp;
  orgSlug: string;
  eventSlug: string;
  eventId: string;
  /** Shown in the heading when several agendas are listed (Account → Registrations). */
  eventTitle?: string;
  timeZone: string;
  programme: AgendaSession[];
  initialStarredIds: string[];
  offerLocalStars?: boolean;
  headingLevel?: "h2" | "h3";
}) {
  const [starred, setStarred] = useState<Set<string>>(() => new Set(initialStarredIds));
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [localIds, setLocalIds] = useState<string[]>([]);
  const [keeping, setKeeping] = useState(false);
  const [kept, setKept] = useState<number | null>(null);
  const storageKey = localAgendaKey(orgSlug, eventSlug);
  const Heading = headingLevel;
  const headingId = `agenda-${eventId}`;

  useEffect(() => {
    if (!offerLocalStars) return;
    const timer = window.setTimeout(() => setLocalIds(readLocal(storageKey)), 0);
    return () => window.clearTimeout(timer);
  }, [offerLocalStars, storageKey]);

  const byId = useMemo(() => new Map(programme.map((session) => [session.id, session])), [programme]);
  const mine = useMemo(() => programme.filter((session) => starred.has(session.id)), [programme, starred]);
  const clashes = useMemo(() => agendaClashes(mine), [mine]);
  // Local stars still worth offering: published sessions of this event not already starred.
  const offer = localIds.filter((id) => byId.has(id) && !starred.has(id));
  const base = holder.kind === "ticket" ? { ticketToken: holder.ticketToken } : { eventId };

  function toggle(sessionId: string) {
    const next = !starred.has(sessionId);
    const apply = (on: boolean) =>
      setStarred((previous) => {
        const copy = new Set(previous);
        if (on) copy.add(sessionId);
        else copy.delete(sessionId);
        return copy;
      });
    setError(null);
    apply(next);
    setBusy((previous) => new Set(previous).add(sessionId));
    void toggleAgendaStar({ ...base, sessionId, starred: next })
      .then((result) => {
        if (!result.ok) {
          apply(!next);
          setError(result.error);
        }
      })
      .catch(() => {
        apply(!next);
        setError("Your agenda couldn't be saved. Please try again.");
      })
      .finally(() =>
        setBusy((previous) => {
          const copy = new Set(previous);
          copy.delete(sessionId);
          return copy;
        }),
      );
  }

  function keepLocal() {
    setError(null);
    setKeeping(true);
    void keepLocalAgendaStars({ ...base, sessionIds: offer })
      .then((result) => {
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setStarred((previous) => new Set([...previous, ...offer]));
        setKept(offer.length);
        setLocalIds([]);
        clearLocal(storageKey);
      })
      .catch(() => setError("Your agenda couldn't be saved. Please try again."))
      .finally(() => setKeeping(false));
  }

  function dismissLocal() {
    setLocalIds([]);
    clearLocal(storageKey);
  }

  const programmeHref = `/${orgSlug}/${eventSlug}/schedule`;
  const sessionHref = (session: AgendaSession) => `/${orgSlug}/${eventSlug}/sessions/${session.slug}`;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 rounded-xl border border-line bg-canvas p-5" data-testid="agenda-panel">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Heading id={headingId} className="flex items-center gap-2 text-h3 text-ink">
          <Star aria-hidden className="size-5 fill-current text-accent-text" />
          {eventTitle ? <span className="wrap-anywhere">{eventTitle}</span> : "My agenda"}
        </Heading>
        <Link href={programmeHref} className="text-sm font-semibold text-ink-secondary underline-offset-4 hover:text-ink hover:underline">
          Programme
        </Link>
      </div>

      {offer.length > 0 ? (
        <Callout
          tone="info"
          title={offer.length === 1 ? "You starred 1 session in this browser" : `You starred ${offer.length} sessions in this browser`}
          action={
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" onClick={keepLocal} loading={keeping} disabled={keeping}>
                Add to my agenda
              </Button>
              <Button size="sm" variant="quiet" onClick={dismissLocal} disabled={keeping}>
                No thanks
              </Button>
            </div>
          }
        >
          You starred them before registering. Add them to your agenda to keep them with your registration.
        </Callout>
      ) : null}
      {kept !== null ? (
        <p role="status" className="text-sm font-semibold text-success-fg">
          {kept === 1 ? "1 session added to your agenda." : `${kept} sessions added to your agenda.`}
        </p>
      ) : null}

      {mine.length === 0 ? (
        <p className="text-body-ui text-ink-secondary">No sessions starred yet. Star the talks and workshops you want to catch, and they’ll be listed here with any clashes.</p>
      ) : (
        <ol className="flex flex-col divide-y divide-line" aria-label="Starred sessions">
          {mine.map((session) => {
            const clashTitles = (clashes.get(session.id) ?? []).map((id) => byId.get(id)?.title).filter(Boolean);
            return (
              <li key={session.id} className="flex items-start gap-2 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-accent-text">
                    {formatDayShort(session.start, timeZone)} · {formatTimeRange(session.start, session.end, timeZone)}
                  </p>
                  <Link href={sessionHref(session)} className="block text-[16px] font-bold leading-snug text-ink wrap-anywhere underline-offset-4 hover:underline">
                    {session.title}
                  </Link>
                  <p className="text-sm text-ink-muted">{[session.trackName, session.type].filter(Boolean).join(" · ")}</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {session.delayMinutes > 0 ? (
                      <Chip tone="warning" size="sm" icon={<Clock />}>
                        Running {session.delayMinutes} min late
                      </Chip>
                    ) : null}
                    {session.overrunMinutes > 0 ? (
                      <Chip tone="warning" size="sm" icon={<Clock />}>
                        Running {session.overrunMinutes} min over
                      </Chip>
                    ) : null}
                    {clashTitles.length > 0 ? (
                      <Chip tone="danger" size="sm" icon={<AlertTriangle />} wrap>
                        Clashes with {clashTitles.join(", ")}
                      </Chip>
                    ) : null}
                  </div>
                </div>
                <StarButton starred sessionTitle={session.title} onToggle={() => toggle(session.id)} disabled={busy.has(session.id)} size="sm" />
              </li>
            );
          })}
        </ol>
      )}

      {programme.length > mine.length ? (
        <details className="group rounded-lg bg-subtle px-4 py-3">
          <summary className="cursor-pointer text-sm font-semibold text-ink">Star more sessions</summary>
          <ul className="mt-2 flex flex-col divide-y divide-line" aria-label="Programme sessions">
            {programme
              .filter((session) => !starred.has(session.id))
              .map((session) => (
                <li key={session.id} className="flex items-center gap-2 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-ink-muted">
                      {formatDayShort(session.start, timeZone)} · {formatTimeRange(session.start, session.end, timeZone)} · {session.trackName}
                    </p>
                    <p className="text-sm font-semibold text-ink wrap-anywhere">{session.title}</p>
                  </div>
                  <StarButton starred={false} sessionTitle={session.title} onToggle={() => toggle(session.id)} disabled={busy.has(session.id)} size="sm" />
                </li>
              ))}
          </ul>
        </details>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm font-semibold text-danger-fg">
          {error}
        </p>
      ) : null}
    </section>
  );
}
