import "server-only";

import { EventPermission, Prisma, SponsorDeliverableStatus, SponsorRevisionStatus, type SponsorTier } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { canAccessEvent } from "@/lib/eventAccess";
import { eventWebsiteContextForUser, revalidateEventWebsitePaths } from "@/lib/core/eventProgramme";
import { loadSponsorShareCard } from "@/lib/shareKitData";
import { shareKitEmailRecipient } from "@/lib/shareKits";
import {
  SPONSOR_CONTACTS_MAX,
  SPONSOR_DELIVERABLES_MAX,
  addSponsorContactSchema,
  deleteSponsorDeliverableSchema,
  deliverableAppliesTo,
  parseDueOn,
  reviewSponsorDeliverableSchema,
  reviewSponsorRevisionSchema,
  saveSponsorDeliverableSchema,
  sponsorContactTargetSchema,
  sponsorPortalOpen,
  sponsorTargetSchema,
} from "@/lib/sponsorPortal";
import { enqueueSponsorPortalInvite, enqueueSponsorShareKits } from "@/lib/sponsorPortalOutbox";
import { generateSponsorPortalToken } from "@/lib/sponsorPortalToken";
import { downloadPrivateFile } from "@/lib/storage";
import { releaseUploads } from "@/lib/uploadCleanup";

/*
 * The organiser side of the sponsor portal (docs/SPONSOR_PORTAL.md): sponsor
 * contacts and their portal links, approving profile changes, the
 * deliverables checklist and emailing share kits. Every function resolves the
 * event inside the organisation named by the slug and needs MANAGE_SPONSORS
 * (organisation owners and admins hold it through their role), so an
 * organiser of another organisation, a member without the grant and any other
 * co-organiser grant get the same refusal. Records are always matched through
 * the resolved event, never by id alone.
 *
 * Portal tokens are generated here and leave only in the queued invitation
 * email; audit metadata holds ids and counts, never a token, email or note.
 */

const NO_PERMISSION = "You do not have permission to manage sponsors for this event.";
const NOT_FOUND = "That sponsor is no longer on this event.";

function fail<T = void>(error: string): ActionResult<T> {
  return { ok: false, error };
}

type SponsorContext = NonNullable<Awaited<ReturnType<typeof eventWebsiteContextForUser>>>;

async function sponsorContext(userId: string | null, input: { organisationSlug: string; eventId: string }): Promise<SponsorContext | null> {
  return eventWebsiteContextForUser(userId, input, EventPermission.MANAGE_SPONSORS);
}

function revalidateDashboard(c: SponsorContext) {
  revalidatePath(`/dashboard/${c.org.slug}/event/${c.event.id}`);
}

async function sponsorInEvent(eventId: string, sponsorId: string) {
  return prisma.eventSponsor.findFirst({ where: { id: sponsorId, eventId }, select: { id: true, name: true, tier: true } });
}

/* ---------- Contacts ---------- */

