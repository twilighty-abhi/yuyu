"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useOptimistic,
  useState,
  useTransition,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/display";
import { clearViewParamsFromUrl } from "@/lib/savedViews";
import { EVENT_TABS, resolveTab, type EventTab } from "@/lib/eventDashboard/tabs";
import { PanelErrorBoundary } from "./PanelErrorBoundary";

type TabsApi = {
  /** Switch tab (and optionally a sub-tab inside it) from anywhere in a panel. */
  openTab: (tab: string, sub?: string) => void;
  /** The latest sub-tab request; SubTabs reacts when the value is one of its own. */
  requestedSub: { value: string; nonce: number } | null;
};

const TabsContext = createContext<TabsApi>({
  openTab: () => {},
  requestedSub: null,
});

export function useEventTabs() {
  return useContext(TabsContext);
}

/** The dashboard URL for a tab: `?tab=` (none for Overview) and an optional `?sub=`; list filters belong to the list that was showing (saved views). */
function tabHref(tab: EventTab, sub: string | null): string {
  const url = new URL(window.location.href);
  if (tab === "overview") url.searchParams.delete("tab");
  else url.searchParams.set("tab", tab);
  if (sub) url.searchParams.set("sub", sub);
  else url.searchParams.delete("sub");
  clearViewParamsFromUrl(url);
  return `${url.pathname}${url.search}${url.hash}`;
}

const NO_HIDDEN_TABS: readonly EventTab[] = [];

/** Shown in a tab while the server renders its panel. */
function PanelLoading({ label }: { label: string }) {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" role="status">
      <span className="sr-only">Loading {label}</span>
      <Skeleton className="h-6 w-1/3" />
      <Skeleton className="h-40 w-full rounded-lg" />
      <Skeleton className="h-40 w-full rounded-lg" />
    </div>
  );
}

/**
 * The event dashboard's tabs. The server renders only the active tab's panel
 * (`activeTab`, from `?tab=`), because some panels are expensive on large
 * events (the judging ranking reads every score). Switching tabs navigates to
 * the new `?tab=` so the server renders that panel; the tab bar switches at
 * once and the panel shows a placeholder until it arrives. `hidden` drops tabs
 * that do not apply to this event or person (e.g. Judging); a link to a
 * hidden tab opens Overview instead.
 */
export function EventDashboardTabs({
  panels,
  activeTab,
  badges = {},
  hidden = NO_HIDDEN_TABS,
}: {
  panels: Partial<Record<EventTab, ReactNode>>;
  activeTab: EventTab;
  badges?: Partial<Record<EventTab, number>>;
  hidden?: readonly EventTab[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const tabs = EVENT_TABS.filter((item) => !hidden.includes(item.value));
  const visibleTab = (value: EventTab): EventTab =>
    tabs.some((item) => item.value === value) ? value : "overview";
  // The tab bar follows a click straight away; the server's answer replaces it.
  const [tab, setOptimisticTab] = useOptimistic<EventTab>(activeTab);
  const [requestedSub, setRequestedSub] =
    useState<TabsApi["requestedSub"]>(null);
  const navigate = useCallback(
    (next: EventTab, sub: string | null) => {
      startTransition(() => {
        setOptimisticTab(next);
        router.replace(tabHref(next, sub), { scroll: false });
      });
    },
    [router, setOptimisticTab],
  );
  const openTab = useCallback((value: string, sub?: string) => {
    const resolved = resolveTab(value);
    const next = hidden.includes(resolved.tab) ? "overview" : resolved.tab;
    const wanted = sub ?? resolved.sub;
    if (next === activeTab) {
      // The panel is already here: switch its sub-tab in place.
      if (wanted) setRequestedSub({ value: wanted, nonce: Date.now() });
      window.history.replaceState(window.history.state, "", tabHref(next, wanted));
    } else {
      // The new panel reads `?sub=` when it mounts.
      navigate(next, wanted);
    }
    window.scrollTo({
      top: 0,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  }, [hidden, activeTab, navigate]);
  const api = useMemo(
    () => ({ openTab, requestedSub }),
    [openTab, requestedSub],
  );
  const shown = visibleTab(tab);
  return (
    <TabsContext.Provider value={api}>
      <Tabs
        // A tab can disappear after a refresh (e.g. Judging once submissions
        // are turned off with nothing left to judge): show Overview instead.
        value={shown}
        onValueChange={(value) => {
          const next = value as EventTab;
          if (next !== shown) navigate(next, null);
        }}
      >
        <TabsList aria-label="Manage event">
          {tabs.map((item) => (
            <TabsTrigger key={item.value} value={item.value}>
              {item.label}
              {badges[item.value] ? (
                <span className="rounded-full bg-warning-bg px-1.5 text-xs font-bold leading-5 text-warning-fg">
                  {badges[item.value]}
                  <span className="sr-only"> need attention</span>
                </span>
              ) : null}
            </TabsTrigger>
          ))}
        </TabsList>
        {tabs.map((item) => (
          <TabsContent key={item.value} value={item.value} className="pt-6">
            {item.value === activeTab && panels[item.value] !== undefined ? (
              <PanelErrorBoundary label={item.label}>{panels[item.value]}</PanelErrorBoundary>
            ) : (
              <PanelLoading label={item.label} />
            )}
          </TabsContent>
        ))}
      </Tabs>
    </TabsContext.Provider>
  );
}

/** A button that switches the event dashboard to another tab; usable from server-rendered panels. */
export function OpenTabButton({
  tab,
  sub,
  className,
  children,
}: {
  tab: string;
  sub?: string;
  className?: string;
  children: ReactNode;
}) {
  const { openTab } = useEventTabs();
  return (
    <button
      type="button"
      onClick={() => openTab(tab, sub)}
      className={className}
    >
      {children}
    </button>
  );
}
