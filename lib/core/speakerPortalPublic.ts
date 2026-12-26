import "server-only";

import { ContentVisibility, Prisma, RegistrationFieldType, SpeakerRevisionStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited, isTokenActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { createSafeWebpDerivative } from "@/lib/imageValidation";
import { issueSpeakerTicket, lockSpeaker } from "@/lib/core/speakerTickets";
import { revalidateEventWebsitePaths } from "@/lib/core/eventProgramme";
import { toFieldDefinition } from "@/lib/registrationFields";
import { sanitizeRichText, richTextToPlainText } from "@/lib/richText";
import { validateAndNormalizeAnswers } from "@/lib/rsvpCore";
import { loadSpeakerShareCard } from "@/lib/shareKitData";
import { sharePostText, shareKitImageBase, shareKitLink } from "@/lib/shareKits";
import {
  SLIDES_MAX_BYTES,
  SPEAKER_PHOTO_MAX_BYTES,
  SPEAKER_PORTAL_DAYS_AFTER_EVENT,
  SPEAKER_PORTAL_OPEN_RECORD_MS,
  canConfirmSpeakerSession,
  confirmSpeakerSessionSchema,
  finishSlidesSchema,
  isSpeakerPortalTokenShape,
  looksLikePdf,
  removeSlidesSchema,
  safeSlidesFileName,
  slidesChunkSchema,
  speakerPortalClosesAt,
  speakerPortalOpen,
  speakerProfileComplete,
  speakerProfileSubmissionSchema,
} from "@/lib/speakerPortal";
import { hashSpeakerPortalToken } from "@/lib/speakerPortalToken";
import { downloadPrivateFile, getPublicUrl, uploadFile, uploadPrivateFile } from "@/lib/storage";
import { releaseUploads } from "@/lib/uploadCleanup";
import { takesOnlineRegistration } from "@/lib/walkInRules";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { z } from "@/lib/zod";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";

/*
 * The speaker's side of the portal (docs/SPEAKER_PORTAL.md; roadmap 4.5).
 * Two credentials reach it:
 * - the `/speaker/{token}` link: shape-checked, looked up by its SHA-256
 *   digest, the only credential for a speaker without an account;
 * - Account → Speaking: a signed-in user whose verified address is the
 *   speaker's private address, while the speaker's link is on (turning the
 *   link off turns this off too).
 * Either way the portal must still be open. Everything a speaker sees or
 * changes is reached through their own speaker row, so a credential never
 * reads or writes another speaker, event or organisation. The view holds the
 * speaker's own profile, sessions, slides, answers and share kit: never
 * other speakers, guests, a ticket link or organiser notes beyond the review
 * notes written for this speaker.
 */

const CLOSED = "This speaker portal link no longer works. Ask the organisers for a new one.";

export type SpeakerCredential = { kind: "token"; token: string } | { kind: "account"; userId: string; speakerId: string };

const speakerSelect = {
  id: true,
  name: true,
  email: true,
  headline: true,
  organisation: true,
  bioHtml: true,
  photoUrl: true,
  websiteUrl: true,
  linkedinUrl: true,
  xUrl: true,
  visibility: true,
  lastOpenedAt: true,
  eventId: true,
  event: {
    select: {
      id: true,
      slug: true,
      title: true,
      status: true,
      startDateTime: true,
      endDateTime: true,
      timezone: true,
      organisationId: true,
      organisation: { select: { name: true, slug: true } },
      page: { select: { accentColor: true, speakerEditsLive: true, speakerTickets: true } },
    },
  },
} as const satisfies Prisma.EventSpeakerSelect;

export type PortalSpeaker = Prisma.EventSpeakerGetPayload<{ select: typeof speakerSelect }>;

function credentialShapeOk(credential: SpeakerCredential | null | undefined): credential is SpeakerCredential {
  if (!credential) return false;
  if (credential.kind === "token") return isSpeakerPortalTokenShape(credential.token);
  return typeof credential.userId === "string" && credential.userId.length > 0 && typeof credential.speakerId === "string" && credential.speakerId.length > 0 && credential.speakerId.length <= 64;
}

/** The subject a credential's portal actions are rate limited under (hashed by the limiter). */
function rateSubject(credential: SpeakerCredential): string {
  return credential.kind === "token" ? credential.token : `speaker-account:${credential.userId}`;
}

/** The speaker a credential reaches, while the portal is open; null for anything else. */
export async function speakerForCredential(credential: SpeakerCredential | null | undefined, now: Date): Promise<PortalSpeaker | null> {
  if (!credentialShapeOk(credential)) return null;
  let speaker: PortalSpeaker | null = null;
  if (credential.kind === "token") {
    speaker = await prisma.eventSpeaker.findUnique({ where: { portalTokenHash: hashSpeakerPortalToken(credential.token) }, select: speakerSelect });
  } else {
    const user = await prisma.user.findUnique({ where: { id: credential.userId }, select: { email: true, emailVerified: true } });
    const email = user?.email?.trim().toLowerCase();
    // An unverified address finds nothing: anyone can type an address at sign-up.
    if (!email || !user?.emailVerified) return null;
    speaker = await prisma.eventSpeaker.findFirst({ where: { id: credential.speakerId, email, portalTokenHash: { not: null } }, select: speakerSelect });
  }
  if (!speaker || !speakerPortalOpen(speaker.event.endDateTime, now)) return null;
  return speaker;
}

/* ---------- Account → Speaking ---------- */

export type SpeakingEntry = { speakerId: string; name: string; eventTitle: string; organisationName: string; eventStart: string; eventEnd: string; timezone: string; sessions: number };

/**
 * The programme speakers a signed-in user reaches from Account → Speaking:
 * those whose private address is the user's verified address and whose
 * portal link is on and open. Empty for an unverified address.
 */
export async function listSpeakingForUser(userId: string, now: Date = new Date()): Promise<SpeakingEntry[]> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true } });
  const email = user?.email?.trim().toLowerCase();
  if (!email || !user?.emailVerified) return [];
  const rows = await prisma.eventSpeaker.findMany({
    where: speakingWhere(email, now),
    orderBy: [{ event: { startDateTime: "asc" } }, { id: "asc" }],
    take: 100,
    select: { id: true, name: true, _count: { select: { sessions: true } }, event: { select: { title: true, startDateTime: true, endDateTime: true, timezone: true, organisation: { select: { name: true } } } } },
  });
  return rows
    .filter((row) => speakerPortalOpen(row.event.endDateTime, now))
    .map((row) => ({
      speakerId: row.id,
      name: row.name,
      eventTitle: row.event.title,
      organisationName: row.event.organisation.name,
      eventStart: row.event.startDateTime.toISOString(),
      eventEnd: row.event.endDateTime.toISOString(),
      timezone: row.event.timezone,
      sessions: row._count.sessions,
    }));
}

