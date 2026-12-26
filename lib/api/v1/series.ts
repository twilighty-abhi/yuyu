import "server-only";

import { prisma } from "@/lib/db";
import { encodeCursor, type ApiCursor } from "@/lib/api/v1/pagination";
import {
  seriesDatesResponseSchema,
  seriesListResponseSchema,
  seriesResponseSchema,
} from "@/lib/api/v1/schemas";

/*
 * Recurring series for the machine API (series:read). Every query carries
 * the authenticated organisation in its predicate. Series invites, schedule
 * items and registrations are not read here.
 */

const seriesSelect = {
  id: true,
  title: true,
  slug: true,
  description: true,
  recurrenceRule: true,
  instanceDurationMs: true,
  timezone: true,
  capacity: true,
  status: true,
  privacyType: true,
  createdAt: true,
} as const;

type SeriesRecord = NonNullable<Awaited<ReturnType<typeof findSeriesRecord>>>;

function seriesDto(series: SeriesRecord) {
  const { instanceDurationMs, ...fields } = series;
  return {
    ...fields,
    durationMinutes: Math.round(instanceDurationMs / 60_000),
    createdAt: series.createdAt.toISOString(),
  };
}

function findSeriesRecord(organisationId: string, seriesId: string) {
  return prisma.eventSeries.findFirst({ where: { id: seriesId, organisationId }, select: seriesSelect });
}

export async function getApiSeries(organisationId: string, seriesId: string) {
  const series = await findSeriesRecord(organisationId, seriesId);
  return series ? seriesResponseSchema.parse({ data: seriesDto(series) }) : null;
}

export async function listApiSeries(organisationId: string, limit: number, cursor: ApiCursor | null) {
  const rows = await prisma.eventSeries.findMany({
    where: {
      organisationId,
      ...(cursor ? {
        OR: [
          { createdAt: { lt: new Date(cursor.timestamp) } },
          { createdAt: new Date(cursor.timestamp), id: { lt: cursor.id } },
        ],
      } : {}),
    },
    select: seriesSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return seriesListResponseSchema.parse({
    data: page.map(seriesDto),
    pagination: { nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null },
  });
}

/** Dates of one series, earliest first; null when the series is not this organisation's. */
export async function listApiSeriesDates(
  organisationId: string,
  seriesId: string,
  options: { limit: number; cursor: ApiCursor | null; from?: string; to?: string },
) {
  const series = await prisma.eventSeries.findFirst({ where: { id: seriesId, organisationId }, select: { id: true } });
  if (!series) return null;
  const { limit, cursor, from, to } = options;
  const rows = await prisma.eventInstance.findMany({
    where: {
      eventSeriesId: series.id,
      ...(from || to ? { startDateTime: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lt: new Date(to) } : {}) } } : {}),
      ...(cursor ? {
        OR: [
          { startDateTime: { gt: new Date(cursor.timestamp) } },
          { startDateTime: new Date(cursor.timestamp), id: { gt: cursor.id } },
        ],
      } : {}),
    },
    select: { id: true, startDateTime: true, endDateTime: true },
    orderBy: [{ startDateTime: "asc" }, { id: "asc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return seriesDatesResponseSchema.parse({
    data: page.map((row) => ({ id: row.id, startDateTime: row.startDateTime.toISOString(), endDateTime: row.endDateTime.toISOString() })),
    pagination: { nextCursor: hasMore && last ? encodeCursor(last.startDateTime, last.id) : null },
  });
}
