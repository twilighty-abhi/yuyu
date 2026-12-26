import "server-only";

import { EventPrivacyType, EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { deskCheckInDay } from "@/lib/checkInDayState";
import { readBoundedText } from "@/lib/boundedBody";
import { apiError } from "@/lib/api/v1/errors";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { runIdempotentWrite } from "@/lib/api/v1/idempotency";
import { parseIdempotencyKey, writeRequestDigest, type WriteOutcome } from "@/lib/api/v1/idempotencyKey";
import { getApiEvent } from "@/lib/api/v1/events";
import type { ApiAuthContext } from "@/lib/api/v1/credentials";
import type { ApiWriteScope } from "@/lib/api/v1/scopes";
import {
  checkInRequestSchema,
  checkInUndoRequestSchema,
  checkInUndoResponseSchema,
  checkInWriteResponseSchema,
  eventCreateRequestSchema,
  eventPublishRequestSchema,
  eventUpdateRequestSchema,
  registrationCancelRequestSchema,
  registrationCancelResponseSchema,
  registrationCreateRequestSchema,
  registrationDecisionRequestSchema,
  registrationWriteResponseSchema,
} from "@/lib/api/v1/schemas";
import { BUSY_RETRY_AFTER_SECONDS, classifyCoreFailure, descriptionToAboutHtml, writeError, writeRetryAfterSource, type CoreFailure, type WriteKind } from "@/lib/api/v1/writeResults";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { rateLimitResetSeconds } from "@/lib/rateLimit";
import { apiClientActor } from "@/lib/core/actor";
import { addManualRsvpForActor, cancelRegistrationForActor } from "@/lib/core/rsvpAdmin";
import { approveRsvpForActor, promoteFromWaitlistForActor, rejectRsvpForActor } from "@/lib/core/rsvpLifecycle";
import { checkInByRsvpIdForActor, undoCheckInForActor } from "@/lib/core/checkin";
import { createEventForActor, publishEventForActor, updateEventForActor } from "@/lib/core/events";
import type { z } from "@/lib/zod";

/*
 * Machine API writes (roadmap 7.1, docs/API.md#writes). Each route is thin:
 * `handleMachineApiWrite` authenticates, checks the route's write scope and
 * the per-client `apiWrite` limit, reads a bounded JSON body and runs the
 * write once per `Idempotency-Key`; the functions below validate the body,
 * resolve the client's own organisation and call the shared core mutation
 * with an API-client actor (lib/core/actor.ts), which checks the scope
 * again, rate limits, audits with `actorApiClientId` and fires webhooks.
 *
 * Responses carry ids, statuses and times only: never a ticket, check-in,
 * certificate or pass code (owner decision), and never a person's name or
 * email, so a stored idempotent response holds no personal data.
 */

/** Largest write body: a registration with many long answers fits easily. */
export const MAX_WRITE_BODY_BYTES = 64 * 1024;

const IDEMPOTENCY_KEY_REQUIRED = "Send an Idempotency-Key header (1 to 255 visible ASCII characters, such as a UUID) with every write.";

type WriteRun = (input: { context: ApiAuthContext; body: unknown }) => Promise<WriteOutcome>;

/**
 * Who a write runs for: an authenticated API client, from an `/api/v1`
 * request or an MCP tool call (lib/mcp/writeTools.ts). The organisation
 * comes from the credential alone.
 */
export type ApiWriteContext = Pick<ApiAuthContext, "apiClientId" | "organisationId" | "scopes">;

/**
 * The shared shape of every write route. Missing or malformed keys, bodies
 * that are not a JSON object and query strings are refused before a key is
 * claimed, and never stored.
 */
export async function handleMachineApiWrite(request: Request, scope: ApiWriteScope, run: WriteRun): Promise<Response> {
  return handleMachineApiRequest(request, scope, async (context) => {
    const url = new URL(request.url);
    if (url.search) return apiError("INVALID_REQUEST", 400, { message: "Writes take no query parameters." });
    const key = parseIdempotencyKey(request.headers.get("idempotency-key"));
    if (!key) return apiError("INVALID_REQUEST", 400, { message: IDEMPOTENCY_KEY_REQUIRED });
    const text = await readBoundedText(request, MAX_WRITE_BODY_BYTES);
    if ("tooLarge" in text) return apiError("INVALID_REQUEST", 413, { message: "The request body is too large." });
    if ("unreadable" in text) return apiError("INVALID_REQUEST", 400, { message: "The request body could not be read." });
    let body: unknown = {};
    if (text.text.trim()) {
      try {
        body = JSON.parse(text.text) as unknown;
      } catch {
        return apiError("INVALID_REQUEST", 400, { message: "The request body is not valid JSON." });
      }
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return apiError("INVALID_REQUEST", 400, { message: "The request body must be a JSON object." });
    return runIdempotentWrite(
      { apiClientId: context.apiClientId, key, requestHash: writeRequestDigest(request.method, url.pathname, body) },
      () => run({ context, body }),
      (outcome) => writeRetryAfterHeaders(context.apiClientId, outcome),
    );
  });
}

/**
 * Seconds before a retryable write outcome may succeed: a `503 BUSY` after a
 * second, a 429 when the client's bucket (the daily email cap or the
 * per-minute core limit) opens again; null when it is not retryable. Never
 * stored with the key: a replay is not retryable.
 */
export async function writeRetryAfterSeconds(apiClientId: string, outcome: WriteOutcome): Promise<number | null> {
  const source = writeRetryAfterSource(outcome);
  if (!source) return null;
  const seconds = source === "busy" ? BUSY_RETRY_AFTER_SECONDS : await rateLimitResetSeconds(source, apiClientRateLimitKey(apiClientId));
  return Math.max(1, seconds);
}

async function writeRetryAfterHeaders(apiClientId: string, outcome: WriteOutcome): Promise<Record<string, string>> {
  const seconds = await writeRetryAfterSeconds(apiClientId, outcome);
  return seconds === null ? {} : { "Retry-After": String(seconds) };
}

function ok(data: unknown, status = 200): WriteOutcome {
  return { status, body: data };
}

function invalidBody(error: z.ZodError): WriteOutcome {
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const path = issue.path.join(".") || "_root";
    (fieldErrors[path] ??= []).push(issue.message);
  }
  return writeError("INVALID_REQUEST", { fieldErrors });
}

function failure(result: CoreFailure, kind: WriteKind): WriteOutcome {
  return classifyCoreFailure(result, kind);
}

async function organisationSlug(organisationId: string) {
  const organisation = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { slug: true } });
  return organisation?.slug ?? null;
}