/** Whether a signed-in user has anything under Account → Speaking (the tab shows only then). */
export async function hasSpeakingForUser(userId: string, now: Date = new Date()): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true } });
  const email = user?.email?.trim().toLowerCase();
  if (!email || !user?.emailVerified) return false;
  return (await prisma.eventSpeaker.findFirst({ where: speakingWhere(email, now), select: { id: true } })) !== null;
}

/** A speaker at this address with the link on, on an event whose portal is still open. */
function speakingWhere(email: string, now: Date): Prisma.EventSpeakerWhereInput {
  return { email, portalTokenHash: { not: null }, event: { endDateTime: { gte: new Date(now.getTime() - SPEAKER_PORTAL_DAYS_AFTER_EVENT * 86_400_000) } } };
}

/* ---------- The portal view ---------- */

export type SpeakerPortalSessionView = {
  id: string;
  title: string;
  start: string;
  end: string;
  track: string;
  published: boolean;
  confirmedAt: string | null;
  slides: { name: string; size: number; visible: boolean } | null;
};

export type SpeakerProfileView = {
  name: string;
  headline: string;
  organisation: string;
  bioHtml: string;
  photoUrl: string | null;
  websiteUrl: string;
  linkedinUrl: string;
  xUrl: string;
};

export type SpeakerPortalView = {
  speakerId: string;
  organisationName: string;
  eventTitle: string;
  eventStart: string;
  eventEnd: string;
  timezone: string;
  accentColor: string | null;
  closesAt: string;
  /** Profile changes go live at once (true) or wait for the organisers (false). */
  editsLive: boolean;
  /** Whether confirming a session sends a ticket (the event's setting). */
  ticketsOnConfirm: boolean;
  canConfirm: boolean;
  published: boolean;
  profileComplete: boolean;
  profile: SpeakerProfileView;
  pending: (SpeakerProfileView & { submittedAt: string }) | null;
  /** The latest decision on an earlier change, while nothing is pending. */
  lastDecision: { status: "APPROVED" | "REJECTED"; note: string; reviewedAt: string } | null;
  sessions: SpeakerPortalSessionView[];
  questions: RegistrationFieldDefinition[];
  answers: Record<string, unknown>;
  /** Whether the speaker has a ticket. The ticket itself is only ever in its email. */
  ticket: { checkedIn: boolean } | null;
  shareKit: { link: string; postText: string; imagePath: string } | null;
};

