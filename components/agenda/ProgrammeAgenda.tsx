"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { Star } from "lucide-react";
import { loadSavedTicketAgenda, toggleAgendaStar } from "@/app/actions/agenda";
import { StarButton } from "@/components/agenda/StarButton";
import { localAgendaKey, parseLocalAgenda, savedTicketKey, serialiseLocalAgenda } from "@/lib/agenda";

/*
 * Stars on the programme and session pages (docs/FEATURES.md, "Personal
 * agenda"). Where a star is saved:
 * - signed in with a registration for the event: on the server, for that
 *   registration (the page passes the starred ids);
 * - otherwise, with a ticket saved in this browser after registering here:
 *   on the server, through that ticket;
 * - otherwise in this browser only (localStorage), offered to the agenda
 *   on the ticket page or the registration confirmation later.
 * The ticket token stays in this browser's storage and the Server Action
 * request; it is never put in the page or a URL here.
 */

type Mode = "pending" | "account" | "ticket" | "local";

type AgendaContextValue = {
  mode: Mode;
  starred: ReadonlySet<string>;
  busy: ReadonlySet<string>;
  toggle: (sessionId: string) => void;
  error: string | null;
};

const AgendaContext = createContext<AgendaContextValue | null>(null);

function readStorage(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage turned off: stars still work on this page until it closes.
  }
}

function savedTicket(orgSlug: string, eventSlug: string): string | null {
  const raw = readStorage(savedTicketKey(orgSlug, eventSlug));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { ticketToken?: unknown };
    return typeof parsed.ticketToken === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(parsed.ticketToken) ? parsed.ticketToken : null;
  } catch {
    return null;
  }
}

export function ProgrammeAgendaProvider({
  orgSlug,
  eventSlug,
  eventId,
  accountStarredIds,
  children,
}: {
  orgSlug: string;
  eventSlug: string;
  eventId: string;
  /** Starred ids of the signed-in person's registration, or null when there is none. */
  accountStarredIds: string[] | null;
  children: ReactNode;
}) {
  const [mode, setMode] = useState<Mode>(accountStarredIds ? "account" : "pending");
  const [starred, setStarred] = useState<Set<string>>(() => new Set(accountStarredIds ?? []));
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [ticketToken, setTicketToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (accountStarredIds) return;
    let current = true;
    const token = savedTicket(orgSlug, eventSlug);
    const fallBackToBrowser = () => {
      if (!current) return;
      setStarred(new Set(parseLocalAgenda(readStorage(localAgendaKey(orgSlug, eventSlug)))));
      setMode("local");
    };
    if (!token) {
      const timer = window.setTimeout(fallBackToBrowser, 0);
      return () => {
        current = false;
        window.clearTimeout(timer);
      };
    }
    void loadSavedTicketAgenda({ ticketToken: token, eventId })
      .then((result) => {
        if (!current) return;
        if (result.ok && result.data) {
          setTicketToken(token);
          setStarred(new Set(result.data.starredIds));
          setMode("ticket");
        } else fallBackToBrowser();
      })
      .catch(fallBackToBrowser);
    return () => {
      current = false;
    };
  }, [accountStarredIds, orgSlug, eventSlug, eventId]);

  const toggle = useCallback(
    (sessionId: string) => {
      if (mode === "pending") return;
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
      if (mode === "local") {
        const ids = new Set(parseLocalAgenda(readStorage(localAgendaKey(orgSlug, eventSlug))));
        if (next) ids.add(sessionId);
        else ids.delete(sessionId);
        writeStorage(localAgendaKey(orgSlug, eventSlug), ids.size > 0 ? serialiseLocalAgenda([...ids]) : null);
        return;
      }
      setBusy((previous) => new Set(previous).add(sessionId));
      const payload = mode === "ticket" && ticketToken ? { ticketToken, sessionId, starred: next } : { eventId, sessionId, starred: next };
      void toggleAgendaStar(payload)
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
    },
    [mode, starred, orgSlug, eventSlug, eventId, ticketToken],
  );

  const value = useMemo(() => ({ mode, starred, busy, toggle, error }), [mode, starred, busy, toggle, error]);
  return <AgendaContext.Provider value={value}>{children}</AgendaContext.Provider>;
}

/** The star for one session; renders nothing outside a provider (organiser previews, events that aren't live). */
export function SessionStar({ sessionId, sessionTitle, showLabel = false, size = "md", className }: { sessionId: string; sessionTitle: string; showLabel?: boolean; size?: "sm" | "md"; className?: string }) {
  const context = useContext(AgendaContext);
  if (!context) return null;
  return (
    <StarButton
      starred={context.starred.has(sessionId)}
      sessionTitle={sessionTitle}
      onToggle={() => context.toggle(sessionId)}
      disabled={context.mode === "pending" || context.busy.has(sessionId)}
      showLabel={showLabel}
      size={size}
      className={className}
    />
  );
}

/** Where stars go, and any save error, for the top of the programme page. */
export function AgendaNote() {
  const context = useContext(AgendaContext);
  if (!context || context.mode === "pending") return null;
  const count = context.starred.size;
  return (
    <div className="flex flex-col gap-1 text-sm text-ink-secondary" data-testid="agenda-note">
      <p className="flex flex-wrap items-center gap-x-1.5">
        <Star aria-hidden className="size-4 text-accent-text" />
        {context.mode === "account" ? (
          <span>
            Star sessions to build your agenda. It’s on your ticket and in{" "}
            <Link href="/account/registrations#agenda" className="font-semibold text-ink underline-offset-4 hover:underline">
              Account → Registrations
            </Link>
            .
          </span>
        ) : context.mode === "ticket" ? (
          <span>Star sessions to build your agenda. It’s saved with your registration and shown on your ticket.</span>
        ) : (
          <span>Star sessions to plan your day. Stars are kept in this browser; once you’ve registered, open your ticket here to keep them in your agenda.</span>
        )}
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {count === 1 ? "1 session starred" : `${count} sessions starred`}
      </p>
      {context.error ? (
        <p role="alert" className="font-semibold text-danger-fg">
          {context.error}
        </p>
      ) : null}
    </div>
  );
}

/** Just the save error, for pages that show a single star (the session page). */
export function AgendaError() {
  const context = useContext(AgendaContext);
  if (!context?.error) return null;
  return (
    <p role="alert" className="text-sm font-semibold text-danger-fg">
      {context.error}
    </p>
  );
}
