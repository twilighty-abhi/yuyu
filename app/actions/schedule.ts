"use server";

import { EventPermission } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canAccessEvent } from "@/lib/eventAccess";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { liveOccurrence } from "@/lib/schedule";
import { safeTimeZone, zonedInputToIso } from "@/lib/timeZone";
import type { ActionResult } from "./org";

const target = z.object({ organisationSlug: z.string().min(1), eventSeriesId: z.string().min(1) });
const dateInput = z.union([z.string().trim().min(1).max(40), z.date()]);
const itemSchema = target.extend({ itemId: z.string().min(1).optional(), title: z.string().trim().min(1).max(200), description: z.string().trim().max(4000).optional().default(""), startDateTime: dateInput, endDateTime: dateInput });

async function context(data: z.infer<typeof target>, userId: string) {
  const org = await prisma.organisation.findUnique({ where: { slug: data.organisationSlug } });
  if (!org) return null;
  const allowed = await canAccessEvent({ userId, organisationId: org.id, eventSeriesId: data.eventSeriesId, permission: EventPermission.PUBLISH_AND_SCHEDULE });
  if (!allowed) return null;
  const series = await prisma.eventSeries.findFirst({ where: { id: data.eventSeriesId, organisationId: org.id }, select: { id: true, timezone: true } });
  return series ? { org, series } : null;
}
function paths(orgSlug: string, data: z.infer<typeof target>) { revalidatePath(`/dashboard/${orgSlug}/series/${data.eventSeriesId}`); }

/**
 * The form sends `<input type="datetime-local">` values, which carry no zone:
 * they are the organiser's times in the series' time zone, never the
 * server's. Values with an explicit offset (or Date objects) are instants.
 */
function seriesInstant(value: string | Date, timeZone: string): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const local = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::00(?:\.0{1,3})?)?$/);
  if (local) {
    const iso = zonedInputToIso(local[1]!, timeZone);
    return iso ? new Date(iso) : null;
  }
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function saveScheduleItem(input: unknown): Promise<ActionResult> {
  const session = await auth(); const parsed = itemSchema.safeParse(input);
  if (!session?.user?.id || !parsed.success) return { ok: false, error: "Invalid schedule item." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many schedule updates. Try again shortly." };
  const scope = await context(parsed.data, session.user.id); if (!scope) return { ok: false, error: "You do not have permission to manage the schedule." };
  const { org, series } = scope;
  const data = parsed.data;
  const timeZone = safeTimeZone(series.timezone);
  const startDateTime = seriesInstant(data.startDateTime, timeZone);
  const endDateTime = seriesInstant(data.endDateTime, timeZone);
  if (!startDateTime || !endDateTime) return { ok: false, error: "Enter a valid start and end time." };
  if (endDateTime <= startDateTime) return { ok: false, error: "End must be after start." };
  if (data.itemId) {
    const updated = await prisma.eventScheduleItem.updateMany({ where: { id: data.itemId, eventSeriesId: series.id }, data: { title: data.title, description: data.description, startDateTime, endDateTime } });
    if (!updated.count) return { ok: false, error: "Schedule item not found." };
  } else {
    const max = await prisma.eventScheduleItem.aggregate({ where: { eventSeriesId: series.id }, _max: { sortOrder: true } });
    await prisma.eventScheduleItem.create({ data: { eventSeriesId: series.id, title: data.title, description: data.description, startDateTime, endDateTime, sortOrder: (max._max?.sortOrder ?? 0) + 1 } });
  }
  await recordAuditEvent({ action: "EVENT_SCHEDULE_UPDATED", actorUserId: session.user.id, organisationId: org.id, targetType: "schedule" }); paths(org.slug, data); return { ok: true };
}

/**
 * A live delay ("this item is running N minutes late") applies to the series
 * occurrence in progress, or the next one: it is recorded with that
 * occurrence, and every other date keeps its planned times.
 */
export async function setScheduleDelay(input: unknown): Promise<ActionResult> {
  const session = await auth(); const parsed = target.extend({ itemId: z.string().min(1), delayMinutes: z.number().int().min(0).max(1440) }).safeParse(input);
  if (!session?.user?.id || !parsed.success) return { ok: false, error: "Invalid delay." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many schedule updates. Try again shortly." };
  const scope = await context(parsed.data, session.user.id); if (!scope) return { ok: false, error: "You do not have permission to manage the schedule." };
  const { org, series } = scope;
  const occurrences = await prisma.eventInstance.findMany({ where: { eventSeriesId: series.id, endDateTime: { gt: new Date() } }, orderBy: { startDateTime: "asc" }, take: 1, select: { id: true, startDateTime: true, endDateTime: true } });
  const occurrence = liveOccurrence(occurrences);
  if (!occurrence) return { ok: false, error: "Every date of this series has ended." };
  const item = await prisma.eventScheduleItem.updateMany({ where: { id: parsed.data.itemId, eventSeriesId: series.id }, data: { delayMinutes: parsed.data.delayMinutes, delayInstanceId: occurrence.id } });
  if (!item.count) return { ok: false, error: "Schedule item not found." };
  await recordAuditEvent({ action: "EVENT_SCHEDULE_DELAY_SET", actorUserId: session.user.id, organisationId: org.id, targetType: "schedule", targetId: parsed.data.itemId, metadata: { delayMinutes: parsed.data.delayMinutes, eventInstanceId: occurrence.id } }); paths(org.slug, parsed.data); return { ok: true };
}