function profileOf(row: { name: string; headline: string; organisation: string; bioHtml: string; photoUrl: string | null; websiteUrl: string | null; linkedinUrl: string | null; xUrl: string | null }): SpeakerProfileView {
  return { name: row.name, headline: row.headline, organisation: row.organisation, bioHtml: row.bioHtml, photoUrl: row.photoUrl, websiteUrl: row.websiteUrl ?? "", linkedinUrl: row.linkedinUrl ?? "", xUrl: row.xUrl ?? "" };
}

type StoredAnswer = { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null; question: { key: string; type: RegistrationFieldType } };

/** Stored answers as the question form takes them back. */
export function speakerAnswersRecord(rows: readonly StoredAnswer[]): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const row of rows) {
    const key = row.question.key;
    if (row.question.type === RegistrationFieldType.MULTI_SELECT) {
      const list = Array.isArray(record[key]) ? (record[key] as string[]) : [];
      if (row.valueText != null) list.push(row.valueText);
      record[key] = list;
    } else if (row.valueBool != null) record[key] = row.valueBool;
    else if (row.valueNumber != null) record[key] = String(row.valueNumber);
    else if (row.valueDate != null) record[key] = row.valueDate.toISOString().slice(0, 10);
    else if (row.valueText != null) record[key] = row.valueText;
  }
  return record;
}

/**
 * Everything the portal page shows, or null for an unknown, retired or
 * closed credential (the pages answer null with a plain 404). Opening the
 * page records when the speaker last opened it, at most once an hour.
 */
