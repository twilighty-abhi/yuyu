import { wrapperKeyToRef } from "@/lib/formAnalytics/normalize";

/*
 * The browser side of registration form counting (docs/FEATURES.md,
 * "Registration form"; docs/EVENT_GROUPS.md for an event group's form), as a
 * pure state machine so it can be tested without a browser. useFormFunnel.ts
 * feeds it what happened and sends what it says.
 *
 * State lives per event (or event group) and UTC day in this tab's
 * sessionStorage, so each step is sent at most once per tab and day however
 * often the dialog opens or the page reloads. It holds only step flags and
 * question keys, never an answer or a child's name or number, and is gone
 * when the tab closes.
 */

export type FunnelRefs = { l?: string; x?: string };

export type FunnelState = {
  /** "Opened" sent. */
  o?: 1;
  /** "Started" sent. */
  s?: 1;
  /** "Needed a fix" sent, and the questions already reported for it. */
  b?: 1;
  bf?: string[];
  /** Registered in this tab: nothing more to report today. */
  d?: 1;
  /** The "left the form" report already sent, so it is sent once and later only replaced or withdrawn. */
  a?: FunnelRefs;
  /** The last and the furthest question touched (their `data-question-key` values). */
  t?: { l?: string; x?: string };
};

/** A message for POST /api/form-events, without the event id. */
export type FunnelMessage =
  | { k: "open" }
  | { k: "start" }
  | { k: "blocked"; v: string[]; n?: true }
  | { k: "abandon"; l?: string; x?: string; p?: FunnelRefs }
  | { k: "resume"; p: FunnelRefs };

export type FunnelAction =
  | { type: "open" }
  | { type: "start" }
  | { type: "touch"; wrapperKey: string; furthest: boolean }
  | { type: "blocked"; refs: string[] }
  | { type: "registered" }
  /** The tab left the form: the dialog closed, the page was hidden or unloaded. `refs` are the touched questions as references. */
  | { type: "leave"; refs: FunnelRefs };

/** Questions one "needed a fix" message may name (lib/formAnalytics/normalize.ts MAX_BLOCKED_REFS). */
const MAX_BLOCKED = 20;

/** Whose form is counted: an event's (`e` in the message) or an event group's (`g`). */
export type FunnelTargetKind = "event" | "group";

/** The sessionStorage key of one target's state on one UTC day. Event keys keep their original shape. */
export function funnelStorageKey(id: string, day: string, kind: FunnelTargetKind = "event") {
  return kind === "group" ? `yy-form:g:${id}:${day}` : `yy-form:${id}:${day}`;
}

/**
 * A `data-question-key` inside one child's part of an event group form, as
 * the tracker stores and passes it. ":" is in no question key and no built-in
 * wrapper, so a child's "__name" can never be read as the contact's. It
 * carries no child number or name: every child's part shares it.
 */
const CHILD_PREFIX = "child:";

export function childWrapperKey(wrapperKey: string) {
  return `${CHILD_PREFIX}${wrapperKey}`;
}

/** A stored wrapper key split into the `data-question-key` value and whether it was in a child's part. */
export function splitWrapperKey(stored: string): { key: string; child: boolean } {
  return stored.startsWith(CHILD_PREFIX) ? { key: stored.slice(CHILD_PREFIX.length), child: true } : { key: stored, child: false };
}

/**
 * A stored wrapper key as the reference sent: "q:<question key>" or
 * "b:<built-in code>", and for anything in a child's part the one shared
 * "b:children" unless it is one of the form's questions.
 */
export function funnelRef(stored: string | null | undefined, questionKeys: ReadonlySet<string>): string | null {
  if (!stored) return null;
  const { key, child } = splitWrapperKey(stored);
  return wrapperKeyToRef(key, questionKeys, { child });
}

const compact = (refs: FunnelRefs): FunnelRefs => ({ ...(refs.l ? { l: refs.l } : {}), ...(refs.x ? { x: refs.x } : {}) });
const sameRefs = (a: FunnelRefs, b: FunnelRefs) => (a.l ?? "") === (b.l ?? "") && (a.x ?? "") === (b.x ?? "");

/** The next state and the messages to send. Never mutates `state`. */
export function funnelTransition(state: FunnelState, action: FunnelAction): { state: FunnelState; send: FunnelMessage[] } {
  switch (action.type) {
    case "open":
      if (state.d || state.o) return { state, send: [] };
      return { state: { ...state, o: 1 }, send: [{ k: "open" }] };
    case "start":
      if (state.d || state.s) return { state, send: [] };
      return { state: { ...state, s: 1 }, send: [{ k: "start" }] };
    case "touch": {
      if (state.d) return { state, send: [] };
      const touched = { l: action.wrapperKey, x: action.furthest || !state.t?.x ? action.wrapperKey : state.t.x };
      if (state.t?.l === touched.l && state.t?.x === touched.x) return { state, send: [] };
      return { state: { ...state, t: touched }, send: [] };
    }
    case "blocked": {
      if (state.d) return { state, send: [] };
      const known = new Set(state.bf ?? []);
      const fresh = [...new Set(action.refs)].filter((ref) => !known.has(ref)).slice(0, MAX_BLOCKED);
      if (state.b && fresh.length === 0) return { state, send: [] };
      const next: FunnelState = { ...state, b: 1, bf: [...(state.bf ?? []), ...fresh].slice(0, 200) };
      return { state: next, send: [{ k: "blocked", v: fresh, ...(state.b ? {} : { n: true as const }) }] };
    }
    case "registered": {
      if (state.d) return { state, send: [] };
      const { a, ...rest } = state;
      return { state: { ...rest, d: 1 }, send: a ? [{ k: "resume", p: a }] : [] };
    }
    case "leave": {
      if (!state.s || state.d) return { state, send: [] };
      const refs = compact(action.refs);
      if (!state.a) return { state: { ...state, a: refs }, send: [{ k: "abandon", ...refs }] };
      if (sameRefs(state.a, refs)) return { state, send: [] };
      return { state: { ...state, a: refs }, send: [{ k: "abandon", ...refs, p: state.a }] };
    }
  }
}

/** A stored state, or an empty one for anything unreadable. */
export function parseFunnelState(raw: string | null): FunnelState {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as FunnelState) : {};
  } catch {
    return {};
  }
}
