"use client";

import { useCallback, useEffect, useMemo, useRef, type SyntheticEvent } from "react";
import { funnelStorageKey, funnelTransition, parseFunnelState, type FunnelAction, type FunnelState } from "@/components/analytics/formFunnel";
import { wrapperKeyToRef } from "@/lib/formAnalytics/normalize";

/*
 * Counts how a live event's registration form is used (docs/FEATURES.md,
 * "Registration form"): opened, started, which questions needed a fix, and
 * where a visitor who left stopped. Only `data-question-key` attributes are
 * read, never a field's value, a key press or a timing, and only question
 * keys and fixed built-in codes are sent. Pass no event id (organisers
 * previewing, team join and series pages) and nothing at all happens.
 * Visitors with Global Privacy Control or Do Not Track are not counted.
 */

const START_TARGETS = 'button, [role="radio"], [role="checkbox"], [role="switch"], [role="option"], select, input[type="checkbox"], input[type="radio"]';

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
  /** Register was pressed and the form's own checks flagged these `data-question-key` values. */
  blocked: (wrapperKeys: Array<string | null | undefined>) => void;
  /** A registration request from this form succeeded. */
  registered: () => void;
};

export function useFormFunnel(eventId: string | null | undefined, questionKeys: readonly string[]): FormFunnel {
  const keys = useMemo(() => new Set(questionKeys), [questionKeys]);
  const keysRef = useRef(keys);
  useEffect(() => {
    keysRef.current = keys;
  }, [keys]);

  const dispatch = useCallback(
    (action: FunnelAction) => {
      if (!eventId || optedOut()) return;
      const key = funnelStorageKey(eventId, new Date().toISOString().slice(0, 10));
      const state = readState(key);
      const next = funnelTransition(state, action);
      if (next.state !== state) writeState(key, next.state);
      for (const message of next.send) send({ e: eventId, ...message });
    },
    [eventId],
  );

  /** The touched questions as references, for a "left the form" report. */
  const leave = useCallback(() => {
    if (!eventId || optedOut()) return;
    const touched = readState(funnelStorageKey(eventId, new Date().toISOString().slice(0, 10))).t;
    const toRef = (value: string | undefined) => wrapperKeyToRef(value, keysRef.current) ?? undefined;
    dispatch({ type: "leave", refs: { l: toRef(touched?.l), x: toRef(touched?.x) } });
  }, [dispatch, eventId]);

  useEffect(() => {
    if (!eventId) return;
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
  }, [dispatch, eventId, leave]);

  const touch = useCallback(
    (event: SyntheticEvent) => {
      const root = event.currentTarget as HTMLElement;
      const target = event.target as Element | null;
      // A control in a portal (a select's list) is not inside the form's markup.
      if (!target || typeof target.closest !== "function" || !root.contains(target)) return;
      const wrapper = target.closest("[data-question-key]");
      const wrapperKey = wrapper && root.contains(wrapper) ? wrapper.getAttribute("data-question-key") : null;
      if (!wrapperKey || !eventId) return;
      // Furthest in the order the visitor sees now, so conditional questions and reordering are handled.
      const current = readState(funnelStorageKey(eventId, new Date().toISOString().slice(0, 10))).t?.x;
      let furthest = true;
      if (current && current !== wrapperKey) {
        const previous = root.querySelector(`[data-question-key="${CSS.escape(current)}"]`);
        if (previous) furthest = Boolean(previous.compareDocumentPosition(wrapper!) & Node.DOCUMENT_POSITION_FOLLOWING);
      }
      dispatch({ type: "touch", wrapperKey, furthest });
    },
    [dispatch, eventId],
  );

  const rootProps = useMemo<FormFunnel["rootProps"]>(() => {
    if (!eventId) return {};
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
  }, [dispatch, eventId, touch]);

  return {
    rootProps,
    tracked: () => Boolean(eventId) && !optedOut(),
    blocked: (wrapperKeys) => {
      const refs = wrapperKeys.map((key) => wrapperKeyToRef(key, keysRef.current)).filter((ref): ref is string => Boolean(ref));
      dispatch({ type: "blocked", refs });
    },
    registered: () => dispatch({ type: "registered" }),
  };
}
