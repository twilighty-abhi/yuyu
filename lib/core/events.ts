import "server-only";

import { EventEntryMode, EventPrivacyType, EventStatus, RegistrationMode } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { effectiveEntryMode } from "@/lib/walkInRules";
import { isGroupCompatible } from "@/lib/eventGroupRules";
import { eventDayCheckInGuard } from "@/lib/core/checkInDays";
import { prisma } from "@/lib/db";
import { canCreateEvents, canManageEvents, canPublishEvents, getMembership, isUserEmailVerified } from "@/lib/permissions";
import { isReservedEventSlug, slugifyTitle, withSlugSuffix } from "@/lib/slug";
import { createEventSchema, normalizedTeamSettings, updateEventSchema } from "@/lib/validators";
import { countConfirmedForCapacity } from "@/lib/teamUnits";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { recordAuditEvent } from "@/lib/audit";
import { z } from "@/lib/zod";
import { isOrganisationUploadUrl } from "@/lib/uploadUrl";
import { releaseUploads } from "@/lib/uploadCleanup";
import { richTextToPlainText, sanitizeRichText } from "@/lib/richText";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { announceEventToFollowersForUser } from "@/lib/core/followers";
import { startOutboxWorker } from "@/lib/outboxWorker";
import { eventChangeFor, queueEventChangedPush } from "@/lib/push/notify";
import { actorAuditFields, actorMayAct, forSignedInUser, isActorRateLimited, missingScope, resolveActorOrganisation, type CoreActor } from "@/lib/core/actor";

/*
 * Event create, edit and publish (moved from app/actions/event.ts for
 * roadmap 7.1). The Server Actions are thin wrappers over the `...ForUser`
 * functions, which keep every rule they always had; the `...ForActor`
 * functions also take a machine API client actor (lib/core/actor.ts).
 */

const API_DRAFT_ONLY_CREATE = "An API client creates events as drafts. Publish them with the publish call.";
const API_DRAFT_ONLY_EDIT = "An API client can edit draft events only, and they stay drafts.";
const API_NO_FOLLOWER_EMAIL = "An API client cannot email followers. An organiser announces the event from the dashboard.";

const publishEventSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventSlug: z.string().trim().min(1).max(64),
    /**
     * The organiser ticked "Email N followers about this event" in the
     * publish dialog (docs/FOLLOWERS.md). Never on by default; the
     * announcement has its own permission and once-per-event check.
     */
    notifyFollowers: z.boolean().optional(),
  })
  .strict();

export type PublishEventResult = { followersQueued?: number; followersError?: string };

export function revalidateEventPaths(
  orgSlug: string,
  eventSlug: string,
  eventId: string,
) {
  revalidatePath(`/${orgSlug}`);
  revalidatePath(`/${orgSlug}/${eventSlug}`);
  revalidatePath(`/dashboard/${orgSlug}`);
  revalidatePath(`/dashboard/${orgSlug}/event/${eventId}`);
}

function validationError(error: Parameters<typeof flattenZodErrors>[0]) {
  const fieldErrors = flattenZodErrors(error);
  const message = Object.values(fieldErrors).flat()[0] ?? "Invalid input.";
  return { error: message, fieldErrors };
}

export async function createEventForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<{ id: string; slug: string }>> {
  return forSignedInUser(actorUserId, (actor) => createEventForActor(actor, input));
}

/**
 * Create an event. A user needs `events.create` (and `events.publish` for any
 * status but DRAFT), as before. A machine API client needs the events:write
 * scope and creates drafts only (DRAFT_ONLY); publishing is
 * `publishEventForActor` with events:publish.
 */