export async function loadSpeakerPortalView(credential: SpeakerCredential, origin: string, now: Date = new Date()): Promise<SpeakerPortalView | null> {
  const speaker = await speakerForCredential(credential, now);
  if (!speaker) return null;
  const event = speaker.event;
  if (!speaker.lastOpenedAt || now.getTime() - speaker.lastOpenedAt.getTime() > SPEAKER_PORTAL_OPEN_RECORD_MS) {
    await prisma.eventSpeaker.updateMany({ where: { id: speaker.id }, data: { lastOpenedAt: now } });
  }
  const [pending, lastReviewed, links, slides, questions, answers, ticket, card, eventEntry] = await Promise.all([
    prisma.eventSpeakerRevision.findFirst({ where: { speakerId: speaker.id, status: SpeakerRevisionStatus.PENDING }, select: { name: true, headline: true, organisation: true, bioHtml: true, photoUrl: true, websiteUrl: true, linkedinUrl: true, xUrl: true, submittedAt: true } }),
    prisma.eventSpeakerRevision.findFirst({ where: { speakerId: speaker.id, status: { not: SpeakerRevisionStatus.PENDING } }, orderBy: { reviewedAt: "desc" }, select: { status: true, reviewNote: true, reviewedAt: true } }),
    prisma.eventSessionSpeaker.findMany({
      where: { speakerId: speaker.id, session: { eventId: event.id } },
      orderBy: [{ session: { startDateTime: "asc" } }, { session: { sortOrder: "asc" } }],
      select: { confirmedAt: true, session: { select: { id: true, title: true, startDateTime: true, endDateTime: true, visibility: true, track: { select: { name: true } } } } },
    }),
    prisma.eventResource.findMany({ where: { speakerId: speaker.id }, select: { eventSessionId: true, fileName: true, fileSize: true, visibility: true } }),
    prisma.eventSpeakerQuestion.findMany({ where: { eventId: event.id }, orderBy: { sortOrder: "asc" }, select: { key: true, label: true, type: true, required: true, options: true, helpText: true, placeholder: true, settings: true } }),
    prisma.eventSpeakerAnswer.findMany({ where: { speakerId: speaker.id }, select: { valueText: true, valueBool: true, valueNumber: true, valueDate: true, question: { select: { key: true, type: true } } } }),
    prisma.rSVP.findFirst({ where: { speakerId: speaker.id }, select: { checkedInAt: true } }),
    loadSpeakerShareCard(speaker.id),
    prisma.event.findUnique({ where: { id: event.id }, select: { eventGroupId: true, entryMode: true } }),
  ]);
  const slidesBySession = new Map(slides.map((row) => [row.eventSessionId, row]));
  let shareKit: SpeakerPortalView["shareKit"] = null;
  if (card && card.eventId === event.id && eventEntry) {
    const link = shareKitLink(origin.replace(/\/$/, ""), card.orgSlug, card.eventSlug, "speaker", speaker.id);
    shareKit = {
      link,
      postText: sharePostText({ kind: "speaker", eventTitle: card.eventTitle, dateLine: card.dateLine, link, sessionTitle: card.sessionTitle ?? null, takesRegistration: takesOnlineRegistration(eventEntry) }),
      imagePath: shareKitImageBase("speaker", speaker.id),
    };
  }
  return {
    speakerId: speaker.id,
    organisationName: event.organisation.name,
    eventTitle: event.title,
    eventStart: event.startDateTime.toISOString(),
    eventEnd: event.endDateTime.toISOString(),
    timezone: event.timezone,
    accentColor: event.page?.accentColor ?? null,
    closesAt: speakerPortalClosesAt(event.endDateTime).toISOString(),
    editsLive: event.page?.speakerEditsLive === true,
    ticketsOnConfirm: event.page?.speakerTickets !== false,
    canConfirm: canConfirmSpeakerSession(event, now),
    published: speaker.visibility === ContentVisibility.PUBLISHED,
    profileComplete: speakerProfileComplete({ name: speaker.name, headline: speaker.headline, bioText: richTextToPlainText(speaker.bioHtml), photoUrl: speaker.photoUrl }),
    profile: profileOf(speaker),
    pending: pending ? { ...profileOf(pending), submittedAt: pending.submittedAt.toISOString() } : null,
    lastDecision:
      !pending && lastReviewed?.reviewedAt && (lastReviewed.status === SpeakerRevisionStatus.APPROVED || lastReviewed.status === SpeakerRevisionStatus.REJECTED)
        ? { status: lastReviewed.status, note: lastReviewed.reviewNote, reviewedAt: lastReviewed.reviewedAt.toISOString() }
        : null,
    sessions: links.map(({ confirmedAt, session }) => {
      const file = slidesBySession.get(session.id);
      return {
        id: session.id,
        title: session.title,
        start: session.startDateTime.toISOString(),
        end: session.endDateTime.toISOString(),
        track: session.track.name,
        published: session.visibility === ContentVisibility.PUBLISHED,
        confirmedAt: confirmedAt?.toISOString() ?? null,
        slides: file?.fileName && file.fileSize ? { name: file.fileName, size: file.fileSize, visible: file.visibility === ContentVisibility.PUBLISHED } : null,
      };
    }),
    questions: questions.map((question) => toFieldDefinition(question)),
    answers: speakerAnswersRecord(answers),
    ticket: ticket ? { checkedIn: ticket.checkedInAt !== null } : null,
    shareKit,
  };
}

function revalidateForOrganisers(speaker: PortalSpeaker) {
  revalidatePath(`/dashboard/${speaker.event.organisation.slug}/event/${speaker.event.id}`);
}

/**
 * Portal uploads (photo and slides chunks) are limited per portal link, or per
 * signed-in person, with only a venue-sized per-address bucket for links:
 * many speakers may upload from one venue or company network, and one slides
 * file is several chunk requests. Other portal changes use the usual action
 * bucket, per address and per credential.
 */
async function portalRateLimited(credential: SpeakerCredential, bucket: "action" | "upload"): Promise<boolean> {
  if (bucket === "action") return isActionRateLimited("action", rateSubject(credential));
  if (credential.kind === "token") return isTokenActionRateLimited("speakerPortalUpload", "speakerPortalUploadIp", credential.token);
  return isUserRateLimited("speakerPortalUpload", credential.userId);
}

async function gate(credential: SpeakerCredential, bucket: "action" | "upload", now: Date): Promise<{ ok: true; speaker: PortalSpeaker } | { ok: false; error: string }> {
  if (!credentialShapeOk(credential)) return { ok: false, error: CLOSED };
  if (await portalRateLimited(credential, bucket)) return { ok: false, error: bucket === "upload" ? "Too many uploads. Please try again shortly." : "Too many changes. Please try again shortly." };
  const speaker = await speakerForCredential(credential, now);
  return speaker ? { ok: true, speaker } : { ok: false, error: CLOSED };
}

