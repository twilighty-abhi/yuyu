"use client";

import { useEffect } from "react";

/** How much of the section, or of the screen, must be in view to count. */
const SECTION_SHARE = 0.3;
const SCREEN_SHARE = 0.5;

/**
 * Counts one view of a live event page's Partners section for the sponsor
 * report (docs/SPONSOR_PORTAL.md, "Report"): once per page load, when at
 * least 30% of the section (or half the screen, for a tall section) is in
 * view. Sends only the event id, sets no cookie, and does nothing for
 * visitors with Global Privacy Control or Do Not Track. Rendered only where
 * page visits are counted, so organisers checking their own page are not.
 */
export function SponsorSectionBeacon({ eventId, sectionId }: { eventId: string; sectionId: string }) {
  useEffect(() => {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (nav.globalPrivacyControl === true || nav.doNotTrack === "1") return;
    const section = document.getElementById(sectionId);
    if (!section || typeof IntersectionObserver === "undefined") return;
    let current = true;
    const observer = new IntersectionObserver(
      (entries) => {
        const seen = entries.some((entry) => entry.isIntersecting && (entry.intersectionRatio >= SECTION_SHARE || entry.intersectionRect.height >= window.innerHeight * SCREEN_SHARE));
        if (!seen || !current) return;
        current = false;
        observer.disconnect();
        void fetch("/api/visits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ e: eventId, k: "sponsors" }),
          keepalive: true,
          credentials: "omit",
        }).catch(() => undefined);
      },
      { threshold: [0, 0.1, SECTION_SHARE, 0.6, 1] },
    );
    observer.observe(section);
    return () => {
      current = false;
      observer.disconnect();
    };
  }, [eventId, sectionId]);
  return null;
}
