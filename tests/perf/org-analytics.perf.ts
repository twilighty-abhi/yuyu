/*
 * Organisation analytics timing (docs/PERFORMANCE.md, "Organisation
 * analytics"). Loads every tab of /dashboard/:orgSlug/analytics for the
 * organisation with the most registrations in the seeded PERF_DATABASE_URL,
 * for both bases and with the heaviest filters, and prints the median of
 * five warm runs per scenario. Read-only.
 *
 *   PERF_DATABASE_URL=… npx vitest run --config tests/perf/vitest.perf.config.mts tests/perf/org-analytics.perf.ts
 */
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { withAnalyticsSnapshot } from "@/lib/orgAnalytics";
import { loadOrgAnalyticsView } from "@/lib/orgAnalytics/load";
import { parseOrgAnalyticsFilters, resolveWindow, VIEWS } from "@/lib/orgAnalytics/filters";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("organisation analytics at scale", () => {
  it("loads every tab within the statement timeout", async () => {
    const [org] = await prisma.$queryRaw<Array<{ id: string; registrations: number }>>`
      SELECT e."organisationId" AS "id", COUNT(r."id")::int AS "registrations"
      FROM "Event" e JOIN "RSVP" r ON r."eventId" = e."id"
      GROUP BY 1 ORDER BY 2 DESC LIMIT 1`;
    expect(org).toBeDefined();
    const now = new Date();
    const scenarios = ["range=all", "range=all&basis=activity", "range=12m&cohort=returning", "range=all&people=guests&crew=include", "range=all&size=xl"];
    const results: Array<{ scenario: string; view: string; rows: number; medianMs: number }> = [];
    for (const scenario of scenarios) {
      for (const view of VIEWS) {
        const { filters } = parseOrgAnalyticsFilters(new URLSearchParams(`${scenario}&view=${view}&compare=previous`), { orgTimeZone: "UTC", now });
        const window = resolveWindow(filters, now);
        const times: number[] = [];
        let rows = 0;
        for (let run = 0; run < 6; run += 1) {
          const started = performance.now();
          const data = await withAnalyticsSnapshot((db) => loadOrgAnalyticsView(db, org!.id, filters, window, now));
          if (run > 0) times.push(performance.now() - started);
          rows = data.rows.length;
        }
        times.sort((a, b) => a - b);
        results.push({ scenario, view, rows, medianMs: Math.round(times[Math.floor(times.length / 2)]!) });
      }
    }
    console.log(`organisation ${org!.id}: ${org!.registrations} registrations`);
    console.table(results);
    expect(results.every((result) => result.medianMs < 8000)).toBe(true);
  });
});