export async function createEventForActor(
  actor: CoreActor,
  input: unknown,
): Promise<ActionResult<{ id: string; slug: string }>> {
  const scopeRefusal = missingScope(actor, "events:write");
  if (scopeRefusal) return scopeRefusal;
  // A user verifies their email first; an API client's credential was issued by a verified owner.
  if (actor.kind === "user" && !(await isUserEmailVerified(actor.userId))) {
    return { ok: false, error: "Verify your email before creating events." };
  }
  if (await isActorRateLimited(actor, "create")) {
    return {
      ok: false,
      error: "Too many creation attempts. Please try again later.",
    };
  }

  const parsed = createEventSchema.safeParse(input);
  if (!parsed.success) {
    const validation = validationError(parsed.error);
    return {
      ok: false,
      ...validation,
    };
  }

  const data = parsed.data;
  const aboutHtml = sanitizeRichText(data.aboutHtml);
  const description = richTextToPlainText(aboutHtml).slice(0, 10_000);
  if (!description) {
    return { ok: false, error: "About the event is required." };
  }
  const org = await resolveActorOrganisation(actor, data.organisationSlug);
  if (!org) {
    return { ok: false, error: "Organisation not found." };
  }

  const membership = actor.kind === "user" ? await getMembership(actor.userId, org.id) : null;
  if (!(await actorMayAct(actor, org.id, "events:write", async () => canCreateEvents(membership)))) {
    return {
      ok: false,
      error: "You do not have permission to create events.",
    };
  }
  if (
    data.coverImageUrl &&
    !isOrganisationUploadUrl(data.coverImageUrl, org.id, "event-covers")
  ) {
    return { ok: false, error: "Choose an uploaded cover image." };
  }
  if (actor.kind === "apiClient" && (data.status ?? EventStatus.DRAFT) !== EventStatus.DRAFT) {
    return { ok: false, error: API_DRAFT_ONLY_CREATE, code: "DRAFT_ONLY" };
  }
  if (actor.kind === "user" && data.status !== EventStatus.DRAFT && !canPublishEvents(membership)) {
    return {
      ok: false,
      error: "You do not have permission to publish or hide events.",
    };
  }

  const baseSlug = slugifyTitle(data.title);
  let slug = baseSlug;
  let attempt = 0;
  while (
    isReservedEventSlug(slug) ||
    await prisma.event.findUnique({
      where: {
        organisationId_slug: { organisationId: org.id, slug },
      },
    })
  ) {
    attempt += 1;
    if (attempt > 50) {
      return { ok: false, error: "Could not generate a unique URL slug." };
    }
    slug = withSlugSuffix(baseSlug, attempt);
  }

  try {
    const created = await prisma.event.create({
      data: {
        organisationId: org.id,
        title: data.title,
        slug,
        description,
        tags: data.tags ?? [],
        showRegistrationCount: data.showRegistrationCount ?? true,
        coverImageUrl: data.coverImageUrl || null,
        startDateTime: data.startDateTime,
        endDateTime: data.endDateTime,
        timezone: data.timezone,
        location: data.location ?? "",
        mapLinkUrl: data.mapLinkUrl || null,
        isOnline: data.isOnline ?? false,
        capacity: data.capacity ?? null,
        status: data.status ?? EventStatus.DRAFT,
        privacyType: data.privacyType ?? EventPrivacyType.PUBLIC,
        registrationClosesAt: data.registrationClosesAt ?? null,
        registrationLeadMinutes: data.registrationLeadMinutes ?? null,
        ...(normalizedTeamSettings(data) ?? {}),
        page: {
          create: {
            isPublished: data.status === EventStatus.PUBLISHED,
            aboutHtml,
          },
        },
      },
    });

    await recordAuditEvent({
      action: "EVENT_CREATED",
      ...actorAuditFields(actor),
      organisationId: org.id,
      targetType: "Event",
      targetId: created.id,
      metadata: { status: created.status, registrationMode: created.registrationMode },
    });

    if (created.status === EventStatus.PUBLISHED || created.status === EventStatus.CANCELLED) {
      emitWebhookEvent({ type: created.status === EventStatus.PUBLISHED ? "event.published" : "event.cancelled", eventId: created.id, previousStatus: null });
    }
    revalidateEventPaths(org.slug, slug, created.id);
    return { ok: true, data: { id: created.id, slug: created.slug } };
  } catch {
    console.error("[event] creation failed");
    return { ok: false, error: "Could not create event." };
  }
}

const LIVE_AUDIENCE_ERROR = "Only people who can publish events can change who can see or register for a live event.";

/**
 * Whether a save changes the privacy or the public listing of a PUBLISHED
 * event. Those decide who can find, open and register for it, so on a live
 * event they need `events.publish` like the status itself
 * (docs/PERMISSIONS.md); a draft's settings are editing.
 */
function changesLiveAudience(
  current: { status: EventStatus; privacyType: EventPrivacyType; listedPublicly: boolean },
  next: { privacyType: EventPrivacyType; listedPublicly?: boolean | null },
): boolean {
  if (current.status !== EventStatus.PUBLISHED) return false;
  const listed = (privacyType: EventPrivacyType, value: boolean | null | undefined) => privacyType === EventPrivacyType.APPROVAL_REQUIRED && Boolean(value);
  return next.privacyType !== current.privacyType || listed(next.privacyType, next.listedPublicly) !== listed(current.privacyType, current.listedPublicly);
}

