"use client";

import { useCallback, useEffect, useMemo, useRef, type SyntheticEvent } from "react";
import {
  childWrapperKey,
  funnelRef,
  funnelStorageKey,
  funnelTransition,
  parseFunnelState,
  splitWrapperKey,
  type FunnelAction,
  type FunnelState,
  type FunnelTargetKind,
} from "@/components/analytics/formFunnel";

/*
 * Counts how a live event's registration form is used (docs/FEATURES.md,
 * "Registration form"), or an event group's (docs/EVENT_GROUPS.md,
 * "Registration form"): opened, started, which questions needed a fix, and
 * where a visitor who left stopped. Only `data-question-key` attributes are
 * read, never a field's value, a key press or a timing, and only question
 * keys and fixed built-in codes are sent. Pass no target (organisers
 * previewing, team join and series pages) and nothing at all happens.
 * Visitors with Global Privacy Control or Do Not Track are not counted.
 *
 * In a group form, each child's part is marked with `data-funnel-child`:
 * every built-in wrapper inside it (name, age, events) is reported as the one
 * shared "b:children", and a group question asked of a child keeps its key.
 */

const START_TARGETS = 'button, [role="radio"], [role="checkbox"], [role="switch"], [role="option"], select, input[type="checkbox"], input[type="radio"]';
/** Marks one child's part of an event group form. */
const CHILD_SECTION = "[data-funnel-child]";

/** An event group's form: steps are sent with `g` instead of `e`. */
export type FormFunnelTarget = { kind: "group"; id: string };

/** When sessionStorage is unavailable: this page's memory, so a step is still sent once. */
const fallback = new Map<string, string>();

function optedOut() {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl === true || nav.doNotTrack === "1";
}

function readState(key: string): FunnelState {
  try {
    return parseFunnelState(window.sessionStorage.getItem(key));
  } catch {
    return parseFunnelState(fallback.get(key) ?? null);
  }
}

function writeState(key: string, state: FunnelState) {
  const value = JSON.stringify(state);
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    fallback.set(key, value);
  }
}

function send(body: Record<string, unknown>) {
  // keepalive so a report made while the page is hidden or unloading still
  // arrives; no cookies; same-origin, as the endpoint requires.
  void fetch("/api/form-events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true, credentials: "omit" }).catch(() => undefined);
}

/** The wrapper a stored key names, for comparing positions: a child's one inside a child's part. */
function findWrapper(root: HTMLElement, stored: string) {
  const { key, child } = splitWrapperKey(stored);
  const selector = `[data-question-key="${CSS.escape(key)}"]`;
  return root.querySelector(child ? `${CHILD_SECTION} ${selector}` : selector);
}

export type FormFunnel = {
  /** Spread on the form's root element. */
  rootProps: {
    onFocusCapture?: (event: SyntheticEvent) => void;
    onInputCapture?: (event: SyntheticEvent) => void;
    onChangeCapture?: (event: SyntheticEvent) => void;
    onClickCapture?: (event: SyntheticEvent) => void;
  };
  /** True when this form's registration requests should carry `funnel: true`. */
  tracked: () => boolean;
  /**
   * Register was pressed and the form's own checks flagged these
   * `data-question-key` values; a wrapper in a child's part goes through
   * `childWrapperKey` (components/analytics/formFunnel.ts).
   */
  blocked: (wrapperKeys: Array<string | null | undefined>) => void;
  /** A registration request from this form succeeded. */
  registered: () => void;
};

/**
 * `target`: an event id (the event page's form), an event group's target, or
 * nothing, to count nothing.
 */
export function useFormFunnel(target: string | FormFunnelTarget | null | undefined, questionKeys: readonly string[]): FormFunnel {
  // Primitives only, so a target object made on every render changes nothing.
  const id = typeof target === "string" ? target : (target?.id ?? null);
  const kind: FunnelTargetKind = typeof target === "object" && target ? target.kind : "event";
  const keys = useMemo(() => new Set(questionKeys), [questionKeys]);
  const keysRef = useRef(keys);
  useEffect(() => {
    keysRef.current = keys;
  }, [keys]);

  const dispatch = useCallback(
    (action: FunnelAction) => {
      if (!id || optedOut()) return;
      const key = funnelStorageKey(id, new Date().toISOString().slice(0, 10), kind);
      const state = readState(key);
      const next = funnelTransition(state, action);
      if (next.state !== state) writeState(key, next.state);
      for (const message of next.send) send(kind === "group" ? { g: id, ...message } : { e: id, ...message });
    },
    [id, kind],
  );

  /** The touched questions as references, for a "left the form" report. */
  const leave = useCallback(() => {
    if (!id || optedOut()) return;
    const touched = readState(funnelStorageKey(id, new Date().toISOString().slice(0, 10), kind)).t;
    const toRef = (value: string | undefined) => funnelRef(value, keysRef.current) ?? undefined;
    dispatch({ type: "leave", refs: { l: toRef(touched?.l), x: toRef(touched?.x) } });
  }, [dispatch, id, kind]);

  useEffect(() => {
    if (!id) return;
    // Restart-safe: the stored flags, not a ref, decide whether "open" is sent.
    dispatch({ type: "open" });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") leave();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", leave);
      // The form unmounts when its dialog closes: that is leaving too.
      leave();
    };
  }, [dispatch, id, leave]);

  const touch = useCallback(
    (event: SyntheticEvent) => {
      const root = event.currentTarget as HTMLElement;
      const target = event.target as Element | null;
      // A control in a portal (a select's list) is not inside the form's markup.
      if (!target || typeof target.closest !== "function" || !root.contains(target)) return;
      const wrapper = target.closest("[data-question-key]");
      const raw = wrapper && root.contains(wrapper) ? wrapper.getAttribute("data-question-key") : null;
      if (!wrapper || !raw || !id) return;
      // Inside a child's part: stored so it can never be read as the contact's own wrapper.
      const section = wrapper.closest(CHILD_SECTION);
      const wrapperKey = section && root.contains(section) ? childWrapperKey(raw) : raw;
      // Furthest in the order the visitor sees now, so conditional questions and reordering are handled.
      const current = readState(funnelStorageKey(id, new Date().toISOString().slice(0, 10), kind)).t?.x;
      let furthest = true;
      if (current && current !== wrapperKey) {
        const previous = findWrapper(root, current);
        if (previous) furthest = Boolean(previous.compareDocumentPosition(wrapper) & Node.DOCUMENT_POSITION_FOLLOWING);
      }
      dispatch({ type: "touch", wrapperKey, furthest });
    },
    [dispatch, id, kind],
  );

  const rootProps = useMemo<FormFunnel["rootProps"]>(() => {
    if (!id) return {};
    const answered = (event: SyntheticEvent) => {
      dispatch({ type: "start" });
      touch(event);
    };
    return {
      onFocusCapture: touch,
      onInputCapture: answered,
      onChangeCapture: answered,
      onClickCapture: (event) => {
        const target = event.target as Element | null;
        if (target && typeof target.closest === "function" && target.closest(START_TARGETS)) dispatch({ type: "start" });
        touch(event);
      },
    };
  }, [dispatch, id, touch]);

  return {
    rootProps,
    tracked: () => Boolean(id) && !optedOut(),
    blocked: (wrapperKeys) => {
      const refs = wrapperKeys.map((key) => funnelRef(key, keysRef.current)).filter((ref): ref is string => Boolean(ref));
      dispatch({ type: "blocked", refs });
    },
    registered: () => dispatch({ type: "registered" }),
  };
}
