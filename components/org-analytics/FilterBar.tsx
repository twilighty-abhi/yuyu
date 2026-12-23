import Link from "next/link";
import { ChevronDown, Download, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import {
  BASES,
  BASIS_LABELS,
  COHORT_LABELS,
  COHORTS,
  COMPARE_LABELS,
  COMPARES,
  CREW,
  CREW_LABELS,
  EARLIEST_DAY,
  FORMAT_LABELS,
  FORMATS,
  KIND_LABELS,
  KINDS,
  MAX_FUTURE_DAYS,
  MAX_TAGS,
  ORG_ANALYTICS_PRESETS,
  PEOPLE,
  PEOPLE_LABELS,
  PRESET_LABELS,
  PRIVACIES,
  PRIVACY_LABELS,
  REG_LABELS,
  REGS,
  SIZE_BANDS,
  SIZES,
  clearedFilters,
  dayInZone,
  orgAnalyticsHref,
  orgAnalyticsSearch,
  type OrgAnalyticsFilters,
  type OrgAnalyticsWindow,
} from "@/lib/orgAnalytics/filters";
import { addDaysToDateOnly } from "@/lib/dateFilter";
import { buttonClasses } from "@/components/ui/button";
import { controlClasses } from "@/components/ui/styles";
import { CopyLinkButton } from "@/components/org-analytics/CopyLinkButton";
import { ViewerZoneLink } from "@/components/org-analytics/ViewerZoneLink";

/*
 * The organisation analytics filter bar. Server-rendered links and GET forms
 * inside <details> disclosures, so every control works without JavaScript
 * and every state is a shareable URL (built by orgAnalyticsHref).
 */

const pill = (active = false) =>
  cn(
    "inline-flex min-h-9 cursor-pointer list-none items-center gap-1.5 rounded-full border px-3.5 text-sm font-semibold transition-colors [&::-webkit-details-marker]:hidden [&_svg]:size-4",
    active ? "border-primary bg-primary text-on-primary" : "border-line-strong bg-canvas text-ink hover:bg-subtle",
  );
const panel = "absolute left-0 z-30 mt-2 w-[min(22rem,calc(100vw-2.5rem))] rounded-xl border border-line bg-canvas p-3 shadow-lg";
const option = (active: boolean) => cn("block rounded-md px-3 py-2 text-sm", active ? "bg-muted font-semibold text-ink" : "text-ink-secondary hover:bg-subtle hover:text-ink");
const selectClasses = cn(controlClasses, "py-2 text-sm");

function Disclosure({ label, children, open, testId }: { label: ReactNode; children: ReactNode; open?: boolean; testId?: string }) {
  return (
    <details className="group relative" open={open} data-testid={testId}>
      <summary className={pill()}>
        {label}
        <ChevronDown aria-hidden className="transition-transform group-open:rotate-180" />
      </summary>
      <div className={panel}>{children}</div>
    </details>
  );
}

/** Hidden inputs carrying every current parameter except the ones a form sets itself. */
function HiddenState({ filters, omit }: { filters: OrgAnalyticsFilters; omit: string[] }) {
  const params = new URLSearchParams(orgAnalyticsSearch(filters));
  return (
    <>
      {[...params.entries()]
        .filter(([key]) => !omit.includes(key))
        .map(([key, value], index) => (
          <input key={`${key}-${index}`} type="hidden" name={key} value={value} />
        ))}
    </>
  );
}

type Chip = { key: string; label: string; href: string };

function activeChips(base: string, filters: OrgAnalyticsFilters, groupTitle: string | null): Chip[] {
  const chips: Chip[] = [];
  for (const tag of filters.tags) chips.push({ key: `tag:${tag}`, label: `Tag: ${tag}`, href: orgAnalyticsHref(base, filters, { tags: filters.tags.filter((value) => value !== tag) }) });
  if (filters.format !== "all") chips.push({ key: "format", label: FORMAT_LABELS[filters.format], href: orgAnalyticsHref(base, filters, { format: "all" }) });
  if (filters.privacy !== "all") chips.push({ key: "privacy", label: PRIVACY_LABELS[filters.privacy], href: orgAnalyticsHref(base, filters, { privacy: "all" }) });
  if (filters.kind !== "all") chips.push({ key: "kind", label: KIND_LABELS[filters.kind], href: orgAnalyticsHref(base, filters, { kind: "all" }) });
  if (filters.groupId) chips.push({ key: "group", label: `Group: ${groupTitle ?? "selected group"}`, href: orgAnalyticsHref(base, filters, { groupId: null }) });
  if (filters.reg !== "all") chips.push({ key: "reg", label: REG_LABELS[filters.reg], href: orgAnalyticsHref(base, filters, { reg: "all" }) });
  if (filters.minPeople != null || filters.maxPeople != null) {
    const label = filters.minPeople != null && filters.maxPeople != null ? `${filters.minPeople}–${filters.maxPeople} people` : filters.minPeople != null ? `At least ${filters.minPeople} people` : `At most ${filters.maxPeople} people`;
    chips.push({ key: "people-range", label: `Size: ${label}`, href: orgAnalyticsHref(base, filters, { minPeople: null, maxPeople: null }) });
  } else if (filters.size !== "all") chips.push({ key: "size", label: `Size: ${SIZE_BANDS[filters.size].label}`, href: orgAnalyticsHref(base, filters, { size: "all" }) });
  if (filters.people !== "all") chips.push({ key: "people", label: `People: ${PEOPLE_LABELS[filters.people]}`, href: orgAnalyticsHref(base, filters, { people: "all" }) });
  if (filters.crew !== "exclude") chips.push({ key: "crew", label: CREW_LABELS[filters.crew], href: orgAnalyticsHref(base, filters, { crew: "exclude" }) });
  if (filters.cohort !== "all") chips.push({ key: "cohort", label: COHORT_LABELS[filters.cohort], href: orgAnalyticsHref(base, filters, { cohort: "all" }) });
  return chips;
}

/** Ready-made views: common questions as one click. They keep the zone and tab. */
function builtInViews(filters: OrgAnalyticsFilters): Array<{ label: string; filters: OrgAnalyticsFilters }> {
  const start = { ...clearedFilters(filters), from: null, to: null, compare: "off" as const, basis: "held" as const, sort: "date" as const };
  return [
    { label: "Last 30 days, guests without an account", filters: { ...start, range: "30d", people: "guests" } },
    { label: "Online events this year", filters: { ...start, range: "year", format: "online" } },
    { label: "Big events (200 people or more)", filters: { ...start, range: "12m", minPeople: 200 } },
    { label: "Returning people, last 12 months", filters: { ...start, range: "12m", cohort: "returning" } },
    { label: "Sign-ups in the last 30 days, any event", filters: { ...start, range: "30d", basis: "activity" } },
    { label: "This year compared with last year", filters: { ...start, range: "year", compare: "year" } },
  ];
}

export function filterCount(filters: OrgAnalyticsFilters): number {
  return activeChips("", filters, null).length;
}

function SelectField({ name, label, value, options }: { name: string; label: string; value: string; options: Array<[string, string]> }) {
  const id = `org-analytics-${name}`;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-label text-ink">
        {label}
      </label>
      <select id={id} name={name} defaultValue={value} className={selectClasses}>
        {options.map(([optionValue, optionLabel]) => (
          <option key={optionValue} value={optionValue}>
            {optionLabel}
          </option>
        ))}
      </select>
    </div>
  );
}

