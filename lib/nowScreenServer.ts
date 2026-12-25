import "server-only";

import crypto from "node:crypto";
import { ContentVisibility, EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { buildNowScreenData, type NowScreenData, type NowScreenFilters } from "@/lib/nowScreen";
import { hashDisplayToken, isDisplayTokenShape } from "@/lib/nowScreenToken";
import { resolvePublicEventAccess } from "@/lib/publicEventAccess";

/*
 * Server side of the "Now and next" screen (docs/FEATURES.md): who may see
 * it, the data it shows, and its small polled JSON answer with an ETag.
 */

/**
 * The event behind `/{orgSlug}/{eventSlug}/now` when the viewer may see its
 * event page: the same rule as the page itself (`resolvePublicEventAccess`),
 * so a draft, hidden, cancelled or unreleased event, or an invite-only one
 * for someone not invited, is not found. Organisers who can preview the
 * page can preview the screen too (`preview: true`).
 */
export async function resolveNowScreenEvent(orgSlug: string, eventSlug: string) {
  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, slug: true } });
  if (!organisation) return null;
  const event = await prisma.event.findUnique({
    where: { organisationId_slug: { organisationId: organisation.id, slug: eventSlug } },
    select: { id: true, slug: true, status: true, privacyType: true, page: { select: { isPublished: true } } },
  });
  if (!event) return null;
  const access = await resolvePublicEventAccess({
    organisationId: organisation.id,
    eventId: event.id,
    status: event.status,
    privacyType: event.privacyType,
    websiteReleased: event.page?.isPublished ?? false,
  });
  if (!access.allowed) return null;
  return { organisation, event: { id: event.id, slug: event.slug }, preview: access.preview };
}

/**
 * The event a display link opens, or null. A link works only while the
 * event is live (published with its website released), whatever its privacy
 * setting: it is how a screen shows a programme that isn't public. Revoked,
 * replaced, unknown and malformed tokens are all simply not found.
 */
export async function resolveDisplayLinkEvent(rawToken: string) {
  if (!isDisplayTokenShape(rawToken)) return null;
  const screen = await prisma.eventNowScreen.findUnique({
    where: { displayTokenHash: hashDisplayToken(rawToken) },
    select: { event: { select: { id: true, status: true, page: { select: { isPublished: true } } } } },
  });
  const event = screen?.event;
  if (!event || event.status !== EventStatus.PUBLISHED || event.page?.isPublished !== true) return null;
  return { event: { id: event.id } };
}

/** The screen's data for one event at `now`: published sessions and speakers only. */
export async function loadNowScreenData(eventId: string, filters: NowScreenFilters, now: Date = new Date()): Promise<NowScreenData | null> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      title: true,
      timezone: true,
      startDateTime: true,
      endDateTime: true,
      nowScreen: { select: { notice: true } },
      scheduleTracks: {
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          sessions: {
            where: { visibility: ContentVisibility.PUBLISHED },
            orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }],
            select: {
              id: true,
              trackId: true,
              title: true,
              type: true,
              startDateTime: true,
              endDateTime: true,
              sortOrder: true,
              delayMinutes: true,
              speakers: {
                where: { speaker: { visibility: ContentVisibility.PUBLISHED } },
                orderBy: { sortOrder: "asc" },
                select: { speaker: { select: { name: true } } },
              },
            },
          },
        },
      },
    },
  });
  if (!event) return null;
  return buildNowScreenData({
    event,
    notice: event.nowScreen?.notice ?? "",
    filters,
    now,
    tracks: event.scheduleTracks.map((track) => ({
      id: track.id,
      name: track.name,
      sessions: track.sessions.map(({ speakers, ...session }) => ({ ...session, speakerNames: speakers.map((item) => item.speaker.name) })),
    })),
  });
}

/** A strong validator for one answer: a digest of exactly the bytes sent. */
export function nowScreenEtag(body: string): string {
  return `"${crypto.createHash("sha256").update(body, "utf8").digest("base64url").slice(0, 32)}"`;
}

/** Whether `If-None-Match` already names this ETag (weak or strong, or `*`). */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value.replace(/^W\//, "") === etag;
  });
}

/**
 * Never stored by a browser or shared cache (an invite-only programme may be
 * shown through a display link or to a signed-in guest). The screen sends
 * `If-None-Match` itself, so an unchanged programme still costs only a 304.
 */
export const NOW_SCREEN_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate",
  "X-Robots-Tag": "noindex",
} as const;

export function nowScreenJsonResponse(request: Request, data: NowScreenData): Response {
  const body = JSON.stringify(data);
  const etag = nowScreenEtag(body);
  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { ...NOW_SCREEN_HEADERS, ETag: etag } });
  }
  return new Response(body, { status: 200, headers: { ...NOW_SCREEN_HEADERS, ETag: etag, "Content-Type": "application/json; charset=utf-8" } });
}

/** The one not-found / rate-limited answer: it never says which it was beyond the status. */
export function emptyNowScreenResponse(status: 404 | 429): Response {
  return Response.json(
    { error: status === 404 ? "Not found." : "Too many requests. Try again later." },
    { status, headers: { ...NOW_SCREEN_HEADERS, ...(status === 429 ? { "Retry-After": "60" } : {}) } },
  );
}

/** The event page's accent colour for the screen (validated again by `accentStyle`). */
export async function nowScreenAccent(eventId: string): Promise<string | null> {
  const page = await prisma.eventPage.findUnique({ where: { eventId }, select: { accentColor: true } });
  return page?.accentColor ?? null;
}

/** First render of a screen page: the data, its ETag and the server time. */
export async function initialNowScreen(eventId: string, filters: NowScreenFilters) {
  const now = new Date();
  const [data, accentColor] = await Promise.all([loadNowScreenData(eventId, filters, now), nowScreenAccent(eventId)]);
  if (!data) return null;
  return { data, etag: nowScreenEtag(JSON.stringify(data)), accentColor, serverNow: now.getTime() };
}
