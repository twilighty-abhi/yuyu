import "server-only";

import { ContentVisibility, EventPermission, EventStatus, Prisma, RegistrationFieldType, RsvpStatus, SpeakerRevisionStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { canAccessEvent } from "@/lib/eventAccess";
import { eventWebsiteContextForUser, revalidateEventWebsitePaths } from "@/lib/core/eventProgramme";
import { issueSpeakerTicket, lockSpeaker } from "@/lib/core/speakerTickets";
import { z } from "@/lib/zod";
import { fieldSettingsSchema, fieldTypeMeta, generateFieldKey, resolveShowIfRule, settingsForType, type FieldSettings } from "@/lib/registrationFields";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { loadSpeakerShareCard } from "@/lib/shareKitData";
import { shareKitEmailRecipient } from "@/lib/shareKits";
import {
  SPEAKER_QUESTIONS_MAX,
  reviewSpeakerRevisionSchema,
  setSpeakerEmailSchema,
  slidesVisibilitySchema,
  speakerEventTarget,
  speakerPortalOpen,
  speakerPortalSettingsSchema,
  speakerTargetSchema,
} from "@/lib/speakerPortal";
import { enqueueSpeakerPortalInvite, enqueueSpeakerShareKit } from "@/lib/speakerPortalOutbox";
import { generateSpeakerPortalToken } from "@/lib/speakerPortalToken";
import { downloadPrivateFile, isPrivateSpeakerSlidesKey } from "@/lib/storage";
import { rsvpWebhookSnapshot, rsvpWebhookSnapshotSelect } from "@/lib/teamUnits";
import { releaseUploads } from "@/lib/uploadCleanup";
import { emitWebhookEvent } from "@/lib/webhooks/emit";

/*
 * The organiser side of the speaker portal (docs/SPEAKER_PORTAL.md; roadmap
 * 4.5): speakers' private addresses and portal links, approving profile
 * changes, the event's settings and private questions, slides on session
 * pages, speaker tickets and emailing share kits. Every function resolves the
 * event inside the organisation named by the slug and needs MANAGE_SPEAKERS
 * (organisation owners and admins, and custom roles with `events.manage`,
 * hold it through their role), so an organiser of another organisation, a
 * member without the grant and any other co-organiser grant get the same
 * refusal. Records are always matched through the resolved event, never by
 * id alone.
 *
 * Portal tokens are generated here and leave only in the queued invitation
 * email; audit metadata holds ids, flags and counts, never a token, an
 * address, an answer or a note.
 */

const NO_PERMISSION = "You do not have permission to manage speakers for this event.";
const NOT_FOUND = "That speaker is no longer on this event.";

function fail<T = void>(error: string): ActionResult<T> {
  return { ok: false, error };
}

type SpeakerContext = NonNullable<Awaited<ReturnType<typeof eventWebsiteContextForUser>>>;

async function speakerContext(userId: string | null, input: { organisationSlug: string; eventId: string }): Promise<SpeakerContext | null> {
  return eventWebsiteContextForUser(userId, input, EventPermission.MANAGE_SPEAKERS);
}

function revalidateDashboard(c: SpeakerContext) {
  revalidatePath(`/dashboard/${c.org.slug}/event/${c.event.id}`);
}

async function speakerInEvent(eventId: string, speakerId: string) {
  return prisma.eventSpeaker.findFirst({ where: { id: speakerId, eventId }, select: { id: true, name: true, email: true, invitedAt: true } });
}

/* ---------- Address and portal link ---------- */

/**
 * Set or clear a speaker's private address. A new address retires the
 * portal link (it was sent to the old one) and shows the speaker as not
 * invited. Refused while the speaker holds a ticket, which went to the old
 * address: remove the ticket first.
 */
export async function setSpeakerEmailForUser(userId: string | null, input: unknown): Promise<ActionResult<{ changed: boolean }>> {
  const parsed = setSpeakerEmailSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues.some((issue) => issue.path[0] === "email") ? "Enter a valid email address." : "Invalid speaker.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const speaker = await speakerInEvent(c.event.id, parsed.data.speakerId);
  if (!speaker) return fail(NOT_FOUND);
  const email = parsed.data.email || null;
  const outcome = await prisma.$transaction(async (tx) => {
    await lockSpeaker(tx, speaker.id);
    const current = await tx.eventSpeaker.findFirst({ where: { id: speaker.id, eventId: c.event.id }, select: { email: true } });
    if (!current) return { ok: false as const, error: NOT_FOUND };
    if (current.email === email) return { ok: true as const, changed: false };
    const ticket = await tx.rSVP.count({ where: { speakerId: speaker.id } });
    if (ticket > 0) return { ok: false as const, error: "This speaker has a ticket sent to their current address. Remove the ticket first, then change the address." };
    await tx.eventSpeaker.updateMany({ where: { id: speaker.id, eventId: c.event.id }, data: { email, portalTokenHash: null, invitedAt: null, lastOpenedAt: null } });
    await recordAuditEvent({ action: "SPEAKER_EMAIL_SET", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeaker", targetId: speaker.id, metadata: { cleared: email === null }, client: tx });
    return { ok: true as const, changed: true };
  });
  if (!outcome.ok) return fail(outcome.error);
  revalidateDashboard(c);
  return { ok: true, data: { changed: outcome.changed } };
}

/**
 * Email a speaker their portal link. Every invitation makes a new link and
 * retires the previous one, so "send a new link" is the same action. The
 * raw token is put only in the queued email.
 */
export async function inviteSpeakerForUser(userId: string | null, input: unknown, now: Date = new Date()): Promise<ActionResult<{ reissued: boolean }>> {
  const parsed = speakerTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid speaker.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  if (await isActionRateLimited("invite", c.session.user.id)) return fail("Too many invitations. Please try again later.");
  const speaker = await prisma.eventSpeaker.findFirst({ where: { id: parsed.data.speakerId, eventId: c.event.id }, select: { id: true, email: true, invitedAt: true, event: { select: { endDateTime: true } } } });
  if (!speaker) return fail(NOT_FOUND);
  if (!speaker.email) return fail("Add the speaker's email address first.");
  if (!speakerPortalOpen(speaker.event.endDateTime, now)) return fail("The speaker portal has closed for this event.");
  const token = generateSpeakerPortalToken();
  const reissued = speaker.invitedAt !== null;
  const email = speaker.email;
  const queued = await prisma.$transaction(async (tx) => {
    await lockSpeaker(tx, speaker.id);
    // The address the link goes to must be the one the speaker has now.
    const updated = await tx.eventSpeaker.updateMany({ where: { id: speaker.id, eventId: c.event.id, email }, data: { portalTokenHash: token.hash, invitedAt: now } });
    if (updated.count !== 1) return false;
    await enqueueSpeakerPortalInvite(tx, c.org.id, { to: email, speakerId: speaker.id, token: token.raw });
    await recordAuditEvent({ action: "SPEAKER_PORTAL_INVITED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeaker", targetId: speaker.id, metadata: { reissued }, client: tx });
    return true;
  });
  if (!queued) return fail("The speaker's address changed. Reload the page and try again.");
  revalidateDashboard(c);
  return { ok: true, data: { reissued } };
}

/** Turn a speaker's portal link (and Account → Speaking) off at once. A new invitation turns it back on with a new link. */
export async function revokeSpeakerAccessForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = speakerTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid speaker.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const speaker = await speakerInEvent(c.event.id, parsed.data.speakerId);
  if (!speaker) return fail(NOT_FOUND);
  await prisma.$transaction(async (tx) => {
    await tx.eventSpeaker.updateMany({ where: { id: speaker.id, eventId: c.event.id }, data: { portalTokenHash: null } });
    await recordAuditEvent({ action: "SPEAKER_PORTAL_ACCESS_TURNED_OFF", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeaker", targetId: speaker.id, client: tx });
  });
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Settings ---------- */

/**
 * Whether speakers' profile changes go live at once or wait for review, and
 * whether a speaker who confirms a session gets a ticket. A missing page
 * row is created released exactly when the event is published, as
 * `publishEvent` does, so the publication switch stays consistent.
 */
export async function saveSpeakerPortalSettingsForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = speakerPortalSettingsSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid settings.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const data = { speakerEditsLive: parsed.data.editsLive, speakerTickets: parsed.data.tickets };
  await prisma.$transaction(async (tx) => {
    const updated = await tx.eventPage.updateMany({ where: { eventId: c.event.id }, data });
    if (updated.count === 0) await tx.eventPage.create({ data: { eventId: c.event.id, isPublished: c.event.status === EventStatus.PUBLISHED, ...data } });
    await recordAuditEvent({ action: "SPEAKER_PORTAL_SETTINGS_SAVED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "Event", targetId: c.event.id, metadata: { editsLive: data.speakerEditsLive, tickets: data.speakerTickets }, client: tx });
  });
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Profile changes ---------- */

/**
 * Approve or decline a speaker's pending profile change. The status changes
 * only from PENDING (a compare-and-set) under the speaker row lock the
 * portal's submit takes, so two organisers reviewing at once apply it once,
 * and a change the speaker replaced meanwhile (a new row) is never applied
 * unseen. Approval copies the profile, and the photo when a new one was
 * sent, onto the public speaker; the slug stays, so links keep working.
 */
export async function reviewSpeakerRevisionForUser(userId: string | null, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const parsed = reviewSpeakerRevisionSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid review.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const approve = parsed.data.decision === "approve";
  const outcome = await prisma.$transaction(async (tx) => {
    const target = await tx.eventSpeakerRevision.findFirst({ where: { id: parsed.data.revisionId, speaker: { eventId: c.event.id } }, select: { speakerId: true } });
    if (!target) return null;
    await lockSpeaker(tx, target.speakerId);
    const revision = await tx.eventSpeakerRevision.findFirst({
      where: { id: parsed.data.revisionId, status: SpeakerRevisionStatus.PENDING, speaker: { eventId: c.event.id } },
      select: { id: true, speakerId: true, name: true, headline: true, organisation: true, bioHtml: true, photoUrl: true, websiteUrl: true, linkedinUrl: true, xUrl: true, speaker: { select: { photoUrl: true } } },
    });
    if (!revision) return null;
    const claimed = await tx.eventSpeakerRevision.updateMany({
      where: { id: revision.id, status: SpeakerRevisionStatus.PENDING },
      // The photo moves to the speaker (approved) or is discarded (declined);
      // either way the revision stops holding it.
      data: { status: approve ? SpeakerRevisionStatus.APPROVED : SpeakerRevisionStatus.REJECTED, reviewedAt: now, reviewedByUserId: c.session.user.id, reviewNote: parsed.data.note, photoUrl: null },
    });
    if (claimed.count !== 1) return null;
    if (approve) {
      await tx.eventSpeaker.updateMany({
        where: { id: revision.speakerId, eventId: c.event.id },
        data: {
          name: revision.name,
          headline: revision.headline,
          organisation: revision.organisation,
          bioHtml: revision.bioHtml,
          websiteUrl: revision.websiteUrl,
          linkedinUrl: revision.linkedinUrl,
          xUrl: revision.xUrl,
          ...(revision.photoUrl ? { photoUrl: revision.photoUrl } : {}),
        },
      });
    }
    await recordAuditEvent({
      action: approve ? "SPEAKER_PROFILE_CHANGE_APPROVED" : "SPEAKER_PROFILE_CHANGE_DECLINED",
      actorUserId: c.session.user.id,
      organisationId: c.org.id,
      targetType: "EventSpeaker",
      targetId: revision.speakerId,
      metadata: { newPhoto: Boolean(revision.photoUrl) },
      client: tx,
    });
    return revision;
  });
  if (!outcome) return fail("This change was already reviewed or replaced by a newer one.");
  if (approve && outcome.photoUrl) await releaseUploads([outcome.speaker.photoUrl], [outcome.photoUrl]);
  if (!approve) await releaseUploads([outcome.photoUrl]);
  if (approve) revalidateEventWebsitePaths(c.org.slug, c.event);
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Slides ---------- */

/** Show a speaker's slides on the session page, or hide them. Only organisers choose. */
export async function setSlidesVisibilityForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = slidesVisibilitySchema.safeParse(input);
  if (!parsed.success) return fail("Invalid slides.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const resource = await prisma.eventResource.findFirst({ where: { id: parsed.data.resourceId, speakerId: { not: null }, session: { eventId: c.event.id } }, select: { id: true, speakerId: true } });
  if (!resource) return fail("Those slides are no longer on this event.");
  await prisma.$transaction(async (tx) => {
    await tx.eventResource.updateMany({ where: { id: resource.id, session: { eventId: c.event.id } }, data: { visibility: parsed.data.visible ? ContentVisibility.PUBLISHED : ContentVisibility.DRAFT } });
    await recordAuditEvent({ action: "SPEAKER_SLIDES_VISIBILITY_SET", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeaker", targetId: resource.speakerId ?? undefined, metadata: { visible: parsed.data.visible }, client: tx });
  });
  revalidatePath("/[orgSlug]/[eventSlug]/sessions/[sessionSlug]", "page");
  revalidateDashboard(c);
  return { ok: true };
}

export type SpeakerSlidesDownload = { body: Uint8Array; contentType: string; fileName: string };

/**
 * A speaker's slides for the organiser's download route: only for someone
 * holding MANAGE_SPEAKERS on the event that owns the session. Null for
 * everything else, so the route answers every refusal the same way.
 */
export async function loadSpeakerSlidesForUser(userId: string | null, eventId: string, resourceId: string): Promise<SpeakerSlidesDownload | null> {
  if (!userId || !eventId || eventId.length > 64 || !resourceId || resourceId.length > 64) return null;
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, organisationId: true } });
  if (!event) return null;
  if (!(await canAccessEvent({ userId, organisationId: event.organisationId, eventId: event.id, permission: EventPermission.MANAGE_SPEAKERS }))) return null;
  const resource = await prisma.eventResource.findFirst({
    where: { id: resourceId, speakerId: { not: null }, session: { eventId: event.id }, speaker: { eventId: event.id } },
    select: { assetKey: true, fileName: true },
  });
  if (!resource?.assetKey || !resource.fileName) return null;
  if (!isPrivateSpeakerSlidesKey(resource.assetKey) || !resource.assetKey.startsWith(`organisations/${event.organisationId}/speaker-slides/`)) return null;
  const file = await downloadPrivateFile(resource.assetKey);
  return file ? { ...file, fileName: resource.fileName } : null;
}

/* ---------- Tickets ---------- */

/**
 * Send a speaker their ticket now (organiser-pressed), whether or not they
 * confirmed a session in the portal, while the event has not ended or been
 * cancelled. A speaker has at most one.
 */
export async function giveSpeakerTicketForUser(userId: string | null, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const parsed = speakerTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid speaker.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const speaker = await speakerInEvent(c.event.id, parsed.data.speakerId);
  if (!speaker) return fail(NOT_FOUND);
  if (await isActionRateLimited("invite", c.session.user.id)) return fail("Too many emails. Please try again later.");
  const outcome = await prisma.$transaction(async (tx) => {
    await lockSpeaker(tx, speaker.id);
    return issueSpeakerTicket(tx, { speakerId: speaker.id, organisationId: c.org.id, actorUserId: c.session.user.id, now });
  });
  if (outcome.kind === "no_email") return fail("Add the speaker's email address first.");
  if (outcome.kind === "closed") return fail("This event has ended or was cancelled, so speaker tickets can no longer be sent.");
  if (outcome.kind === "exists") return fail("This speaker already has a ticket.");
  emitWebhookEvent({ type: "registration.created", rsvpId: outcome.snapshot.id });
  revalidateDashboard(c);
  return { ok: true };
}

/** Remove a speaker's ticket (and any check-in), at any time. */
export async function removeSpeakerTicketForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = speakerTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid speaker.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const speaker = await speakerInEvent(c.event.id, parsed.data.speakerId);
  if (!speaker) return fail(NOT_FOUND);
  const removed = await prisma.$transaction(async (tx) => {
    await lockSpeaker(tx, speaker.id);
    const ticket = await tx.rSVP.findFirst({ where: { speakerId: speaker.id, eventId: c.event.id }, select: rsvpWebhookSnapshotSelect });
    if (!ticket) return null;
    await setRsvpChangeReason(tx, "organiser-remove");
    const deleted = await tx.rSVP.deleteMany({ where: { id: ticket.id, speakerId: speaker.id, eventId: c.event.id } });
    if (deleted.count !== 1) return null;
    await recordAuditEvent({ action: "SPEAKER_TICKET_REMOVED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeaker", targetId: speaker.id, metadata: { checkedIn: ticket.checkedInAt !== null }, client: tx });
    return ticket;
  });
  if (!removed) return fail("This speaker has no ticket.");
  emitWebhookEvent({ type: "registration.status_changed", rsvpId: removed.id, status: "CANCELLED", previousStatus: RsvpStatus.CONFIRMED, snapshot: rsvpWebhookSnapshot(removed) });
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Share kit ---------- */

/**
 * Email the speaker's share kit to their private address (organiser-pressed,
 * never automatic). Only when the kit can be served: the speaker is
 * published and the event's kits are on (lib/shareKitData.ts).
 */
export async function emailSpeakerShareKitForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = speakerTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid speaker.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const speaker = await speakerInEvent(c.event.id, parsed.data.speakerId);
  if (!speaker) return fail(NOT_FOUND);
  const to = shareKitEmailRecipient({ kind: "speaker", id: speaker.id, email: speaker.email });
  if (!to) return fail("Add the speaker's email address first.");
  if (await isActionRateLimited("invite", c.session.user.id)) return fail("Too many emails. Please try again later.");
  const card = await loadSpeakerShareCard(speaker.id);
  if (!card || card.eventId !== c.event.id) return fail("This speaker's share kit is not available: publish the speaker and turn on share kits for the event first.");
  await prisma.$transaction(async (tx) => {
    await enqueueSpeakerShareKit(tx, c.org.id, { to, speakerId: speaker.id });
    await recordAuditEvent({ action: "SPEAKER_SHARE_KIT_EMAILED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeaker", targetId: speaker.id, client: tx });
  });
  return { ok: true };
}

/* ---------- Private questions (the registration question builder) ---------- */

const NEEDS_OPTIONS: readonly RegistrationFieldType[] = [RegistrationFieldType.SELECT, RegistrationFieldType.MULTI_SELECT, RegistrationFieldType.RADIO];
const questionId = z.string().trim().min(1).max(64);

const questionInput = speakerEventTarget
  .extend({
    fieldId: questionId.optional(),
    key: z.string().trim().max(64).regex(/^[a-zA-Z0-9_]*$/, "Use letters, numbers, and underscores only").optional(),
    label: z.string().trim().min(1, "Write the question").max(200),
    helpText: z.string().trim().max(300, "Keep the help text under 300 characters").optional().default(""),
    placeholder: z.string().trim().max(120, "Keep the example under 120 characters").optional().default(""),
    settings: fieldSettingsSchema.optional().default({}),
    type: z.nativeEnum(RegistrationFieldType),
    required: z.preprocess((value) => value === true || value === "true" || value === "on", z.boolean()),
    options: z.array(z.string().trim().min(1).max(200)).max(100).transform((items) => [...new Set(items)]).optional().default([]),
  })
  .strict();

class QuestionRefusal extends Error {}

async function lockEvent(tx: Prisma.TransactionClient, eventId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
}

/** Add or change one private speaker question. The key stays fixed so answers keep their question. */
export async function saveSpeakerQuestionForUser(userId: string | null, input: unknown): Promise<ActionResult<{ fieldId: string }>> {
  const parsed = questionInput.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) (fieldErrors[String(issue.path[0] ?? "form")] ??= []).push(issue.message);
    return { ok: false, error: "Invalid input.", fieldErrors };
  }
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const { fieldId, label, type, required, helpText, placeholder } = parsed.data;
  const needsOptions = NEEDS_OPTIONS.includes(type);
  if (needsOptions && parsed.data.options.length === 0) return fail("Add at least one choice.");
  const settings: FieldSettings = settingsForType(type, parsed.data.settings);
  try {
    const savedId = await prisma.$transaction(async (tx) => {
      await lockEvent(tx, c.event.id);
      const siblings = await tx.eventSpeakerQuestion.findMany({ where: { eventId: c.event.id }, select: { id: true, key: true, type: true, options: true, sortOrder: true } });
      if (fieldId && !siblings.some((field) => field.id === fieldId)) throw new QuestionRefusal("Question not found.");
      if (!fieldId && siblings.length >= SPEAKER_QUESTIONS_MAX) throw new QuestionRefusal(`You can ask speakers up to ${SPEAKER_QUESTIONS_MAX} questions.`);
      if (settings.showIf) {
        const rule = resolveShowIfRule(settings.showIf, siblings, fieldId);
        if (!rule.ok) throw new QuestionRefusal(rule.error);
        settings.showIf = rule.showIf;
      }
      const data = { label, type, required, options: needsOptions ? parsed.data.options : [], helpText, placeholder: fieldTypeMeta(type).isText ? placeholder : "", settings };
      if (fieldId) {
        await tx.eventSpeakerQuestion.update({ where: { id: fieldId }, data });
        return fieldId;
      }
      const sortOrder = Math.max(0, ...siblings.map((field) => field.sortOrder)) + 1;
      const requested = parsed.data.key?.trim();
      const taken = siblings.map((field) => field.key);
      const key = requested && !taken.includes(requested) ? requested : generateFieldKey(label, taken);
      const created = await tx.eventSpeakerQuestion.create({ data: { eventId: c.event.id, key, sortOrder, ...data }, select: { id: true } });
      return created.id;
    });
    await recordAuditEvent({ action: "SPEAKER_QUESTION_SAVED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeakerQuestion", targetId: savedId, metadata: { created: !fieldId } });
    revalidateDashboard(c);
    return { ok: true, data: { fieldId: savedId } };
  } catch (error) {
    if (error instanceof QuestionRefusal) return fail(error.message);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return fail("That question already exists. Try again.");
    throw error;
  }
}

const questionTarget = speakerEventTarget.extend({ fieldId: questionId }).strict();

/** Remove a question and every speaker's answer to it (under the event row lock the answer saves take). */
export async function deleteSpeakerQuestionForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = questionTarget.safeParse(input);
  if (!parsed.success) return fail("Invalid request.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const deleted = await prisma.$transaction(async (tx) => {
    await lockEvent(tx, c.event.id);
    return tx.eventSpeakerQuestion.deleteMany({ where: { id: parsed.data.fieldId, eventId: c.event.id } });
  });
  if (deleted.count !== 1) return fail("Question not found.");
  await recordAuditEvent({ action: "SPEAKER_QUESTION_DELETED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSpeakerQuestion", targetId: parsed.data.fieldId });
  revalidateDashboard(c);
  return { ok: true };
}

const reorderInput = speakerEventTarget
  .extend({ ids: z.array(questionId).min(1).max(200).refine((ids) => new Set(ids).size === ids.length, "Each item once.") })
  .strict();

export async function reorderSpeakerQuestionsForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = reorderInput.safeParse(input);
  if (!parsed.success) return fail("Invalid request.");
  const c = await speakerContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  try {
    await prisma.$transaction(async (tx) => {
      await lockEvent(tx, c.event.id);
      const existing = await tx.eventSpeakerQuestion.findMany({ where: { eventId: c.event.id }, select: { id: true } });
      const known = new Set(existing.map((row) => row.id));
      if (existing.length !== parsed.data.ids.length || parsed.data.ids.some((id) => !known.has(id))) throw new QuestionRefusal("The questions changed. Reload and try again.");
      for (const [index, id] of parsed.data.ids.entries()) await tx.eventSpeakerQuestion.update({ where: { id }, data: { sortOrder: index + 1 } });
    });
  } catch (error) {
    if (error instanceof QuestionRefusal) return fail(error.message);
    throw error;
  }
  revalidateDashboard(c);
  return { ok: true };
}
