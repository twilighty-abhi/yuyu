import "server-only";

import { SponsorDeliverableStatus, SponsorRevisionStatus, type ContentVisibility, type SponsorTier } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { createSafeWebpDerivative } from "@/lib/imageValidation";
import { loadSponsorShareCard } from "@/lib/shareKitData";
import { sharePostText, shareKitImageBase, shareKitLink } from "@/lib/shareKits";
import {
  SPONSOR_FILE_MAX_BYTES,
  SPONSOR_FILE_TYPES,
  SPONSOR_LOGO_MAX_BYTES,
  SPONSOR_PORTAL_OPEN_RECORD_MS,
  deliverableAppliesTo,
  deliverableState,
  detectSponsorFileKind,
  dueOnKey,
  isSponsorPortalTokenShape,
  safeSponsorFileName,
  sponsorDeliverableSubmissionSchema,
  sponsorPortalClosesAt,
  sponsorPortalOpen,
  sponsorProfileSubmissionSchema,
  type DeliverableState,
} from "@/lib/sponsorPortal";
import { hashSponsorPortalToken } from "@/lib/sponsorPortalToken";
import { getPublicUrl, uploadFile, uploadPrivateFile } from "@/lib/storage";
import { releaseUploads } from "@/lib/uploadCleanup";
import { takesOnlineRegistration } from "@/lib/walkInRules";
import { loadSponsorStaffForPortal, type SponsorStaffPortalView } from "@/lib/sponsorStaffView";
import { loadSponsorLeadsForPortal, type SponsorLeadsPortalView } from "@/lib/sponsorLeadsView";
import { loadSponsorReport } from "@/lib/core/sponsorReport";
import type { SponsorReport } from "@/lib/sponsorReport";

/*
 * The sponsor's side of the portal (`/sponsor/{token}`, docs/SPONSOR_PORTAL.md).
 * The link token is the only credential: it is shape-checked, looked up by
 * its SHA-256 digest, and must belong to a contact whose portal is still open.
 * Everything a contact sees or changes is reached through that contact's own
 * sponsor, so a token never reads or writes another sponsor, event or
 * organisation. The page shows the sponsor's own profile, deliverables and
 * share kit only: never other contacts, other sponsors, guests or organiser
 * notes beyond the review notes written for this sponsor.
 */

const CLOSED = "This sponsor portal link no longer works. Ask the organisers for a new one.";

const contactSelect = {
  id: true,
  name: true,
  email: true,
  lastOpenedAt: true,
  sponsor: {
    select: {
      id: true,
      name: true,
      tier: true,
      logoUrl: true,
      description: true,
      websiteUrl: true,
      visibility: true,
      reportShared: true,
      eventId: true,
      event: {
        select: {
          id: true,
          slug: true,
          title: true,
          startDateTime: true,
          endDateTime: true,
          timezone: true,
          organisationId: true,
          organisation: { select: { name: true, slug: true } },
          page: { select: { accentColor: true } },
        },
      },
    },
  },
} as const;

/** The contact a portal link belongs to, while its portal is open; null for anything else. Shared with lib/core/sponsorStaff.ts. */
export async function sponsorContactForToken(rawToken: unknown, now: Date) {
  if (!isSponsorPortalTokenShape(rawToken)) return null;
  const contact = await prisma.eventSponsorContact.findUnique({ where: { portalTokenHash: hashSponsorPortalToken(rawToken) }, select: contactSelect });
  if (!contact || !sponsorPortalOpen(contact.sponsor.event.endDateTime, now)) return null;
  return contact;
}

export type SponsorPortalDeliverableView = {
  id: string;
  title: string;
  description: string;
  dueOn: string | null;
  requiresFile: boolean;
  state: DeliverableState;
  note: string;
  reviewNote: string;
  file: { name: string; size: number } | null;
  submittedAt: string | null;
};

export type SponsorPortalView = {
  contactName: string;
  organisationName: string;
  eventTitle: string;
  eventStart: string;
  eventEnd: string;
  timezone: string;
  accentColor: string | null;
  closesAt: string;
  sponsor: { name: string; tier: SponsorTier; logoUrl: string | null; description: string; websiteUrl: string | null; visibility: ContentVisibility };
  pending: { logoUrl: string | null; description: string; websiteUrl: string | null; submittedAt: string } | null;
  /** The latest decision on an earlier change, while nothing is pending. */
  lastDecision: { status: "APPROVED" | "REJECTED"; note: string; reviewedAt: string } | null;
  deliverables: SponsorPortalDeliverableView[];
  shareKit: { link: string; postText: string; imagePath: string } | null;
  /** Staff passes (lib/core/sponsorStaff.ts), or null when the organisers gave none. */
  staff: SponsorStaffPortalView | null;
  /** Leads (lib/core/sponsorLeads.ts), or null while lead capture is off and nobody shared. */
  leads: SponsorLeadsPortalView | null;
  /** The sponsor report (lib/core/sponsorReport.ts), or null until the organisers share it. */
  report: SponsorReport | null;
  /** The event has ended (the report then reads as final). */
  eventEnded: boolean;
};