/** A one-off event of the client's organisation, or null (missing and other organisations' alike). */
async function ownEvent(organisationId: string, eventId: string) {
  return prisma.event.findFirst({ where: { id: eventId, organisationId }, select: { id: true, slug: true, eventGroupId: true } });
}

async function registrationStatus(organisationId: string, eventId: string, registrationId: string) {
  return prisma.rSVP.findFirst({ where: { id: registrationId, eventId, event: { organisationId } }, select: { id: true, status: true } });
}

/* ---------- Registrations ---------- */

/** POST /events/:eventId/registrations (registrations:write). */
export async function createApiRegistration(context: ApiWriteContext, eventId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = registrationCreateRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, event] = await Promise.all([organisationSlug(context.organisationId), ownEvent(context.organisationId, eventId)]);
  if (!slug || !event) return writeError("RESOURCE_NOT_FOUND");
  const notify = body.data.notify === true;
  const result = await addManualRsvpForActor(
    apiClientActor(context),
    { organisationSlug: slug, eventId: event.id, guestEmail: body.data.email, name: body.data.name, answers: body.data.answers ?? {} },
    { notify },
  );
  if (!result.ok || !result.data) return failure(result.ok ? { ok: false, error: "Could not save the attendee RSVP." } : result, "registration");
  return ok(registrationWriteResponseSchema.parse({ data: { id: result.data.rsvpId, status: result.data.status, notified: notify } }), 201);
}

export type RegistrationDecision = "approve" | "reject" | "promote";

const decisions = {
  approve: approveRsvpForActor,
  reject: rejectRsvpForActor,
  promote: promoteFromWaitlistForActor,
} as const;

/**
 * Registrations of an event in an event group belong to the group's passes
 * (docs/EVENT_GROUPS.md): the API neither makes nor changes them.
 */
function groupedRefusal(): WriteOutcome {
  return writeError("PASS_REQUIRED", { message: "This event is part of an event group. Its registrations are passes from the group, managed in Yuyu." });
}

/** POST /events/:eventId/registrations/:registrationId/{approve,reject,promote} (registrations:manage). */
export async function decideApiRegistration(context: ApiWriteContext, decision: RegistrationDecision, eventId: string, registrationId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = registrationDecisionRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, event] = await Promise.all([organisationSlug(context.organisationId), ownEvent(context.organisationId, eventId)]);
  if (!slug || !event) return writeError("RESOURCE_NOT_FOUND");
  if (event.eventGroupId) return groupedRefusal();
  const notify = body.data.notify === true;
  const result = await decisions[decision](
    apiClientActor(context),
    { organisationSlug: slug, eventId: event.id, rsvpId: registrationId, ...(body.data.onlyThisPerson ? { onlyThisPerson: true } : {}) },
    { notify },
  );
  if (!result.ok) return failure(result, "registrationChange");
  const current = await registrationStatus(context.organisationId, event.id, registrationId);
  if (!current) return writeError("RESOURCE_NOT_FOUND");
  return ok(registrationWriteResponseSchema.parse({ data: { id: current.id, status: current.status, notified: notify } }));
}