export async function updateEventForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  return forSignedInUser(actorUserId, (actor) => updateEventForActor(actor, input));
}

/**
 * Edit an event. A user needs `events.manage` (and `events.publish` to
 * change whether it is live, offline or a draft), as before. A machine API client needs the
 * events:write scope and edits draft events only, keeping them drafts
 * (DRAFT_ONLY, checked again under the Event row lock).
 */
export async function updateEventForActor(actor: CoreActor, input: unknown): Promise<ActionResult> {
  const scopeRefusal = missingScope(actor, "events:write");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "action"))
    return { ok: false, error: "Too many updates. Please try again later." };

  const parsed = updateEventSchema.safeParse(input);
  if (!parsed.success) {
    const validation = validationError(parsed.error);
    return {
      ok: false,
      ...validation,
    };
  }

  const data = parsed.data;
  const org = await resolveActorOrganisation(actor, data.organisationSlug);
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = actor.kind === "user" ? await getMembership(actor.userId, org.id) : null;
  if (!(await actorMayAct(actor, org.id, "events:write", async () => canManageEvents(membership)))) {
    return { ok: false, error: "You do not have permission to edit events." };
  }

  if (actor.kind === "apiClient" && data.status !== EventStatus.DRAFT) {
    return { ok: false, error: API_DRAFT_ONLY_EDIT, code: "DRAFT_ONLY" };
  }

  const event = await prisma.event.findFirst({
    where: { id: data.eventId, organisationId: org.id },
  });
  if (!event) return { ok: false, error: "Event not found." };
  // Changing whether the event is Live, Offline or a draft is publishing
  // (events.publish); saving a live event without changing that is editing.
  if (actor.kind === "user" && data.status !== event.status && !canPublishEvents(membership)) {
    return {
      ok: false,
      error: "You do not have permission to change visibility.",
    };
  }
  // On a live event, privacy and discovery decide who can see and register,
  // so changing them is publishing too (events.publish). Drafts are unchanged.
  if (actor.kind === "user" && changesLiveAudience(event, data) && !canPublishEvents(membership)) {
    return { ok: false, error: LIVE_AUDIENCE_ERROR };
  }
  // The form submits whole minutes. An unchanged time keeps the stored value
  // (seconds included); a changed start must not be in the past.
  const sameMinute = (a: Date, b: Date) => Math.floor(a.getTime() / 60_000) === Math.floor(b.getTime() / 60_000);
  const startDateTime = sameMinute(data.startDateTime, event.startDateTime) ? event.startDateTime : data.startDateTime;
  const endDateTime = sameMinute(data.endDateTime, event.endDateTime) ? event.endDateTime : data.endDateTime;
  if (startDateTime !== event.startDateTime && startDateTime < new Date()) {
    return { ok: false, error: "Start time must be now or in the future." };
  }
  if (endDateTime <= startDateTime) return { ok: false, error: "End must be after start." };
  const previousPageLogoUrl = data.pageLogoUrl === undefined ? null : (await prisma.eventPage.findUnique({ where: { eventId: event.id }, select: { logoUrl: true } }))?.logoUrl ?? null;
  const aboutHtml =
    data.pageAboutHtml !== undefined
      ? sanitizeRichText(data.pageAboutHtml)
      : undefined;
  const description =
    aboutHtml !== undefined
      ? richTextToPlainText(aboutHtml).slice(0, 10_000)
      : (data.description ?? event.description);
  if (aboutHtml !== undefined && !description) {
    return { ok: false, error: "About the event is required." };
  }
  if (
    data.coverImageUrl &&
    !isOrganisationUploadUrl(data.coverImageUrl, org.id, "event-covers")
  ) {
    return { ok: false, error: "Choose an uploaded cover image." };
  }
  if (
    data.pageLogoUrl &&
    !isOrganisationUploadUrl(data.pageLogoUrl, org.id, "event-page-logos")
  ) {
    return { ok: false, error: "Choose an uploaded event page logo." };
  }

  const teamSettings = normalizedTeamSettings(data);
  try {
    const saved = await prisma.$transaction(async (tx) => {
      // Must stay an explicit FOR UPDATE: check-in commits read dates, time zone
      // and per-day mode under FOR KEY SHARE (lib/checkInMutations.ts), which a
      // plain UPDATE doesn't block.
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
      const locked = await tx.event.findUnique({ where: { id: event.id }, select: { registrationMode: true, status: true, privacyType: true, listedPublicly: true, eventGroupId: true, capacity: true, entryMode: true, walkInPlaces: true, startDateTime: true, endDateTime: true, location: true, isOnline: true } });
      if (!locked) return "missing" as const;
      // An API client edits drafts only; re-checked here so a publish racing the edit wins.
      if (actor.kind === "apiClient" && locked.status !== EventStatus.DRAFT) return "notDraft" as const;
      // Re-checked against the locked status: a publish that landed after the
      // read above must not be undone by someone without events.publish.
      if (actor.kind === "user" && data.status !== locked.status && !canPublishEvents(membership)) return "visibility" as const;
      if (actor.kind === "user" && changesLiveAudience(locked, data) && !canPublishEvents(membership)) return "audience" as const;
      // A grouped event stays individual, public or link-only (docs/EVENT_GROUPS.md).
      if (locked.eventGroupId && !isGroupCompatible({ privacyType: data.privacyType, registrationMode: teamSettings?.registrationMode ?? locked.registrationMode })) {
        return "grouped" as const;
      }
      // Per-day check-in (docs/DAILY_CHECK_IN.md): new dates must keep every
      // existing day check-in inside the event's days.
      const dayCheckIns = await eventDayCheckInGuard(tx, event.id, { startDateTime, endDateTime, timezone: data.timezone });
      if (!dayCheckIns.ok) return "checkInDays" as const;
      const newCapacity = data.capacity ?? null;
      // "Registration and walk-in" events (docs/EVENT_GROUPS.md, "Walk-in
      // entry"): the places held for walk-ins must stay below the capacity, or
      // every online registration would silently go to the waitlist.
      if (effectiveEntryMode(locked) === EventEntryMode.BOTH && locked.walkInPlaces != null && (newCapacity == null || newCapacity <= locked.walkInPlaces)) {
        return { heldForWalkIns: locked.walkInPlaces };
      }
      // Only lowering the capacity is checked against the places taken: an
      // audited capacity override at the door can leave more people confirmed
      // than the capacity, and that must not block editing anything else.
      const lowered = newCapacity != null && (locked.capacity == null || newCapacity < locked.capacity);
      if (lowered) {
        // TEAM events count units (docs/TEAMS.md); INDIVIDUAL events keep the
        // confirmed-RSVP count.
        const confirmed = await countConfirmedForCapacity(tx, event.id, locked.registrationMode);
        if (confirmed > newCapacity) return locked.registrationMode === RegistrationMode.TEAM ? ("capacityUnits" as const) : ("capacity" as const);
      }
      if (teamSettings) {
        if (teamSettings.registrationMode !== locked.registrationMode && (await tx.rSVP.count({ where: { eventId: event.id } })) > 0) {
          return "mode" as const;
        }
        // Walk-ins outside a group are individual only (docs/FEATURES.md, "On-the-spot registration").
        if (teamSettings.registrationMode === RegistrationMode.TEAM && locked.entryMode !== EventEntryMode.REGISTRATION_ONLY) return "walkInTeam" as const;
        if (teamSettings.registrationMode === RegistrationMode.TEAM && teamSettings.teamMaxSize != null) {
          const largest = await tx.rSVP.groupBy({
            by: ["teamId"],
            where: { eventId: event.id, teamId: { not: null } },
            _count: { _all: true },
            orderBy: { _count: { teamId: "desc" } },
            take: 1,
          });
          if ((largest[0]?._count._all ?? 0) > teamSettings.teamMaxSize) return "teamSize" as const;
        }
      }
      await tx.event.update({
        where: { id: event.id },
        data: {
          title: data.title,
          description,
          tags: data.tags ?? [],
          showRegistrationCount: data.showRegistrationCount ?? true,
          coverImageUrl: data.coverImageUrl || null,
          startDateTime: startDateTime,
          endDateTime: endDateTime,
          timezone: data.timezone,
          location: data.location ?? "",
          mapLinkUrl: data.mapLinkUrl || null,
          // Venue coordinates (docs/WALLET_PASSES.md): omitted leaves them; an online event has none.
          ...(data.isOnline
            ? { latitude: null, longitude: null }
            : data.latitude !== undefined || data.longitude !== undefined
              ? { latitude: data.latitude ?? null, longitude: data.longitude ?? null }
              : {}),
          isOnline: data.isOnline ?? false,
          capacity: data.capacity ?? null,
          status: data.status,
          privacyType: data.privacyType,
          listedPublicly: data.privacyType === EventPrivacyType.APPROVAL_REQUIRED && data.listedPublicly,
          registrationClosesAt: data.registrationClosesAt ?? null,
          registrationLeadMinutes: data.registrationLeadMinutes ?? null,
          // Omitted team settings (older forms) leave the stored ones untouched.
          ...(teamSettings ?? {}),
          // Children (docs/FEATURES.md): individual registration only; omitted leaves them untouched.
          ...(data.allowChildren !== undefined
            ? { allowChildren: data.allowChildren && (teamSettings?.registrationMode ?? locked.registrationMode) !== RegistrationMode.TEAM }
            : {}),
          ...(data.maxChildrenPerRegistration !== undefined ? { maxChildrenPerRegistration: data.maxChildrenPerRegistration } : {}),
          // An event that no longer spans several days, with nobody checked in by day, stops per-day check-in.
          ...(dayCheckIns.turnOff ? { dailyCheckIn: false } : {}),
          // The form's explicit cutoff wins over a mobile "close sign-ups".
          registrationManuallyClosedAt: null,
          registrationCutoffBeforeManualClose: null,
          registrationLeadBeforeManualClose: null,
        },
      });
      await tx.eventPage.upsert({
        where: { eventId: event.id },
        create: {
          eventId: event.id,
          isPublished: data.status === EventStatus.PUBLISHED,
          tagline: data.pageTagline ?? "",
          logoUrl: data.pageLogoUrl || null,
          aboutHtml: aboutHtml ?? "",
        },
        update: {
          isPublished: data.status === EventStatus.PUBLISHED,
          ...(data.pageTagline !== undefined
            ? { tagline: data.pageTagline }
            : {}),
          ...(data.pageLogoUrl !== undefined
            ? { logoUrl: data.pageLogoUrl || null }
            : {}),
          ...(data.pageAboutHtml !== undefined
            ? { aboutHtml }
            : {}),
        },
      });
      // Guests' push devices hear about a cancellation or a new date, time or
      // place of a live event (docs/PUSH_NOTIFICATIONS.md), in this transaction.
      const change = eventChangeFor(locked, { status: data.status, startDateTime, endDateTime, location: data.location ?? "", isOnline: data.isOnline ?? false });
      if (change) await queueEventChangedPush(tx, event.id, change);
      return { previousStatus: locked.status };
    });
    if (saved === "missing") return { ok: false, error: "Event not found." };
    if (saved === "notDraft") return { ok: false, error: API_DRAFT_ONLY_EDIT, code: "DRAFT_ONLY" };
    if (saved === "visibility") return { ok: false, error: "You do not have permission to change visibility." };
    if (saved === "audience") return { ok: false, error: LIVE_AUDIENCE_ERROR };
    if (saved === "capacity")
      return {
        ok: false,
        error:
          "Capacity cannot be lower than the current confirmed attendance.",
      };
    if (typeof saved === "object" && "heldForWalkIns" in saved)
      return {
        ok: false,
        error: `This event holds ${saved.heldForWalkIns} ${saved.heldForWalkIns === 1 ? "place" : "places"} for walk-ins, so its capacity must be more than ${saved.heldForWalkIns}. Lower the places held for walk-ins in Check-in settings first.`,
      };
    if (saved === "capacityUnits")
      return {
        ok: false,
        error: "Capacity cannot be lower than the number of teams and solo registrants who already have a place.",
      };
    if (saved === "walkInTeam")
      return {
        ok: false,
        error: "This event takes walk-ins, which work with individual registration only. Set Check-in → Entry to Registration only before turning on team registration.",
      };
    if (saved === "mode")
      return {
        ok: false,
        error: "Team registration can't be turned on or off once people have registered.",
      };
    if (saved === "checkInDays")
      return {
        ok: false,
        error: "People have already checked in on days this change would remove. Undo those check-ins or keep the event's days.",
      };
    if (saved === "grouped")
      return {
        ok: false,
        error: "This event is part of an event group, so it must stay an individual, public or link-only event. Remove it from the group first.",
      };
    if (saved === "teamSize")
      return {
        ok: false,
        error: "Maximum team size cannot be lower than the largest current team.",
      };

    await recordAuditEvent({
      action: "EVENT_UPDATED",
      ...actorAuditFields(actor),
      organisationId: org.id,
      targetType: "Event",
      targetId: event.id,
      metadata: { status: data.status },
    });

    if (data.status !== saved.previousStatus && (data.status === EventStatus.PUBLISHED || data.status === EventStatus.CANCELLED)) {
      emitWebhookEvent({ type: data.status === EventStatus.PUBLISHED ? "event.published" : "event.cancelled", eventId: event.id, previousStatus: saved.previousStatus });
    }
    // Replaced or removed images stop being served (lib/uploadCleanup.ts).
    await releaseUploads([event.coverImageUrl, previousPageLogoUrl], [data.coverImageUrl || null, data.pageLogoUrl || null]);
    revalidateEventPaths(org.slug, event.slug, event.id);
    return { ok: true };
  } catch {
    console.error("[event] update failed");
    return { ok: false, error: "Could not update event." };
  }
}