export async function addSponsorContactForUser(userId: string | null, input: unknown): Promise<ActionResult<{ id: string }>> {
  const parsed = addSponsorContactSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues.find((item) => ["name", "email"].includes(String(item.path[0])));
    return fail(issue?.path[0] === "email" ? "Enter a valid email address." : issue ? "Enter the contact's name (up to 120 characters)." : "Invalid contact.");
  }
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const sponsor = await sponsorInEvent(c.event.id, parsed.data.sponsorId);
  if (!sponsor) return fail(NOT_FOUND);
  try {
    const contact = await prisma.$transaction(async (tx) => {
      // Serialise additions per sponsor so the limit holds under concurrency.
      await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${sponsor.id} FOR UPDATE`;
      const count = await tx.eventSponsorContact.count({ where: { sponsorId: sponsor.id } });
      if (count >= SPONSOR_CONTACTS_MAX) return null;
      const created = await tx.eventSponsorContact.create({ data: { sponsorId: sponsor.id, name: parsed.data.name, email: parsed.data.email }, select: { id: true } });
      await recordAuditEvent({ action: "SPONSOR_CONTACT_ADDED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: sponsor.id, client: tx });
      return created;
    });
    if (!contact) return fail(`A sponsor can have at most ${SPONSOR_CONTACTS_MAX} contacts.`);
    revalidateDashboard(c);
    return { ok: true, data: { id: contact.id } };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return fail("That email address is already a contact for this sponsor.");
    throw error;
  }
}

export async function removeSponsorContactForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = sponsorContactTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid contact.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const contact = await prisma.eventSponsorContact.findFirst({ where: { id: parsed.data.contactId, sponsor: { eventId: c.event.id } }, select: { id: true, sponsorId: true } });
  if (!contact) return fail("That contact is no longer on this sponsor.");
  await prisma.$transaction(async (tx) => {
    await tx.eventSponsorContact.deleteMany({ where: { id: contact.id, sponsor: { eventId: c.event.id } } });
    await recordAuditEvent({ action: "SPONSOR_CONTACT_REMOVED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: contact.sponsorId, client: tx });
  });
  revalidateDashboard(c);
  return { ok: true };
}

/**
 * Email a contact their portal link. Every invitation makes a new link and
 * retires the previous one, so "send a new link" is the same action. The
 * raw token is put only in the queued email.
 */
export async function inviteSponsorContactForUser(userId: string | null, input: unknown, now: Date = new Date()): Promise<ActionResult<{ reissued: boolean }>> {
  const parsed = sponsorContactTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid contact.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  if (await isActionRateLimited("invite", c.session.user.id)) return fail("Too many invitations. Please try again later.");
  const contact = await prisma.eventSponsorContact.findFirst({
    where: { id: parsed.data.contactId, sponsor: { eventId: c.event.id } },
    select: { id: true, email: true, sponsorId: true, invitedAt: true, sponsor: { select: { event: { select: { endDateTime: true } } } } },
  });
  if (!contact) return fail("That contact is no longer on this sponsor.");
  if (!sponsorPortalOpen(contact.sponsor.event.endDateTime, now)) return fail("The sponsor portal has closed for this event.");
  const token = generateSponsorPortalToken();
  const reissued = contact.invitedAt !== null;
  await prisma.$transaction(async (tx) => {
    const updated = await tx.eventSponsorContact.updateMany({ where: { id: contact.id, sponsor: { eventId: c.event.id } }, data: { portalTokenHash: token.hash, invitedAt: now } });
    if (updated.count !== 1) throw new Error("Sponsor contact disappeared during the invitation.");
    await enqueueSponsorPortalInvite(tx, c.org.id, { to: contact.email, contactId: contact.id, token: token.raw });
    await recordAuditEvent({ action: "SPONSOR_PORTAL_INVITED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: contact.sponsorId, metadata: { reissued }, client: tx });
  });
  revalidateDashboard(c);
  return { ok: true, data: { reissued } };
}

/** Turn a contact's portal link off at once. A new invitation turns it back on with a new link. */
export async function revokeSponsorContactAccessForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = sponsorContactTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid contact.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const contact = await prisma.eventSponsorContact.findFirst({ where: { id: parsed.data.contactId, sponsor: { eventId: c.event.id } }, select: { id: true, sponsorId: true } });
  if (!contact) return fail("That contact is no longer on this sponsor.");
  await prisma.$transaction(async (tx) => {
    await tx.eventSponsorContact.updateMany({ where: { id: contact.id, sponsor: { eventId: c.event.id } }, data: { portalTokenHash: null } });
    await recordAuditEvent({ action: "SPONSOR_PORTAL_ACCESS_TURNED_OFF", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: contact.sponsorId, client: tx });
  });
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Profile changes ---------- */

/**
 * Approve or decline a sponsor's pending profile change. The status changes
 * only from PENDING (a compare-and-set), so two organisers reviewing at once
 * apply it once, and a change the sponsor replaced meanwhile (a new row) is
 * never applied unseen. Approval copies the description and website, and the
 * logo when a new one was sent, onto the public sponsor.
 */
export async function reviewSponsorRevisionForUser(userId: string | null, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const parsed = reviewSponsorRevisionSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid review.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const approve = parsed.data.decision === "approve";
  const outcome = await prisma.$transaction(async (tx) => {
    // Take the sponsor row lock the portal's submit takes, so a replacement
    // proposal and this review never interleave.
    const target = await tx.eventSponsorRevision.findFirst({ where: { id: parsed.data.revisionId, sponsor: { eventId: c.event.id } }, select: { sponsorId: true } });
    if (!target) return null;
    await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${target.sponsorId} FOR UPDATE`;
    const revision = await tx.eventSponsorRevision.findFirst({
      where: { id: parsed.data.revisionId, status: SponsorRevisionStatus.PENDING, sponsor: { eventId: c.event.id } },
      select: { id: true, sponsorId: true, logoUrl: true, description: true, websiteUrl: true, sponsor: { select: { logoUrl: true } } },
    });
    if (!revision) return null;
    const claimed = await tx.eventSponsorRevision.updateMany({
      where: { id: revision.id, status: SponsorRevisionStatus.PENDING },
      // The logo moves to the sponsor (approved) or is discarded (declined);
      // either way the revision stops holding it.
      data: { status: approve ? SponsorRevisionStatus.APPROVED : SponsorRevisionStatus.REJECTED, reviewedAt: now, reviewedByUserId: c.session.user.id, reviewNote: parsed.data.note, logoUrl: null },
    });
    if (claimed.count !== 1) return null;
    if (approve) {
      await tx.eventSponsor.updateMany({
        where: { id: revision.sponsorId, eventId: c.event.id },
        data: { description: revision.description, websiteUrl: revision.websiteUrl, ...(revision.logoUrl ? { logoUrl: revision.logoUrl } : {}) },
      });
    }
    await recordAuditEvent({
      action: approve ? "SPONSOR_PROFILE_CHANGE_APPROVED" : "SPONSOR_PROFILE_CHANGE_DECLINED",
      actorUserId: c.session.user.id,
      organisationId: c.org.id,
      targetType: "EventSponsor",
      targetId: revision.sponsorId,
      metadata: { newLogo: Boolean(revision.logoUrl) },
      client: tx,
    });
    return revision;
  });
  if (!outcome) return fail("This change was already reviewed or replaced by a newer one.");
  if (approve && outcome.logoUrl) await releaseUploads([outcome.sponsor.logoUrl], [outcome.logoUrl]);
  if (!approve) await releaseUploads([outcome.logoUrl]);
  if (approve) revalidateEventWebsitePaths(c.org.slug, c.event);
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Deliverables ---------- */

export async function saveSponsorDeliverableForUser(userId: string | null, input: unknown): Promise<ActionResult<{ id: string }>> {
  const parsed = saveSponsorDeliverableSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues.find((item) => item.path.length > 0 && ["title", "dueOn", "tiers"].includes(String(item.path[0])));
    return fail(issue?.message ?? "Invalid deliverable.");
  }
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const data = {
    title: parsed.data.title,
    description: parsed.data.description,
    dueOn: parseDueOn(parsed.data.dueOn),
    requiresFile: parsed.data.requiresFile,
    tiers: parsed.data.tiers as SponsorTier[],
  };
  const saved = await prisma.$transaction(async (tx) => {
    if (parsed.data.id) {
      const updated = await tx.eventSponsorDeliverable.updateMany({ where: { id: parsed.data.id, eventId: c.event.id }, data });
      if (updated.count !== 1) return null;
      await recordAuditEvent({ action: "SPONSOR_DELIVERABLE_UPDATED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsorDeliverable", targetId: parsed.data.id, client: tx });
      return { id: parsed.data.id };
    }
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${c.event.id} FOR UPDATE`;
    const existing = await tx.eventSponsorDeliverable.aggregate({ where: { eventId: c.event.id }, _count: { _all: true }, _max: { sortOrder: true } });
    if (existing._count._all >= SPONSOR_DELIVERABLES_MAX) return "full" as const;
    const created = await tx.eventSponsorDeliverable.create({ data: { ...data, eventId: c.event.id, sortOrder: (existing._max.sortOrder ?? -1) + 1 }, select: { id: true } });
    await recordAuditEvent({ action: "SPONSOR_DELIVERABLE_CREATED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsorDeliverable", targetId: created.id, client: tx });
    return created;
  });
  if (saved === "full") return fail(`An event can have at most ${SPONSOR_DELIVERABLES_MAX} deliverables.`);
  if (!saved) return fail("That deliverable is no longer on this event.");
  revalidateDashboard(c);
  return { ok: true, data: saved };
}

export async function deleteSponsorDeliverableForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = deleteSponsorDeliverableSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid deliverable.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const files = await prisma.$transaction(async (tx) => {
    const deliverable = await tx.eventSponsorDeliverable.findFirst({ where: { id: parsed.data.deliverableId, eventId: c.event.id }, select: { id: true, submissions: { where: { fileKey: { not: null } }, select: { fileKey: true } } } });
    if (!deliverable) return null;
    await tx.eventSponsorDeliverable.deleteMany({ where: { id: deliverable.id, eventId: c.event.id } });
    await recordAuditEvent({ action: "SPONSOR_DELIVERABLE_DELETED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsorDeliverable", targetId: deliverable.id, client: tx });
    return deliverable.submissions.map((submission) => submission.fileKey);
  });
  if (!files) return fail("That deliverable is no longer on this event.");
  // The files of every sponsor's submission go with the deliverable.
  await releaseUploads(files);
  revalidateDashboard(c);
  return { ok: true };
}

/**
 * Mark one sponsor's deliverable done, ask for changes (with a note the
 * sponsor sees in the portal), or reopen it. Done works without a
 * submission too, for an item that arrived another way.
 */
export async function reviewSponsorDeliverableForUser(userId: string | null, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  const parsed = reviewSponsorDeliverableSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid review.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const [deliverable, sponsor] = await Promise.all([
    prisma.eventSponsorDeliverable.findFirst({ where: { id: parsed.data.deliverableId, eventId: c.event.id }, select: { id: true, tiers: true } }),
    sponsorInEvent(c.event.id, parsed.data.sponsorId),
  ]);
  if (!deliverable || !sponsor) return fail("That deliverable or sponsor is no longer on this event.");
  if (!deliverableAppliesTo(deliverable, sponsor.tier)) return fail("This deliverable does not apply to that sponsor's tier.");
  const key = { deliverableId_sponsorId: { deliverableId: deliverable.id, sponsorId: sponsor.id } };
  const review = { reviewedAt: now, reviewedByUserId: c.session.user.id, reviewNote: parsed.data.note };
  const result = await prisma.$transaction(async (tx) => {
    // The contact's send takes the same sponsor row lock, so the submission
    // read here is the one this review applies to.
    await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${sponsor.id} FOR UPDATE`;
    const existing = await tx.eventSponsorDeliverableSubmission.findUnique({ where: key, select: { id: true, status: true, submittedAt: true } });
    if (parsed.data.decision !== "reopen" && (existing?.submittedAt?.toISOString() ?? null) !== (parsed.data.seenSubmittedAt ?? null)) return "changed" as const;
    if (parsed.data.decision === "accept") {
      await tx.eventSponsorDeliverableSubmission.upsert({
        where: key,
        create: { deliverableId: deliverable.id, sponsorId: sponsor.id, status: SponsorDeliverableStatus.ACCEPTED, ...review },
        update: { status: SponsorDeliverableStatus.ACCEPTED, ...review },
      });
    } else if (parsed.data.decision === "request_changes") {
      if (!existing?.submittedAt) return "nothing" as const;
      await tx.eventSponsorDeliverableSubmission.update({ where: key, data: { status: SponsorDeliverableStatus.CHANGES_REQUESTED, ...review } });
    } else {
      if (!existing) return "nothing" as const;
      // Reopening an item marked done without a submission removes the mark;
      // otherwise it waits for review again.
      if (!existing.submittedAt) await tx.eventSponsorDeliverableSubmission.delete({ where: key });
      else await tx.eventSponsorDeliverableSubmission.update({ where: key, data: { status: SponsorDeliverableStatus.SUBMITTED, reviewedAt: null, reviewedByUserId: null, reviewNote: "" } });
    }
    await recordAuditEvent({
      action: "SPONSOR_DELIVERABLE_REVIEWED",
      actorUserId: c.session.user.id,
      organisationId: c.org.id,
      targetType: "EventSponsorDeliverable",
      targetId: deliverable.id,
      metadata: { sponsorId: sponsor.id, decision: parsed.data.decision },
      client: tx,
    });
    return "done" as const;
  });
  if (result === "changed") return fail("The sponsor sent something new for this deliverable. Review it first.");
  if (result === "nothing") return fail("The sponsor has not sent anything for this deliverable yet.");
  revalidateDashboard(c);
  return { ok: true };
}