/** POST /events/:eventId/registrations/:registrationId/cancel (registrations:manage). */
export async function cancelApiRegistration(context: ApiWriteContext, eventId: string, registrationId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = registrationCancelRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, event] = await Promise.all([organisationSlug(context.organisationId), ownEvent(context.organisationId, eventId)]);
  if (!slug || !event) return writeError("RESOURCE_NOT_FOUND");
  if (event.eventGroupId) return groupedRefusal();
  const result = await cancelRegistrationForActor(apiClientActor(context), {
    organisationSlug: slug,
    eventId: event.id,
    rsvpId: registrationId,
    ...(body.data.withChildren ? { withChildren: true } : {}),
  });
  if (!result.ok) return failure(result, "registrationChange");
  return ok(registrationCancelResponseSchema.parse({ data: { id: registrationId, cancelled: true, childrenCancelled: result.data?.children ?? 0 } }));
}

/* ---------- Check-in ---------- */

/** POST /events/:eventId/registrations/:registrationId/check-in (checkins:write). */
export async function checkInApiRegistration(context: ApiWriteContext, eventId: string, registrationId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = checkInRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, event] = await Promise.all([organisationSlug(context.organisationId), ownEvent(context.organisationId, eventId)]);
  if (!slug || !event) return writeError("RESOURCE_NOT_FOUND");
  const result = await checkInByRsvpIdForActor(apiClientActor(context), {
    organisationSlug: slug,
    eventId: event.id,
    rsvpId: registrationId,
    ...(body.data.force ? { force: true } : {}),
    ...(body.data.day !== undefined ? { day: body.data.day } : {}),
  });
  if (!result.ok || !result.data) return failure(result.ok ? { ok: false, error: "Could not save the check-in." } : result, "checkIn");
  // Only the fields below: the core's result also carries the desk's name,
  // email, answers and (for users) the ticket code, none of which the API returns.
  return ok(checkInWriteResponseSchema.parse({
    data: {
      registrationId: result.data.rsvpId,
      alreadyCheckedIn: result.data.alreadyCheckedIn,
      checkedInAt: result.data.checkedInAt,
      day: result.data.checkInDay?.date ?? null,
    },
  }));
}

/** POST /events/:eventId/registrations/:registrationId/undo-check-in (checkins:write). */
export async function undoApiCheckIn(context: ApiWriteContext, eventId: string, registrationId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = checkInUndoRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, event] = await Promise.all([organisationSlug(context.organisationId), ownEvent(context.organisationId, eventId)]);
  if (!slug || !event) return writeError("RESOURCE_NOT_FOUND");
  const result = await undoCheckInForActor(apiClientActor(context), {
    organisationSlug: slug,
    eventId: event.id,
    rsvpId: registrationId,
    ...(body.data.day !== undefined ? { day: body.data.day } : {}),
  });
  if (!result.ok) return failure(result, "checkIn");
  return ok(checkInUndoResponseSchema.parse({ data: { registrationId, undone: true, walkInRemoved: result.data?.walkInRemoved ?? false, day: await undoneDay(event.id, body.data.day) } }));
}

/**
 * The day an undo applied to, for the response: on an event with check-in
 * for each day, the day sent or today (resolved like the core does); null
 * for other events.
 */
async function undoneDay(eventId: string, requested: string | null | undefined): Promise<string | null> {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, dailyCheckIn: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true } });
  if (!event?.dailyCheckIn) return null;
  const resolved = deskCheckInDay(event, requested ?? null);
  return resolved.ok ? resolved.day?.date ?? null : requested ?? null;
}

/* ---------- Events ---------- */