/* ---------- Profile ---------- */

function sameProfile(a: SpeakerProfileView, b: SpeakerProfileView): boolean {
  return a.name === b.name && a.headline === b.headline && a.organisation === b.organisation && a.bioHtml === b.bioHtml && a.websiteUrl === b.websiteUrl && a.linkedinUrl === b.linkedinUrl && a.xUrl === b.xUrl;
}

/**
 * The speaker changes their name, headline, organisation, bio (sanitised),
 * links and, optionally, photo (the normal image pipeline). When the event's
 * speaker edits go live at once the public speaker changes now; otherwise
 * the change waits for an organiser as a pending revision, and a newer one
 * replaces it (deleted and re-created under the speaker row lock, so an
 * organiser approving the old one gets "already reviewed or replaced").
 */
export async function submitSpeakerProfile(credential: SpeakerCredential, input: unknown, photo: File | null, now: Date = new Date()): Promise<ActionResult<{ live: boolean }>> {
  const gated = await gate(credential, photo ? "upload" : "action", now);
  if (!gated.ok) return gated;
  const { speaker } = gated;
  const parsed = speakerProfileSubmissionSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = String(issue?.path[0] ?? "");
    if (["websiteUrl", "linkedinUrl", "xUrl"].includes(field)) return { ok: false, error: "Use web addresses starting with https://" };
    if (field === "name") return { ok: false, error: "Enter your name (up to 200 characters)." };
    if (field === "bioHtml") return { ok: false, error: "Shorten your bio." };
    return { ok: false, error: "Shorten the headline or organisation to 200 characters." };
  }
  const next: SpeakerProfileView = {
    name: parsed.data.name,
    headline: parsed.data.headline,
    organisation: parsed.data.organisation,
    bioHtml: sanitizeRichText(parsed.data.bioHtml),
    photoUrl: null,
    websiteUrl: parsed.data.websiteUrl,
    linkedinUrl: parsed.data.linkedinUrl,
    xUrl: parsed.data.xUrl,
  };
  const organisationId = speaker.event.organisationId;
  let photoUrl: string | null = null;
  if (photo && photo.size > 0) {
    if (photo.size > SPEAKER_PHOTO_MAX_BYTES) return { ok: false, error: "Photos must be 5 MB or smaller." };
    const derivative = await createSafeWebpDerivative(photo, { width: 1200, height: 1200, fit: "cover", position: "attention" });
    if ("error" in derivative) return { ok: false, error: derivative.error };
    const key = `organisations/${organisationId}/event-speakers/${crypto.randomUUID()}.webp`;
    try {
      await uploadFile({ key, body: derivative.body, contentType: "image/webp", organisationId });
    } catch {
      return { ok: false, error: "Could not upload the photo. Please try again." };
    }
    photoUrl = getPublicUrl(key);
  }
  if (!photoUrl && sameProfile(next, profileOf(speaker))) return { ok: false, error: "Nothing has changed from your profile on the event page." };
  const data = {
    name: next.name,
    headline: next.headline,
    organisation: next.organisation,
    bioHtml: next.bioHtml,
    websiteUrl: next.websiteUrl || null,
    linkedinUrl: next.linkedinUrl || null,
    xUrl: next.xUrl || null,
  };

  let released: Array<string | null> = [];
  let live = false;
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await lockSpeaker(tx, speaker.id);
      const current = await tx.eventSpeaker.findUnique({ where: { id: speaker.id }, select: { photoUrl: true, event: { select: { page: { select: { speakerEditsLive: true } } } } } });
      if (!current) return null;
      const previous = await tx.eventSpeakerRevision.findFirst({ where: { speakerId: speaker.id, status: SpeakerRevisionStatus.PENDING }, select: { id: true, photoUrl: true } });
      // Delete only while still pending: a review that got in first keeps
      // its decided row (and an approved photo, which is the speaker's now).
      const removed = previous ? (await tx.eventSpeakerRevision.deleteMany({ where: { id: previous.id, status: SpeakerRevisionStatus.PENDING } })).count : 0;
      const isLive = current.event.page?.speakerEditsLive === true;
      if (isLive) {
        // The slug stays as it is, so the speaker's page address never changes under them.
        await tx.eventSpeaker.update({ where: { id: speaker.id }, data: { ...data, ...(photoUrl ? { photoUrl } : {}) } });
      } else {
        await tx.eventSpeakerRevision.create({ data: { speakerId: speaker.id, ...data, photoUrl, submittedAt: now } });
      }
      await recordAuditEvent({
        action: isLive ? "SPEAKER_PROFILE_UPDATED" : "SPEAKER_PROFILE_CHANGE_SUBMITTED",
        organisationId,
        targetType: "EventSpeaker",
        targetId: speaker.id,
        metadata: { newPhoto: Boolean(photoUrl), replacedPending: removed === 1 },
        client: tx,
      });
      return { isLive, replacedPhoto: removed === 1 ? previous?.photoUrl ?? null : null, oldPhoto: isLive && photoUrl ? current.photoUrl : null };
    });
    if (!outcome) {
      await releaseUploads([photoUrl]);
      return { ok: false, error: CLOSED };
    }
    live = outcome.isLive;
    released = [outcome.replacedPhoto, outcome.oldPhoto];
  } catch (error) {
    await releaseUploads([photoUrl]);
    throw error;
  }
  await releaseUploads(released, [photoUrl]);
  if (live) revalidateEventWebsitePaths(speaker.event.organisation.slug, speaker.event);
  revalidateForOrganisers(speaker);
  return { ok: true, data: { live } };
}

