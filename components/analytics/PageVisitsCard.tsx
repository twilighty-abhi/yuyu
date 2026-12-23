import { cn } from "@/lib/cn";
import type { PageVisits } from "@/lib/pageAnalytics/read";

/*
 * "Page visits" (docs/FEATURES.md): counted without cookies, as daily totals.
 * A server component shared by the event Analytics tab, the event group page
 * and organisation analytics. Counts in, markup out.
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";

function percent(part: number, whole: number) {
  return whole > 0 ? Math.round((part / whole) * 100) : null;
}

function dayLabel(day: string) {
  const [, month, date] = day.split("-");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(date)} ${months[Number(month) - 1]}`;
}

function caption(scope: "event" | "group" | "organisation", withGroups: boolean) {
  if (scope === "event") return "Visits to this event's public page, programme, speaker and session pages";
  if (scope === "group") return "Visits to this group's public registration page";
  return withGroups ? "Visits to these events' public pages and to their event groups' registration pages" : "Visits to these events' public pages";
}

/**
 * `withGroups` (organisation scope): the numbers include event group pages,
 * so the caption says how a group booking is counted.
 */
export function PageVisitsCard({ visits, scope, countingOff, withGroups = false }: { visits: PageVisits; scope: "event" | "group" | "organisation"; countingOff: boolean; withGroups?: boolean }) {
  const showShortLinks = scope !== "organisation";
  const largest = Math.max(1, ...visits.days.map((day) => day.views));
  const conversion = percent(visits.registrations, visits.entries);
  const mobile = percent(visits.mobileViews, visits.views);
  const stats = [
    { label: "Page views", value: visits.views.toLocaleString("en-GB") },
    { label: "Visitors", value: visits.visitors.toLocaleString("en-GB") },
    { label: scope === "group" ? "Booked during a visit" : "Signed up during a visit", value: conversion == null ? "—" : `${conversion}%` },
    { label: showShortLinks ? "Short link visits" : "On a phone", value: showShortLinks ? visits.shortLinkVisits.toLocaleString("en-GB") : mobile == null ? "—" : `${mobile}%` },
  ];
  return (
    <section aria-labelledby={`${scope}-visits-title`} className={card}>
      <div>
        <h2 id={`${scope}-visits-title`} className="text-h4 text-ink">
          Page visits
        </h2>
        <p className="text-caption text-ink-muted">
          {caption(scope, withGroups)}, counted without cookies. A visitor counts once a day; people who turned on Do Not Track, and organisers who can{" "}
          {scope === "group" ? "manage the group" : "edit the event"}, are not counted.{" "}
          {scope === "group" ? "Each booking counts once as a sign-up, however many people or events it holds. " : withGroups ? "A group booking counts once as a sign-up. " : null}Updated every minute.
        </p>
        {countingOff ? <p className="mt-1 text-caption font-semibold text-ink-secondary">Counting is turned off on this Yuyu site, so these are the numbers from before.</p> : null}
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label} className="flex flex-col-reverse gap-0.5">
            <dt className="text-caption text-ink-muted">{stat.label}</dt>
            <dd className="font-display text-xl font-extrabold text-ink">{stat.value}</dd>
          </div>
        ))}
      </dl>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-ink-secondary">Last 30 days (UTC)</h3>
        <div aria-hidden className="flex h-28 items-end gap-[3px]">
          {visits.days.map((day) => (
            <span key={day.day} title={`${dayLabel(day.day)}: ${day.views} ${day.views === 1 ? "view" : "views"}, ${day.visitors} ${day.visitors === 1 ? "visitor" : "visitors"}`} className="flex h-full min-w-0 flex-1 items-end">
              <span className={cn("w-full rounded-sm", day.views > 0 ? "bg-primary" : "bg-track")} style={{ height: day.views > 0 ? `max(4px, ${Math.round((day.views / largest) * 100)}%)` : 4 }} />
            </span>
          ))}
        </div>
        <div aria-hidden className="mt-1 flex justify-between text-[11px] text-ink-muted">
          <span>{dayLabel(visits.days[0]!.day)}</span>
          <span>{dayLabel(visits.days[visits.days.length - 1]!.day)}</span>
        </div>
        <table className="sr-only">
          <caption>Page views and visitors per day, last 30 days</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Views</th>
              <th scope="col">Visitors</th>
            </tr>
          </thead>
          <tbody>
            {visits.days.map((day) => (
              <tr key={day.day}>
                <th scope="row">{dayLabel(day.day)}</th>
                <td>{day.views}</td>
                <td>{day.visitors}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {visits.sources.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-ink-secondary">Where visits came from</h3>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[28rem] text-sm">
              <caption className="sr-only">Where visits came from, most visits first</caption>
              <thead>
                <tr className="border-b border-line text-left text-caption text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-semibold">Source</th>
                  <th scope="col" className="py-2 pr-3 font-semibold">Medium · campaign</th>
                  <th scope="col" className="py-2 pr-3 text-right font-semibold">Visits</th>
                  <th scope="col" className="py-2 text-right font-semibold">{scope === "group" ? "Bookings" : "Sign-ups"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visits.sources.map((row) => (
                  <tr key={`${row.source}\t${row.medium}\t${row.campaign}`}>
                    <th scope="row" className="max-w-48 truncate py-2 pr-3 text-left font-semibold text-ink" title={row.label}>
                      {row.label}
                    </th>
                    <td className="max-w-48 truncate py-2 pr-3 text-ink-muted">{[row.medium, row.campaign].filter(Boolean).join(" · ") || "—"}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-ink">{row.views}</td>
                    <td className="py-2 text-right tabular-nums text-ink">{row.registrations}</td>
                  </tr>
                ))}
                {visits.otherSources ? (
                  <tr>
                    <th scope="row" className="py-2 pr-3 text-left font-normal text-ink-muted">
                      Everything else
                    </th>
                    <td className="py-2 pr-3 text-ink-muted">—</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-ink-muted">{visits.otherSources.views}</td>
                    <td className="py-2 text-right tabular-nums text-ink-muted">{visits.otherSources.registrations}</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          <p className="text-caption text-ink-muted">
            A visit comes from the site that linked to the page, or from the link&apos;s <code>utm_source</code>, <code>utm_medium</code> and <code>utm_campaign</code>. Add them to links you share to tell your posts apart.
          </p>
        </div>
      ) : null}
    </section>
  );
}
