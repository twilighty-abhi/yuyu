"use client";

import { useSyncExternalStore } from "react";
import { viewerTimeZone } from "@/lib/format/datetime";

const subscribe = () => () => {};

/**
 * "Your time zone (Europe/Berlin)": the viewer's browser zone, which only
 * the browser knows. Rendered after hydration; nothing on the server.
 * `baseHref` is the current page link without a `tz` parameter.
 */
export function ViewerZoneLink({ baseHref, currentZone, className }: { baseHref: string; currentZone: string; className?: string }) {
  const zone = useSyncExternalStore(subscribe, viewerTimeZone, () => null);
  if (!zone || zone === currentZone) return null;
  const href = `${baseHref}${baseHref.includes("?") ? "&" : "?"}tz=${encodeURIComponent(zone)}`;
  return (
    <a href={href} className={className}>
      Your time zone ({zone})
    </a>
  );
}