/* ---------- Sessions ---------- */

/**
 * The speaker confirms one of their sessions (room and time). When the
 * event gives speakers tickets and the speaker has none, a new confirmation
 * sends one, in the same transaction.
 */
export async function confirmSpeakerSession(credential: SpeakerCredential, input: unknown, now: Date = new Date()): Promise<ActionResult<{ ticketSent: boolean }>> {
  const gated = await gate(credential, "action", now);
  if (!gated.ok) return gated;
  const { speaker } = gated;
  const parsed = confirmSpeakerSessionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That session is no longer yours." };
  const outcome = await prisma.$transaction(async (tx) => {
    await lockSpeaker(tx, speaker.id);
    const link = await tx.eventSessionSpeaker.findFirst({ where: { speakerId: speaker.id, eventSessionId: parsed.data.sessionId, session: { eventId: speaker.eventId } }, select: { confirmedAt: true } });
    if (!link) return { ok: false as const, error: "That session is no longer yours." };
    const event = await tx.event.findUnique({ where: { id: speaker.eventId }, select: { status: true, endDateTime: true, page: { select: { speakerTickets: true } } } });
    if (!event || !canConfirmSpeakerSession(event, now)) return { ok: false as const, error: "This event has ended or was cancelled, so sessions can no longer be confirmed." };
    if (!link.confirmedAt) {
      await tx.eventSessionSpeaker.updateMany({ where: { speakerId: speaker.id, eventSessionId: parsed.data.sessionId, confirmedAt: null }, data: { confirmedAt: now } });
      await recordAuditEvent({ action: "SPEAKER_SESSION_CONFIRMED", organisationId: speaker.event.organisationId, targetType: "EventSpeaker", targetId: speaker.id, metadata: { sessionId: parsed.data.sessionId }, client: tx });
    }
    // Only a new confirmation sends a ticket, so a ticket an organiser
    // removed is not sent again by tapping Confirm on the same session.
    if (link.confirmedAt || event.page?.speakerTickets === false) return { ok: true as const, ticket: null };
    const ticket = await issueSpeakerTicket(tx, { speakerId: speaker.id, organisationId: speaker.event.organisationId, actorUserId: null, now });
    return { ok: true as const, ticket: ticket.kind === "issued" ? ticket.snapshot : null };
  });
  if (!outcome.ok) return outcome;
  if (outcome.ticket) emitWebhookEvent({ type: "registration.created", rsvpId: outcome.ticket.id });
  revalidateForOrganisers(speaker);
  return { ok: true, data: { ticketSent: outcome.ticket !== null } };
}

/* ---------- Private questions ---------- */

const answersSchema = z.record(z.string().max(64), z.unknown());

/**
 * The speaker answers the event's private questions (travel, AV needs,
 * dietary needs). Validated like registration answers; saving replaces the
 * speaker's earlier answers. Takes the Event row in share mode, so a
 * question being changed or removed (which locks it for update) never
 * crosses a save.
 */