/** POST /events (events:write): a draft with the API's limited fields. */
export async function createApiEvent(context: ApiWriteContext, rawBody: unknown): Promise<WriteOutcome> {
  const body = eventCreateRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const slug = await organisationSlug(context.organisationId);
  if (!slug) return writeError("RESOURCE_NOT_FOUND");
  const data = body.data;
  const result = await createEventForActor(apiClientActor(context), {
    organisationSlug: slug,
    title: data.title,
    aboutHtml: descriptionToAboutHtml(data.description),
    tags: (data.tags ?? []).join(","),
    startDateTime: data.startDateTime,
    endDateTime: data.endDateTime,
    timezone: data.timezone,
    location: data.location ?? "",
    mapLinkUrl: data.mapLinkUrl ?? "",
    isOnline: data.isOnline ?? false,
    capacity: data.capacity ?? "",
    status: EventStatus.DRAFT,
    privacyType: data.privacyType ?? EventPrivacyType.PUBLIC,
    registrationClosesAt: data.registrationClosesAt ?? "",
  });
  if (!result.ok || !result.data) return failure(result.ok ? { ok: false, error: "Could not create event." } : result, "event");
  const event = await getApiEvent(context.organisationId, result.data.id);
  if (!event) return writeError("RESOURCE_NOT_FOUND");
  return ok(event, 201);
}

/**
 * PATCH /events/:eventId (events:write): change some of the API's fields of
 * a draft. The core edit takes the whole form, so the fields not sent are
 * filled from the stored event; settings the API does not edit (cover
 * image, venue coordinates, team and children settings, page logo and
 * tagline) are left untouched by the core. The core re-checks, under the
 * Event row lock, that the event is still a draft.
 */
export async function updateApiEvent(context: ApiWriteContext, eventId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = eventUpdateRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, current] = await Promise.all([
    organisationSlug(context.organisationId),
    prisma.event.findFirst({
      where: { id: eventId, organisationId: context.organisationId },
      select: {
        id: true, title: true, tags: true, coverImageUrl: true, showRegistrationCount: true, startDateTime: true, endDateTime: true, timezone: true,
        location: true, mapLinkUrl: true, isOnline: true, capacity: true, status: true, privacyType: true, listedPublicly: true,
        registrationClosesAt: true, registrationLeadMinutes: true,
      },
    }),
  ]);
  if (!slug || !current) return writeError("RESOURCE_NOT_FOUND");
  if (current.status !== EventStatus.DRAFT) return writeError("DRAFT_ONLY", { message: "API clients edit draft events only, and they stay drafts." });
  const data = body.data;
  const privacyType = data.privacyType ?? current.privacyType;
  const closesAt = data.registrationClosesAt === undefined ? current.registrationClosesAt?.toISOString() ?? "" : data.registrationClosesAt ?? "";
  const result = await updateEventForActor(apiClientActor(context), {
    organisationSlug: slug,
    eventId: current.id,
    title: data.title ?? current.title,
    tags: (data.tags ?? current.tags).join(","),
    coverImageUrl: current.coverImageUrl ?? "",
    showRegistrationCount: current.showRegistrationCount,
    startDateTime: data.startDateTime ?? current.startDateTime.toISOString(),
    endDateTime: data.endDateTime ?? current.endDateTime.toISOString(),
    timezone: data.timezone ?? current.timezone,
    location: data.location ?? current.location,
    mapLinkUrl: data.mapLinkUrl === undefined ? current.mapLinkUrl ?? "" : data.mapLinkUrl ?? "",
    isOnline: data.isOnline ?? current.isOnline,
    capacity: data.capacity === undefined ? current.capacity ?? "" : data.capacity ?? "",
    status: EventStatus.DRAFT,
    privacyType,
    listedPublicly: current.listedPublicly && privacyType === EventPrivacyType.APPROVAL_REQUIRED,
    registrationClosesAt: closesAt,
    // A cutoff time sent replaces a "minutes before the start" cutoff (the two are exclusive).
    registrationLeadMinutes: closesAt ? "" : current.registrationLeadMinutes ?? "",
    ...(data.description !== undefined ? { pageAboutHtml: descriptionToAboutHtml(data.description) } : {}),
  });
  if (!result.ok) return failure(result, "event");
  const event = await getApiEvent(context.organisationId, current.id);
  if (!event) return writeError("RESOURCE_NOT_FOUND");
  return ok(event);
}

/** POST /events/:eventId/publish (events:publish): Event.status and EventPage.isPublished together, in the core. */
export async function publishApiEvent(context: ApiWriteContext, eventId: string, rawBody: unknown): Promise<WriteOutcome> {
  const body = eventPublishRequestSchema.safeParse(rawBody);
  if (!body.success) return invalidBody(body.error);
  const [slug, event] = await Promise.all([organisationSlug(context.organisationId), ownEvent(context.organisationId, eventId)]);
  if (!slug || !event) return writeError("RESOURCE_NOT_FOUND");
  const result = await publishEventForActor(apiClientActor(context), { organisationSlug: slug, eventSlug: event.slug });
  if (!result.ok) return failure(result, "event");
  const published = await getApiEvent(context.organisationId, event.id);
  if (!published) return writeError("RESOURCE_NOT_FOUND");
  return ok(published);
}