export function FilterBar({
  base,
  csvBase,
  filters,
  window,
  orgTimeZone,
  tagOptions,
  groupOptions,
  now,
  showCsv,
}: {
  base: string;
  csvBase: string;
  filters: OrgAnalyticsFilters;
  window: OrgAnalyticsWindow;
  orgTimeZone: string;
  tagOptions: Array<{ tag: string; events: number }>;
  groupOptions: Array<{ id: string; title: string }>;
  now: Date;
  showCsv: boolean;
}) {
  const groupTitle = filters.groupId ? (groupOptions.find((group) => group.id === filters.groupId)?.title ?? null) : null;
  const chips = activeChips(base, filters, groupTitle);
  const today = dayInZone(now, filters.tz);
  const maxDay = filters.basis === "held" ? addDaysToDateOnly(today, MAX_FUTURE_DAYS) : today;
  const presetHref = (range: (typeof ORG_ANALYTICS_PRESETS)[number]) => orgAnalyticsHref(base, filters, { range, from: null, to: null, compare: range === "all" ? "off" : filters.compare });
  const tagChoices = [...new Set([...filters.tags, ...tagOptions.map((option) => option.tag)])];
  const csvHref = orgAnalyticsHref(csvBase, filters, {}, { omitView: true });
  const withoutTz = orgAnalyticsHref(base, { ...filters, tz: orgTimeZone, tzExplicit: false });

  return (
    <section aria-label="Filters" className="flex flex-col gap-3 rounded-xl border border-line bg-subtle/40 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Disclosure label={<span>Period: {window.label}</span>} open={undefined} testId="org-analytics-period">
          <ul className="flex flex-col" aria-label="Periods">
            {ORG_ANALYTICS_PRESETS.map((range) => (
              <li key={range}>
                <Link href={presetHref(range)} aria-current={filters.range === range ? "true" : undefined} className={option(filters.range === range)}>
                  {PRESET_LABELS[range]}
                </Link>
              </li>
            ))}
          </ul>
          <form method="get" action={base} className="mt-3 flex flex-col gap-3 border-t border-line pt-3" aria-label="Custom dates">
            <HiddenState filters={filters} omit={["range", "from", "to"]} />
            <p id="org-analytics-dates-hint" className="text-caption text-ink-muted">
              Both days are included, in {filters.tz}. Up to five years{filters.basis === "held" ? "; up to a year ahead for coming events" : ""}.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="org-analytics-from" className="text-label text-ink">
                  From
                </label>
                <input id="org-analytics-from" name="from" type="date" required min={EARLIEST_DAY} max={maxDay} defaultValue={filters.from ?? window.fromDay ?? ""} aria-describedby="org-analytics-dates-hint" className={selectClasses} />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="org-analytics-to" className="text-label text-ink">
                  To
                </label>
                <input id="org-analytics-to" name="to" type="date" required min={EARLIEST_DAY} max={maxDay} defaultValue={filters.to ?? window.toDay} aria-describedby="org-analytics-dates-hint" className={selectClasses} />
              </div>
            </div>
            <button type="submit" className={buttonClasses({ size: "sm" })}>
              Apply dates
            </button>
          </form>
        </Disclosure>

        <nav aria-label="Count by" className="inline-flex rounded-full bg-muted p-1">
          {BASES.map((basis) => (
            <Link
              key={basis}
              href={orgAnalyticsHref(base, filters, { basis })}
              aria-current={filters.basis === basis ? "true" : undefined}
              title={basis === "held" ? "Events that started in the period, with all their registrations" : "Registrations made, check-ins and feedback during the period, at any event"}
              className={cn("inline-flex min-h-8 items-center rounded-full px-3 text-[13px] font-semibold", filters.basis === basis ? "bg-canvas text-ink shadow-segment" : "text-ink-muted hover:text-ink")}
            >
              {BASIS_LABELS[basis]}
            </Link>
          ))}
        </nav>

        {filters.range === "all" ? (
          <span className="text-caption text-ink-muted">Comparison needs a start date</span>
        ) : (
          <Disclosure label={<span>Compare: {filters.compare === "off" ? "Off" : COMPARE_LABELS[filters.compare]}</span>} testId="org-analytics-compare">
            <ul className="flex flex-col" aria-label="Compare with">
              {COMPARES.map((compare) => (
                <li key={compare}>
                  <Link href={orgAnalyticsHref(base, filters, { compare })} aria-current={filters.compare === compare ? "true" : undefined} className={option(filters.compare === compare)}>
                    {COMPARE_LABELS[compare]}
                  </Link>
                </li>
              ))}
            </ul>
          </Disclosure>
        )}

        <details className="group relative">
          <summary className="cursor-pointer list-none text-caption text-ink-muted underline-offset-4 hover:underline [&::-webkit-details-marker]:hidden">
            Dates in <strong className="text-ink-secondary">{filters.tz}</strong> · Change
          </summary>
          <div className={panel}>
            <p className="mb-2 text-caption text-ink-muted">Days and charts follow this time zone. Page visits are always counted in UTC days.</p>
            <ul className="flex flex-col" aria-label="Time zones">
              <li>
                <a href={withoutTz} aria-current={!filters.tzExplicit ? "true" : undefined} className={option(!filters.tzExplicit)}>
                  Your events&apos; time zone ({orgTimeZone})
                </a>
              </li>
              <li>
                <ViewerZoneLink baseHref={withoutTz} currentZone={filters.tz} className={option(false)} />
              </li>
              {orgTimeZone !== "UTC" ? (
                <li>
                  <a href={orgAnalyticsHref(base, filters, { tz: "UTC", tzExplicit: true })} aria-current={filters.tz === "UTC" && filters.tzExplicit ? "true" : undefined} className={option(filters.tz === "UTC")}>
                    UTC
                  </a>
                </li>
              ) : null}
            </ul>
          </div>
        </details>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Disclosure label={<span>Filters{chips.length ? ` (${chips.length})` : ""}</span>} testId="org-analytics-filters">
          <form method="get" action={base} className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto" aria-label="Event and people filters">
            <HiddenState filters={filters} omit={["tag", "format", "privacy", "kind", "group", "reg", "size", "minPeople", "maxPeople", "people", "crew", "cohort"]} />
            <p className="text-label text-ink">Which events</p>
            {tagChoices.length ? (
              <fieldset className="flex flex-col gap-1">
                <legend className="text-label text-ink">Tags</legend>
                <p className="text-caption text-ink-muted">Events with any of up to {MAX_TAGS} tags. Series dates have no tags, so they are left out.</p>
                <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto py-1">
                  {tagChoices.map((tag) => (
                    <label key={tag} className="inline-flex items-center gap-1.5 rounded-full border border-line-strong px-2.5 py-1 text-[13px] text-ink has-[:checked]:border-primary has-[:checked]:bg-primary has-[:checked]:text-on-primary">
                      <input type="checkbox" name="tag" value={tag} defaultChecked={filters.tags.includes(tag)} className="size-3.5" />
                      {tag}
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}
            <div className="grid grid-cols-2 gap-2">
              <SelectField name="format" label="Format" value={filters.format} options={FORMATS.map((value) => [value, FORMAT_LABELS[value]])} />
              <SelectField name="privacy" label="Privacy" value={filters.privacy} options={PRIVACIES.map((value) => [value, PRIVACY_LABELS[value]])} />
              <SelectField name="kind" label="Kind" value={filters.kind} options={KINDS.map((value) => [value, KIND_LABELS[value]])} />
              <SelectField name="reg" label="Registration" value={filters.reg} options={REGS.map((value) => [value, REG_LABELS[value]])} />
            </div>
            {groupOptions.length ? (
              <SelectField name="group" label="Event group" value={filters.groupId ?? ""} options={[["", "Any event group"], ...groupOptions.map((group): [string, string] => [group.id, group.title])]} />
            ) : null}
            <SelectField name="size" label="Audience size (people going, crew left out)" value={filters.size} options={SIZES.map((value) => [value, value === "all" ? "Any size" : SIZE_BANDS[value].label])} />
            <details className="text-sm">
              <summary className="cursor-pointer text-caption text-ink-muted">Exact number of people</summary>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor="org-analytics-min" className="text-label text-ink">
                    At least
                  </label>
                  <input id="org-analytics-min" name="minPeople" type="number" min={0} max={1_000_000} inputMode="numeric" defaultValue={filters.minPeople ?? ""} className={selectClasses} />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="org-analytics-max" className="text-label text-ink">
                    At most
                  </label>
                  <input id="org-analytics-max" name="maxPeople" type="number" min={0} max={1_000_000} inputMode="numeric" defaultValue={filters.maxPeople ?? ""} className={selectClasses} />
                </div>
              </div>
            </details>
            <p className="border-t border-line pt-3 text-label text-ink">Which people</p>
            <SelectField name="people" label="Who" value={filters.people} options={PEOPLE.map((value) => [value, PEOPLE_LABELS[value]])} />
            <div className="grid grid-cols-2 gap-2">
              <SelectField name="crew" label="Crew" value={filters.crew} options={CREW.map((value) => [value, CREW_LABELS[value]])} />
              <SelectField name="cohort" label="New or returning" value={filters.cohort} options={COHORTS.map((value) => [value, COHORT_LABELS[value]])} />
            </div>
            <button type="submit" className={buttonClasses({ size: "sm" })}>
              Apply filters
            </button>
          </form>
        </Disclosure>

        {chips.length ? (
          <ul className="flex flex-wrap items-center gap-1.5" aria-label="Active filters">
            {chips.map((chip) => (
              <li key={chip.key}>
                <Link href={chip.href} aria-label={`Remove filter ${chip.label}`} className="inline-flex min-h-8 items-center gap-1 rounded-full bg-accent-soft px-3 text-[13px] font-semibold text-accent-text hover:bg-accent-soft/70">
                  {chip.label}
                  <X aria-hidden className="size-3.5" />
                </Link>
              </li>
            ))}
            <li>
              <Link href={orgAnalyticsHref(base, clearedFilters(filters))} className="text-caption font-semibold text-ink-secondary underline-offset-4 hover:underline">
                Clear all
              </Link>
            </li>
          </ul>
        ) : null}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Disclosure label={<span>Views</span>} testId="org-analytics-views">
            <ul className="flex flex-col" aria-label="Ready-made views">
              {builtInViews(filters).map((view) => (
                <li key={view.label}>
                  <Link href={orgAnalyticsHref(base, view.filters)} className={option(false)}>
                    {view.label}
                  </Link>
                </li>
              ))}
            </ul>
            <p className="mt-2 border-t border-line pt-2 text-caption text-ink-muted">To keep a view of your own, bookmark the page or use Copy link: the address holds every filter.</p>
          </Disclosure>
          <CopyLinkButton />
          {showCsv ? (
            <a href={csvHref} className={buttonClasses({ variant: "secondary", size: "sm" })} download>
              <Download aria-hidden className="size-4" /> Download CSV
            </a>
          ) : null}
        </div>
      </div>
    </section>
  );
}