export async function saveSpeakerAnswers(credential: SpeakerCredential, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const gated = await gate(credential, "action", now);
  if (!gated.ok) return gated;
  const { speaker } = gated;
  const parsed = answersSchema.safeParse(input);
  if (!parsed.success || Object.keys(parsed.data).length > 200) return { ok: false, error: "Check your answers and try again." };
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${speaker.eventId} FOR SHARE`;
    const fields = await tx.eventSpeakerQuestion.findMany({ where: { eventId: speaker.eventId }, orderBy: { sortOrder: "asc" }, select: { id: true, key: true, label: true, type: true, required: true, options: true, settings: true } });
    if (fields.length === 0) return { ok: false as const, error: "The organisers have no questions for you." };
    const validated = validateAndNormalizeAnswers({ fields, answers: parsed.data });
    if ("error" in validated) return { ok: false as const, error: validated.error };
    await tx.eventSpeakerAnswer.deleteMany({ where: { speakerId: speaker.id } });
    if (validated.rows.length > 0) {
      await tx.eventSpeakerAnswer.createMany({ data: validated.rows.map((row) => ({ speakerId: speaker.id, questionId: row.fieldId, valueText: row.valueText ?? null, valueBool: row.valueBool ?? null, valueNumber: row.valueNumber ?? null, valueDate: row.valueDate ?? null })) });
    }
    await recordAuditEvent({ action: "SPEAKER_ANSWERS_SAVED", organisationId: speaker.event.organisationId, targetType: "EventSpeaker", targetId: speaker.id, metadata: { answered: validated.rows.length }, client: tx });
    return { ok: true as const };
  });
  if (!outcome.ok) return outcome;
  revalidateForOrganisers(speaker);
  return { ok: true };
}

/* ---------- Slides ---------- */

function slidesPrefix(organisationId: string) {
  return `organisations/${organisationId}/speaker-slides/`;
}

async function speakerOnSession(speakerId: string, sessionId: string, eventId: string) {
  return prisma.eventSessionSpeaker.findFirst({ where: { speakerId, eventSessionId: sessionId, session: { eventId } }, select: { eventSessionId: true } });
}

/**
 * One part of a slides upload (at most 4 MB, lib/speakerPortal.ts). Stored
 * privately as `<uploadId>.part<index>`; nothing refers to a part, so an
 * upload that never finishes is swept a day later.
 */
export async function uploadSlidesChunk(credential: SpeakerCredential, input: unknown, chunk: File | null, now: Date = new Date()): Promise<ActionResult> {
  const gated = await gate(credential, "upload", now);
  if (!gated.ok) return gated;
  const { speaker } = gated;
  const parsed = slidesChunkSchema.safeParse(input);
  if (!parsed.success || !chunk || chunk.size === 0) return { ok: false, error: "The upload was interrupted. Please try again." };
  if (chunk.size > 4 * 1024 * 1024) return { ok: false, error: "The upload was interrupted. Please try again." };
  if (!(await speakerOnSession(speaker.id, parsed.data.sessionId, speaker.eventId))) return { ok: false, error: "That session is no longer yours." };
  const bytes = new Uint8Array(await chunk.arrayBuffer());
  if (parsed.data.index === 0 && !looksLikePdf(bytes)) return { ok: false, error: "Slides must be a PDF file." };
  try {
    await uploadPrivateFile({ key: `${slidesPrefix(speaker.event.organisationId)}${parsed.data.uploadId}.part${parsed.data.index}`, body: bytes, contentType: "application/octet-stream", organisationId: speaker.event.organisationId });
  } catch {
    return { ok: false, error: "Could not upload the slides. Please try again." };
  }
  return { ok: true };
}

/**
 * Join an upload's parts into the speaker's slides for one session: a PDF of
 * at most 25 MB, read from its bytes, stored privately and kept as a session
 * resource (one per speaker and session; sending again replaces it). New
 * slides start hidden from the session page until an organiser shows them;
 * replacing visible slides keeps them visible only when the event's speaker
 * edits go live at once.
 */
export async function finishSlidesUpload(credential: SpeakerCredential, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const gated = await gate(credential, "action", now);
  if (!gated.ok) return gated;
  const { speaker } = gated;
  const parsed = finishSlidesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "The upload was interrupted. Please try again." };
  const organisationId = speaker.event.organisationId;
  const partKeys = Array.from({ length: parsed.data.parts }, (_, index) => `${slidesPrefix(organisationId)}${parsed.data.uploadId}.part${index}`);
  if (!(await speakerOnSession(speaker.id, parsed.data.sessionId, speaker.eventId))) {
    await releaseUploads(partKeys);
    return { ok: false, error: "That session is no longer yours." };
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const key of partKeys) {
    const part = await downloadPrivateFile(key);
    if (!part) {
      await releaseUploads(partKeys);
      return { ok: false, error: "The upload was interrupted. Please try again." };
    }
    total += part.body.length;
    if (total > SLIDES_MAX_BYTES) {
      await releaseUploads(partKeys);
      return { ok: false, error: "Slides must be 25 MB or smaller." };
    }
    parts.push(part.body);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  if (!looksLikePdf(bytes)) {
    await releaseUploads(partKeys);
    return { ok: false, error: "Slides must be a PDF file." };
  }
  const fileKey = `${slidesPrefix(organisationId)}${crypto.randomUUID()}`;
  try {
    await uploadPrivateFile({ key: fileKey, body: bytes, contentType: "application/pdf", organisationId });
  } catch {
    await releaseUploads(partKeys);
    return { ok: false, error: "Could not upload the slides. Please try again." };
  }
  const fileName = safeSlidesFileName(parsed.data.fileName);
  let previousKey: string | null = null;
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await lockSpeaker(tx, speaker.id);
      const link = await tx.eventSessionSpeaker.findFirst({ where: { speakerId: speaker.id, eventSessionId: parsed.data.sessionId, session: { eventId: speaker.eventId } }, select: { eventSessionId: true } });
      if (!link) return null;
      const page = await tx.eventPage.findUnique({ where: { eventId: speaker.eventId }, select: { speakerEditsLive: true } });
      const existing = await tx.eventResource.findFirst({ where: { eventSessionId: link.eventSessionId, speakerId: speaker.id }, select: { id: true, assetKey: true, visibility: true } });
      const visibility = existing && page?.speakerEditsLive === true ? existing.visibility : ContentVisibility.DRAFT;
      const data = { title: `Slides: ${speaker.name}`.slice(0, 200), assetKey: fileKey, fileName, fileSize: bytes.length, visibility };
      if (existing) await tx.eventResource.update({ where: { id: existing.id }, data });
      else await tx.eventResource.create({ data: { eventSessionId: link.eventSessionId, speakerId: speaker.id, ...data } });
      await recordAuditEvent({ action: "SPEAKER_SLIDES_UPLOADED", organisationId, targetType: "EventSpeaker", targetId: speaker.id, metadata: { sessionId: link.eventSessionId, replaced: Boolean(existing) }, client: tx });
      return { previous: existing?.assetKey ?? null };
    });
    if (!outcome) {
      await releaseUploads([fileKey, ...partKeys]);
      return { ok: false, error: "That session is no longer yours." };
    }
    previousKey = outcome.previous;
  } catch (error) {
    await releaseUploads([fileKey, ...partKeys]);
    throw error;
  }
  await releaseUploads([previousKey, ...partKeys], [fileKey]);
  revalidatePath("/[orgSlug]/[eventSlug]/sessions/[sessionSlug]", "page");
  revalidateForOrganisers(speaker);
  return { ok: true };
}

/** The speaker removes their slides from one session (and from its page). */
export async function removeSlides(credential: SpeakerCredential, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const gated = await gate(credential, "action", now);
  if (!gated.ok) return gated;
  const { speaker } = gated;
  const parsed = removeSlidesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Those slides are already gone." };
  const removed = await prisma.$transaction(async (tx) => {
    await lockSpeaker(tx, speaker.id);
    const existing = await tx.eventResource.findFirst({ where: { eventSessionId: parsed.data.sessionId, speakerId: speaker.id, session: { eventId: speaker.eventId } }, select: { id: true, assetKey: true } });
    if (!existing) return null;
    await tx.eventResource.delete({ where: { id: existing.id } });
    await recordAuditEvent({ action: "SPEAKER_SLIDES_REMOVED", organisationId: speaker.event.organisationId, targetType: "EventSpeaker", targetId: speaker.id, metadata: { sessionId: parsed.data.sessionId }, client: tx });
    return existing;
  });
  if (!removed) return { ok: false, error: "Those slides are already gone." };
  await releaseUploads([removed.assetKey]);
  revalidatePath("/[orgSlug]/[eventSlug]/sessions/[sessionSlug]", "page");
  revalidateForOrganisers(speaker);
  return { ok: true };
}
