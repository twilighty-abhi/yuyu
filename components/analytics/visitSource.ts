/*
 * How a visit to an event's (or event group's) page began, kept in this browser tab only
 * (sessionStorage, gone when the tab closes) so a registration made later in
 * the same visit can be credited to it. Only the referring host name and the
 * link's utm values are kept, and the server normalises them again.
 */

export type VisitSource = { h: string; s: string; m: string; c: string };

const PREFIX = "yy-visit-source:";

/** One event's key: its organisation and event address, which the page and the registration form both know. */
export function visitKey(orgSlug: string, eventSlug: string) {
  return `${orgSlug}/${eventSlug}`;
}

/**
 * One event group's key: "<org>/g/<group>". Slugs never contain "/", so it
 * can't equal an event's "<org>/<event>" key, even for an event named "g".
 */
export function groupVisitKey(orgSlug: string, groupSlug: string) {
  return `${orgSlug}/g/${groupSlug}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** Keeps how this tab's visit to the event began; the first entry wins. */
export function rememberVisitSource(key: string, source: VisitSource) {
  const store = storage();
  if (!store) return;
  try {
    if (store.getItem(PREFIX + key)) return;
    store.setItem(PREFIX + key, JSON.stringify(source));
  } catch {
    // Storage full or blocked: the registration is simply not credited.
  }
}

/** The remembered source for this event, if this tab's visit began somewhere. */
export function readVisitSource(key: string): VisitSource | null {
  const store = storage();
  if (!store) return null;
  try {
    const value = JSON.parse(store.getItem(PREFIX + key) ?? "null") as Partial<VisitSource> | null;
    if (!value || typeof value !== "object") return null;
    const text = (input: unknown, max: number) => (typeof input === "string" ? input.slice(0, max) : "");
    return { h: text(value.h, 253), s: text(value.s, 200), m: text(value.m, 200), c: text(value.c, 200) };
  } catch {
    return null;
  }
}