/**
 * Everything the portal page shows, or null for an unknown, retired or
 * closed link (the page answers null with a plain 404). Opening the page
 * records when the contact last opened it, at most once an hour.
 */
export async function loadSponsorPortalView(rawToken: unknown, origin: string, now: Date = new Date()): Promise<SponsorPortalView | null> {
  const contact = await sponsorContactForToken(rawToken, now);
  if (!contact) return null;
  const { sponsor } = contact;
  const event = sponsor.event;
  if (!contact.lastOpenedAt || now.getTime() - contact.lastOpenedAt.getTime() > SPONSOR_PORTAL_OPEN_RECORD_MS) {
    await prisma.eventSponsorContact.updateMany({ where: { id: contact.id }, data: { lastOpenedAt: now } });
  }
  const [pending, lastReviewed, deliverables, submissions, card, eventEntry, staff, leads, report] = await Promise.all([
    prisma.eventSponsorRevision.findFirst({ where: { sponsorId: sponsor.id, status: SponsorRevisionStatus.PENDING }, select: { logoUrl: true, description: true, websiteUrl: true, submittedAt: true } }),
    prisma.eventSponsorRevision.findFirst({ where: { sponsorId: sponsor.id, status: { not: SponsorRevisionStatus.PENDING } }, orderBy: { reviewedAt: "desc" }, select: { status: true, reviewNote: true, reviewedAt: true } }),
    prisma.eventSponsorDeliverable.findMany({ where: { eventId: event.id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, title: true, description: true, dueOn: true, requiresFile: true, tiers: true } }),
    prisma.eventSponsorDeliverableSubmission.findMany({ where: { sponsorId: sponsor.id }, select: { deliverableId: true, status: true, note: true, reviewNote: true, fileName: true, fileSize: true, submittedAt: true } }),
    loadSponsorShareCard(sponsor.id),
    prisma.event.findUnique({ where: { id: event.id }, select: { eventGroupId: true, entryMode: true } }),
    loadSponsorStaffForPortal(sponsor.id, now),
    loadSponsorLeadsForPortal(sponsor.id, now),
    sponsor.reportShared ? loadSponsorReport(event.id, sponsor.id) : Promise.resolve(null),
  ]);
  const byDeliverable = new Map(submissions.map((submission) => [submission.deliverableId, submission]));
  let shareKit: SponsorPortalView["shareKit"] = null;
  if (card && card.eventId === event.id && eventEntry) {
    const base = origin.replace(/\/$/, "");
    const link = shareKitLink(base, card.orgSlug, card.eventSlug, "sponsor", sponsor.id);
    shareKit = {
      link,
      postText: sharePostText({ kind: "sponsor", eventTitle: card.eventTitle, dateLine: card.dateLine, link, takesRegistration: takesOnlineRegistration(eventEntry) }),
      imagePath: shareKitImageBase("sponsor", sponsor.id),
    };
  }
  return {
    contactName: contact.name,
    organisationName: event.organisation.name,
    eventTitle: event.title,
    eventStart: event.startDateTime.toISOString(),
    eventEnd: event.endDateTime.toISOString(),
    timezone: event.timezone,
    accentColor: event.page?.accentColor ?? null,
    closesAt: sponsorPortalClosesAt(event.endDateTime).toISOString(),
    sponsor: { name: sponsor.name, tier: sponsor.tier, logoUrl: sponsor.logoUrl, description: sponsor.description, websiteUrl: sponsor.websiteUrl, visibility: sponsor.visibility },
    pending: pending ? { logoUrl: pending.logoUrl, description: pending.description, websiteUrl: pending.websiteUrl, submittedAt: pending.submittedAt.toISOString() } : null,
    lastDecision:
      !pending && lastReviewed?.reviewedAt && (lastReviewed.status === SponsorRevisionStatus.APPROVED || lastReviewed.status === SponsorRevisionStatus.REJECTED)
        ? { status: lastReviewed.status, note: lastReviewed.reviewNote, reviewedAt: lastReviewed.reviewedAt.toISOString() }
        : null,
    deliverables: deliverables
      .filter((deliverable) => deliverableAppliesTo(deliverable, sponsor.tier))
      .map((deliverable) => {
        const submission = byDeliverable.get(deliverable.id);
        return {
          id: deliverable.id,
          title: deliverable.title,
          description: deliverable.description,
          dueOn: dueOnKey(deliverable.dueOn),
          requiresFile: deliverable.requiresFile,
          state: deliverableState(submission),
          note: submission?.note ?? "",
          reviewNote: submission && submission.status !== SponsorDeliverableStatus.SUBMITTED ? submission.reviewNote : "",
          file: submission?.fileName && submission.fileSize ? { name: submission.fileName, size: submission.fileSize } : null,
          submittedAt: submission?.submittedAt?.toISOString() ?? null,
        };
      }),
    shareKit,
    staff,
    leads,
    report,
    eventEnded: event.endDateTime.getTime() <= now.getTime(),
  };
}

