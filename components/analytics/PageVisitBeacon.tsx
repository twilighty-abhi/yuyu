"use client";

import { useEffect } from "react";
import { groupVisitKey, readVisitSource, rememberVisitSource, visitKey, type VisitSource } from "@/components/analytics/visitSource";

/**
 * Counts one view of a live event's public page (docs/FEATURES.md, "Page
 * visits"). Rendered only for visitors who can't edit the event, so
 * organisers checking their own page are not counted. It sends the event id,
 * the referring host name (never the full referring address) and the link's
 * utm values, and sets no cookie. Visitors with Global Privacy Control or Do
 * Not Track are not counted at all.
 */
export function PageVisitBeacon({ eventId, orgSlug, eventSlug }: { eventId: string; orgSlug: string; eventSlug: string }) {
  useVisitBeacon("e", eventId, visitKey(orgSlug, eventSlug));
  return null;
}

/**
 * The same for a published event group's page (docs/EVENT_GROUPS.md, "Page
 * visits"): sends the group id as `g`. Rendered only for visitors who can't
 * manage the group, and never on an unpublished group's preview.
 */
export function GroupPageVisitBeacon({ groupId, orgSlug, groupSlug }: { groupId: string; orgSlug: string; groupSlug: string }) {
  useVisitBeacon("g", groupId, groupVisitKey(orgSlug, groupSlug));
  return null;
}

function useVisitBeacon(field: "e" | "g", id: string, key: string) {
  useEffect(() => {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (nav.globalPrivacyControl === true || nav.doNotTrack === "1") return;

    // The first view of this page in this tab is the entry; later views
    // (client-side moves keep the original referrer) are moves within the visit.
    let body: Record<string, unknown>;
    if (readVisitSource(key)) {
      body = { [field]: id, i: true };
    } else {
      const source = currentSource();
      const internal = source.h !== "" && source.h === window.location.hostname;
      rememberVisitSource(key, internal ? { h: "", s: "", m: "", c: "" } : source);
      body = { [field]: id, ...(internal ? { i: true } : stripEmpty(source)) };
    }
    void fetch("/api/visits", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true, credentials: "omit" }).catch(() => undefined);
  }, [field, id, key]);
}

/** How this page was reached: the referring host name and the link's utm values. */
function currentSource(): VisitSource {
  let host = "";
  try {
    host = document.referrer ? new URL(document.referrer).hostname : "";
  } catch {
    host = "";
  }
  const params = new URLSearchParams(window.location.search);
  const cut = (value: string | null) => (value ?? "").slice(0, 200);
  return { h: host.slice(0, 253), s: cut(params.get("utm_source")), m: cut(params.get("utm_medium")), c: cut(params.get("utm_campaign")) };
}

function stripEmpty(source: VisitSource) {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value));
}