export async function publishEventForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<PublishEventResult>> {
  return forSignedInUser(actorUserId, (actor) => publishEventForActor(actor, input));
}

/**
 * Publish an event: `Event.status` and `EventPage.isPublished` together in
 * one transaction (docs/SECURITY.md). A user needs `events.publish`; a
 * machine API client needs the events:publish scope. Emailing followers
 * (`notifyFollowers`) is a person's choice under `followers.email`, so an API
 * client asking for it is refused before anything changes.
 */
export async function publishEventForActor(actor: CoreActor, input: unknown): Promise<ActionResult<PublishEventResult>> {
  const scopeRefusal = missingScope(actor, "events:publish");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "action"))
    return { ok: false, error: "Too many updates. Please try again later." };
  const parsed = publishEventSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid publish request." };
  if (parsed.data.notifyFollowers && actor.kind !== "user") return { ok: false, error: API_NO_FOLLOWER_EMAIL };

  const org = await resolveActorOrganisation(actor, parsed.data.organisationSlug);
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = actor.kind === "user" ? await getMembership(actor.userId, org.id) : null;
  if (!(await actorMayAct(actor, org.id, "events:publish", async () => canPublishEvents(membership)))) {
    return { ok: false, error: "You do not have permission to publish events." };
  }

  const event = await prisma.event.findUnique({
    where: {
      organisationId_slug: {
        organisationId: org.id,
        slug: parsed.data.eventSlug,
      },
    },
  });
  if (!event) return { ok: false, error: "Event not found." };

  // Website visibility follows the event's published status, as in the event
  // form; without the release a published event's public page stays 404.
  // The status change is conditional, so when two organisers publish the same
  // draft at once only the call that changed it emits `event.published` and
  // writes the audit row; the other still (re)releases the page.
  const previousStatus = await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<Array<{ status: EventStatus }>>`SELECT "status" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
    if (!locked) return null;
    if (locked.status !== EventStatus.PUBLISHED) {
      await tx.event.update({ where: { id: event.id }, data: { status: EventStatus.PUBLISHED } });
    }
    await tx.eventPage.upsert({
      where: { eventId: event.id },
      create: { eventId: event.id, isPublished: true },
      update: { isPublished: true },
    });
    return locked.status;
  });
  if (previousStatus === null) return { ok: false, error: "Event not found." };

  if (previousStatus !== EventStatus.PUBLISHED) {
    emitWebhookEvent({ type: "event.published", eventId: event.id, previousStatus });
    await recordAuditEvent({
      action: "EVENT_PUBLISHED",
      ...actorAuditFields(actor),
      organisationId: org.id,
      targetType: "Event",
      targetId: event.id,
    });
  }

  revalidateEventPaths(org.slug, event.slug, event.id);

  // The event is live now; telling followers is a separate step that may be
  // refused (no followers, not listed, no permission) without undoing it.
  if (parsed.data.notifyFollowers && actor.kind === "user") {
    const announced = await announceEventToFollowersForUser(actor.userId, { organisationSlug: org.slug, eventId: event.id });
    if (announced.ok) startOutboxWorker();
    return { ok: true, data: announced.ok ? { followersQueued: announced.data?.queued ?? 0 } : { followersError: announced.error } };
  }
  return { ok: true };
}
