import type { PageVisits } from "@/lib/pageAnalytics/read";
import { bucketKeyForDay, bucketKeys, bucketUnitFor } from "@/lib/orgAnalytics/filters";
import { percentOf } from "@/lib/orgAnalyticsMetrics";
import { BarChart, card, CardTitle, fmt } from "@/components/org-analytics/OrgAnalyticsSections";

/*
 * Organisation analytics → Page visits: the events' public page visits on
 * the period's days. Visits are stored as UTC daily totals, so the period is
 * read as UTC days whatever zone the rest of the page uses. Counts only.
 */

export function TrafficCards({ visits, countingOff, label }: { visits: PageVisits; countingOff: boolean; label: string }) {
  const first = visits.days[0]?.day;
  const last = visits.days[visits.days.length - 1]?.day;
  const unit = first && last ? bucketUnitFor(first, last) : "day";
  const keys = first && last ? bucketKeys(first, last, unit) : [];
  const buckets = keys.map(({ key, label: bucketLabel }) => ({ key, label: bucketLabel, views: 0, visitors: 0 }));
  const byKey = new Map(buckets.map((bucket) => [bucket.key, bucket]));
  for (const day of visits.days) {
    const bucket = byKey.get(bucketKeyForDay(day.day, unit));
    if (!bucket) continue;
    bucket.views += day.views;
    bucket.visitors += day.visitors;
  }
  const conversion = percentOf(visits.registrations, visits.entries);
  const mobile = percentOf(visits.mobileViews, visits.views);
  const stats = [
    { label: "Page views", value: fmt(visits.views) },
    { label: "Visitors", value: fmt(visits.visitors) },
    { label: "Signed up during a visit", value: conversion == null ? "—" : `${conversion}%` },
    { label: "On a phone", value: mobile == null ? "—" : `${mobile}%` },
  ];
  return (
    <>
      <section aria-labelledby="org-traffic-title" className={card}>
        <CardTitle id="org-traffic-title" title="Page visits">
          Visits to these events&apos; public pages, and to the registration pages of their event groups (a group booking counts once), on the period&apos;s days ({label}, read as UTC days), counted without cookies. A visitor counts once a day; people who turned on Do Not Track, and organisers who can edit the event, are not counted.
        </CardTitle>
        {countingOff ? <p className="text-caption font-semibold text-ink-secondary">Counting is turned off on this Yuyu site, so these are the numbers from before.</p> : null}
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {stats.map((stat) => (
            <div key={stat.label} className="flex flex-col-reverse gap-0.5">
              <dt className="text-caption text-ink-muted">{stat.label}</dt>
              <dd className="font-display text-xl font-extrabold text-ink">{stat.value}</dd>
            </div>
          ))}
        </dl>
      </section>
      {buckets.length ? (
        <BarChart
          id="org-traffic-chart-title"
          title="Page views"
          caption={`Views (light) and visitors (dark) per ${unit}, UTC days.`}
          unit={unit}
          timeZone="UTC"
          headers={["Views", "Visitors"]}
          columns={buckets.map((bucket) => ({ key: bucket.key, label: bucket.label, value: bucket.views, inner: bucket.visitors, title: `${bucket.label}: ${bucket.views} views, ${bucket.visitors} visitors`, cells: [bucket.views, bucket.visitors] }))}
        />
      ) : null}
      {visits.sources.length ? (
        <section aria-labelledby="org-traffic-sources-title" className={card}>
          <CardTitle id="org-traffic-sources-title" title="Where visits came from">
            A visit comes from the site that linked to the page, or from the link&apos;s utm_source, utm_medium and utm_campaign.
          </CardTitle>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[28rem] text-sm">
              <caption className="sr-only">Where visits came from, most visits first</caption>
              <thead>
                <tr className="border-b border-line text-left text-caption text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-semibold">
                    Source
                  </th>
                  <th scope="col" className="py-2 pr-3 font-semibold">
                    Medium · campaign
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-semibold">
                    Visits
                  </th>
                  <th scope="col" className="py-2 text-right font-semibold">
                    Sign-ups
                  </th>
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
        </section>
      ) : null}
    </>
  );
}