/* ---------- Share kits ---------- */

/**
 * Email the sponsor's share kit to each of its contacts (organiser-pressed,
 * never automatic). Only when the kit can be served: the sponsor is
 * published and the event's kits are on (lib/shareKitData.ts).
 */
export async function emailSponsorShareKitForUser(userId: string | null, input: unknown): Promise<ActionResult<{ queued: number }>> {
  const parsed = sponsorTargetSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid sponsor.");
  const c = await sponsorContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const sponsor = await sponsorInEvent(c.event.id, parsed.data.sponsorId);
  if (!sponsor) return fail(NOT_FOUND);
  if (await isActionRateLimited("invite", c.session.user.id)) return fail("Too many emails. Please try again later.");
  const card = await loadSponsorShareCard(sponsor.id);
  if (!card || card.eventId !== c.event.id) return fail("This sponsor's share kit is not available: publish the sponsor and turn on share kits for the event first.");
  const contacts = (await prisma.eventSponsorContact.findMany({ where: { sponsorId: sponsor.id }, select: { id: true, email: true }, orderBy: { createdAt: "asc" }, take: SPONSOR_CONTACTS_MAX }))
    .filter((contact) => shareKitEmailRecipient({ kind: "sponsor", id: sponsor.id, email: contact.email }) !== null);
  if (contacts.length === 0) return fail("Add a contact for this sponsor first.");
  await prisma.$transaction(async (tx) => {
    await enqueueSponsorShareKits(tx, c.org.id, contacts.map((contact) => ({ to: contact.email, contactId: contact.id, sponsorId: sponsor.id })));
    await recordAuditEvent({ action: "SPONSOR_SHARE_KIT_EMAILED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: sponsor.id, metadata: { recipients: contacts.length }, client: tx });
  });
  return { ok: true, data: { queued: contacts.length } };
}

/* ---------- Files ---------- */

export type SponsorFileDownload = { body: Uint8Array; contentType: string; fileName: string };

/**
 * A deliverable file for the organiser's download route: only for someone
 * holding MANAGE_SPONSORS on the event that owns the submission. Null for
 * everything else, so the route answers every refusal the same way.
 */
export async function loadSponsorFileForUser(userId: string | null, eventId: string, submissionId: string): Promise<SponsorFileDownload | null> {
  if (!userId || !eventId || eventId.length > 64 || !submissionId || submissionId.length > 64) return null;
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, organisationId: true } });
  if (!event) return null;
  if (!(await canAccessEvent({ userId, organisationId: event.organisationId, eventId: event.id, permission: EventPermission.MANAGE_SPONSORS }))) return null;
  const submission = await prisma.eventSponsorDeliverableSubmission.findFirst({
    where: { id: submissionId, deliverable: { eventId: event.id }, sponsor: { eventId: event.id }, fileKey: { not: null } },
    select: { fileKey: true, fileName: true },
  });
  if (!submission?.fileKey || !submission.fileName) return null;
  if (!submission.fileKey.startsWith(`organisations/${event.organisationId}/sponsor-files/`)) return null;
  const file = await downloadPrivateFile(submission.fileKey);
  return file ? { ...file, fileName: submission.fileName } : null;
}