function revalidateForOrganisers(contact: NonNullable<Awaited<ReturnType<typeof sponsorContactForToken>>>) {
  revalidatePath(`/dashboard/${contact.sponsor.event.organisation.slug}/event/${contact.sponsor.event.id}`);
}

/**
 * The contact proposes a new description, website and, optionally, logo.
 * Nothing public changes: the proposal waits for an organiser. A newer
 * proposal replaces a pending one (deleted and re-created under the sponsor
 * row lock, so an organiser approving the old one gets "already reviewed or
 * replaced" instead of approving content they did not see).
 */
export async function submitSponsorProfileWithToken(rawToken: unknown, input: unknown, logo: File | null, now: Date = new Date()): Promise<ActionResult> {
  if (!isSponsorPortalTokenShape(rawToken)) return { ok: false, error: CLOSED };
  if (await isActionRateLimited(logo ? "upload" : "action", rawToken)) return { ok: false, error: "Too many changes. Please try again shortly." };
  const contact = await sponsorContactForToken(rawToken, now);
  if (!contact) return { ok: false, error: CLOSED };
  const parsed = sponsorProfileSubmissionSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.path[0] === "websiteUrl" ? "Use a web address starting with https://" : "Shorten the description to 4,000 characters." };
  }
  const { sponsor } = contact;
  const description = parsed.data.description;
  const websiteUrl = parsed.data.websiteUrl || null;

  let logoUrl: string | null = null;
  if (logo && logo.size > 0) {
    if (logo.size > SPONSOR_LOGO_MAX_BYTES) return { ok: false, error: "Logos must be 5 MB or smaller." };
    const derivative = await createSafeWebpDerivative(logo, { width: 1200, height: 1200, fit: "inside" });
    if ("error" in derivative) return { ok: false, error: derivative.error };
    const key = `organisations/${sponsor.event.organisationId}/event-sponsors/${crypto.randomUUID()}.webp`;
    try {
      await uploadFile({ key, body: derivative.body, contentType: "image/webp", organisationId: sponsor.event.organisationId });
    } catch {
      return { ok: false, error: "Could not upload the logo. Please try again." };
    }
    logoUrl = getPublicUrl(key);
  }
  if (!logoUrl && description === sponsor.description && websiteUrl === (sponsor.websiteUrl ?? null)) {
    return { ok: false, error: "Nothing has changed from the profile on the event page." };
  }

  let replaced: string | null = null;
  try {
    replaced = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${sponsor.id} FOR UPDATE`;
      const previous = await tx.eventSponsorRevision.findFirst({ where: { sponsorId: sponsor.id, status: SponsorRevisionStatus.PENDING }, select: { id: true, logoUrl: true } });
      // Delete only while still pending: a review that got in first keeps
      // its decided row (and an approved logo, which is the sponsor's now).
      const removed = previous ? (await tx.eventSponsorRevision.deleteMany({ where: { id: previous.id, status: SponsorRevisionStatus.PENDING } })).count : 0;
      await tx.eventSponsorRevision.create({ data: { sponsorId: sponsor.id, description, websiteUrl, logoUrl, submittedByContactId: contact.id, submittedAt: now } });
      await recordAuditEvent({ action: "SPONSOR_PROFILE_CHANGE_SUBMITTED", organisationId: sponsor.event.organisationId, targetType: "EventSponsor", targetId: sponsor.id, metadata: { newLogo: Boolean(logoUrl), replacedPending: removed === 1 }, client: tx });
      return removed === 1 ? previous?.logoUrl ?? null : null;
    });
  } catch (error) {
    await releaseUploads([logoUrl]);
    throw error;
  }
  await releaseUploads([replaced], [logoUrl]);
  revalidateForOrganisers(contact);
  return { ok: true };
}

/**
 * The contact sends a deliverable: a note and, where wanted, a file. The
 * file's real type is read from its bytes; it is stored privately as it was
 * sent and only organisers can download it. Sending again replaces the
 * earlier file and puts the item back to "waiting for review".
 */
export async function submitSponsorDeliverableWithToken(rawToken: unknown, input: unknown, file: File | null, now: Date = new Date()): Promise<ActionResult> {
  if (!isSponsorPortalTokenShape(rawToken)) return { ok: false, error: CLOSED };
  if (await isActionRateLimited(file ? "upload" : "action", rawToken)) return { ok: false, error: "Too many uploads. Please try again shortly." };
  const contact = await sponsorContactForToken(rawToken, now);
  if (!contact) return { ok: false, error: CLOSED };
  const parsed = sponsorDeliverableSubmissionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Shorten the note to 1,000 characters." };
  const { sponsor } = contact;
  const deliverable = await prisma.eventSponsorDeliverable.findFirst({ where: { id: parsed.data.deliverableId, eventId: sponsor.eventId }, select: { id: true, title: true, requiresFile: true, tiers: true } });
  if (!deliverable || !deliverableAppliesTo(deliverable, sponsor.tier)) return { ok: false, error: "That item is no longer on your checklist." };
  const key = { deliverableId_sponsorId: { deliverableId: deliverable.id, sponsorId: sponsor.id } };
  const existing = await prisma.eventSponsorDeliverableSubmission.findUnique({ where: key, select: { fileKey: true } });
  const hasFile = Boolean(file && file.size > 0);
  if (deliverable.requiresFile && !hasFile && !existing?.fileKey) return { ok: false, error: "Attach the file for this item." };
  if (!hasFile && !parsed.data.note && !existing?.fileKey) return { ok: false, error: "Add a note or a file." };

  let stored: { fileKey: string; fileName: string; fileType: string; fileSize: number } | null = null;
  if (file && hasFile) {
    if (file.size > SPONSOR_FILE_MAX_BYTES) return { ok: false, error: "Files must be 5 MB or smaller." };
    const bytes = new Uint8Array(await file.arrayBuffer());
    const kind = detectSponsorFileKind(bytes);
    if (!kind) return { ok: false, error: "Send a PDF, AI, EPS, SVG, PNG, JPEG, WebP, GIF or ZIP file." };
    const fileKey = `organisations/${sponsor.event.organisationId}/sponsor-files/${crypto.randomUUID()}`;
    const fileType = SPONSOR_FILE_TYPES[kind].contentType;
    try {
      await uploadPrivateFile({ key: fileKey, body: bytes, contentType: fileType, organisationId: sponsor.event.organisationId });
    } catch {
      return { ok: false, error: "Could not upload the file. Please try again." };
    }
    stored = { fileKey, fileName: safeSponsorFileName(file.name, kind), fileType, fileSize: bytes.length };
  }

  let previousFile: string | null = null;
  try {
    previousFile = await prisma.$transaction(async (tx) => {
      // Two sends of the same item at once queue on the sponsor row, so the
      // second sees the first's file (and releases it) instead of racing the
      // create on the unique (deliverable, sponsor) pair.
      await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${sponsor.id} FOR UPDATE`;
      const before = await tx.eventSponsorDeliverableSubmission.findUnique({ where: key, select: { fileKey: true } });
      const submitted = {
        status: SponsorDeliverableStatus.SUBMITTED,
        note: parsed.data.note,
        submittedByContactId: contact.id,
        submittedAt: now,
        reviewedAt: null,
        reviewedByUserId: null,
        reviewNote: "",
        ...(stored ?? {}),
      };
      await tx.eventSponsorDeliverableSubmission.upsert({ where: key, create: { deliverableId: deliverable.id, sponsorId: sponsor.id, ...submitted }, update: submitted });
      await recordAuditEvent({ action: "SPONSOR_DELIVERABLE_SUBMITTED", organisationId: sponsor.event.organisationId, targetType: "EventSponsorDeliverable", targetId: deliverable.id, metadata: { sponsorId: sponsor.id, withFile: Boolean(stored) }, client: tx });
      return stored ? before?.fileKey ?? null : null;
    });
  } catch (error) {
    await releaseUploads([stored?.fileKey]);
    throw error;
  }
  await releaseUploads([previousFile], [stored?.fileKey]);
  revalidateForOrganisers(contact);
  return { ok: true };
}
