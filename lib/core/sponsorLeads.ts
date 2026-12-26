import "server-only";

import { EventPermission, Prisma, RsvpStatus, type SponsorTier } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited, isTokenActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { buildCsv } from "@/lib/csv";
import { prisma } from "@/lib/db";
import { eventWebsiteContextForUser } from "@/lib/core/eventProgramme";
import { sponsorContactForToken } from "@/lib/core/sponsorPortalPublic";
import { generateSponsorBoothCode } from "@/lib/sponsorBoothCode";
import {
  SPONSOR_LEAD_CONSENT_VERSION,
  boothTicketStateSchema,
  holderIdentity,
  isSponsorBoothCodeShape,
  maskLeadEmail,
  replaceSponsorBoothCodeSchema,
  setSponsorLeadCaptureSchema,
  shareAtBoothSchema,
  shareFromTicketSchema,
  sponsorLeadsCsvRows,
  sponsorLeadsFilename,
  sponsorLeadsOpen,
  withdrawLeadSchema,
  type HolderShareState,
  type SharedLead,
} from "@/lib/sponsorLeads";
import { isSponsorPortalTokenShape } from "@/lib/sponsorPortal";
import { leadForSponsor, leadRowSelect } from "@/lib/sponsorLeadsView";

export { holderIdentity };

/*
 * Sponsor leads (docs/SPONSOR_PORTAL.md, "Leads"; roadmap 6.2, part 3).
 * Attendee-initiated only (recommended option accepted by the owner,
 * 2026-12-25): a guest shares from
 * the sponsor's booth page (`/sponsor/booth/{code}`) or their own ticket
 * page, choosing which fields; the ticket QR is never used for leads.
 *
 * Who may share:
 * - a signed-in person, for their own registration (`RSVP.userId`) for the
 *   sponsor's event;
 * - whoever holds a guest ticket link, for that registration. A ticket that
 *   belongs to an account needs that account signed in, as cancelling does,
 *   because sharing hands the person's details to a third party.
 * Withdrawing needs only the same holder: it can only take data back.
 *
 * Only a confirmed one-off registration that is not a child's, not an
 * event-group pass (one contact email covers several people) and not this
 * sponsor's own staff pass can share, while the event is live and up to
 * `SPONSOR_LEADS_HOURS_AFTER_EVENT` hours after it ends, and only with a
 * sponsor whose organisers turned lead capture on (`boothCode` set).
 *
 * A lead stores which fields were shared, never their values: the portal
 * reads the registration's current name and email for those fields, so
 * anonymising or cancelling the registration ends what the sponsor sees.
 * Audit rows for sharing and withdrawing carry no actor and no registration,
 * only the sponsor and the fields: organisers see counts, not who shared.
 * Nothing here logs, audits or returns a booth code, ticket token or portal
 * token.
 */

export type LeadActor = { kind: "user"; userId: string } | { kind: "ticket"; ticketToken: string; viewerUserId: string | null };

const NOT_TAKING = "This sponsor isn't taking details here right now.";
const CLOSED = "Sharing with this event's sponsors has closed.";
const NOT_REGISTERED = "We couldn't find a confirmed registration for this event.";
const SIGN_IN = "Sign in to the account you registered with to share your details.";
const NOT_ELIGIBLE = "This registration can't be used to share details with sponsors.";
const WORDING = "The wording on this page has changed. Reload the page and try again.";
const LIMITED = "Too many requests. Please try again shortly.";
const NO_PERMISSION = "You do not have permission to manage sponsors for this event.";
const PORTAL_CLOSED = "This sponsor portal link no longer works. Ask the organisers for a new one.";
const TICKET_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
/** The most leads one export reads. A sponsor has at most one lead per registration of the event. */
const EXPORT_MAX = 50_000;

function fail<T = void>(error: string): ActionResult<T> {
  return { ok: false, error };
}

const sponsorSelect = {
  id: true,
  name: true,
  tier: true,
  logoUrl: true,
  visibility: true,
  boothCode: true,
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
      page: { select: { isPublished: true, accentColor: true } },
    },
  },
} as const;

type SponsorRow = Prisma.EventSponsorGetPayload<{ select: typeof sponsorSelect }>;

function eventLive(event: SponsorRow["event"]) {
  return event.status === "PUBLISHED" && event.page?.isPublished === true;
}

function leadsOpenFor(event: SponsorRow["event"], now: Date) {
  return sponsorLeadsOpen({ status: event.status, endDateTime: event.endDateTime, pageReleased: event.page?.isPublished === true }, now);
}

const holderSelect = {
  id: true,
  eventId: true,
  userId: true,
  status: true,
  guardianRsvpId: true,
  passId: true,
  sponsorId: true,
  guestName: true,
  guestEmail: true,
  user: { select: { name: true, email: true } },
} as const;

type HolderRow = Prisma.RSVPGetPayload<{ select: typeof holderSelect }>;

/** Whether this registration may share with this sponsor (see the header). */
function eligible(rsvp: HolderRow, sponsor: { id: string; eventId: string }) {
  return (
    rsvp.eventId === sponsor.eventId &&
    rsvp.status === RsvpStatus.CONFIRMED &&
    rsvp.guardianRsvpId === null &&
    rsvp.passId === null &&
    rsvp.sponsorId !== sponsor.id &&
    holderIdentity(rsvp).email !== null
  );
}

/** The actor's registration for an event: the ticket's own, or the signed-in person's own earliest confirmed one. */
async function registrationFor(actor: LeadActor, eventId: string): Promise<HolderRow | null> {
  if (actor.kind === "ticket") {
    if (!TICKET_TOKEN.test(actor.ticketToken)) return null;
    const rsvp = await prisma.rSVP.findUnique({ where: { checkInToken: actor.ticketToken }, select: holderSelect });
    return rsvp && rsvp.eventId === eventId ? rsvp : null;
  }
  return prisma.rSVP.findFirst({
    where: { eventId, userId: actor.userId, status: RsvpStatus.CONFIRMED, guardianRsvpId: null, passId: null, sponsorId: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: holderSelect,
  });
}

/**
 * Per signed-in person (`sponsorLead`), or per ticket plus the venue-sized
 * `sponsorLeadIp` per client address: many guests share from one venue
 * network at once.
 */
async function rateLimited(actor: LeadActor) {
  return actor.kind === "user" ? isUserRateLimited("sponsorLead", actor.userId) : isTokenActionRateLimited("sponsorLead", "sponsorLeadIp", actor.ticketToken);
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function revalidatePortalAndDashboard(event: { id: string; organisation: { slug: string } }) {
  revalidatePath(`/dashboard/${event.organisation.slug}/event/${event.id}`);
}

/* ---------- Guests: share and withdraw ---------- */

export type { HolderShareState, SharedLead };

type ShareInput = { sponsor: SponsorRow | null; fields: { shareName: boolean; shareEmail: boolean; consentVersion: string }; via: "booth" | "ticket" };

async function share(actor: LeadActor, input: ShareInput, now: Date): Promise<ActionResult<SharedLead>> {
  const { sponsor, fields } = input;
  if (!sponsor?.boothCode || !eventLive(sponsor.event)) return fail(NOT_TAKING);
  if (!leadsOpenFor(sponsor.event, now)) return fail(CLOSED);
  if (fields.consentVersion !== SPONSOR_LEAD_CONSENT_VERSION) return fail(WORDING);
  const rsvp = await registrationFor(actor, sponsor.eventId);
  if (!rsvp) return fail(NOT_REGISTERED);
  if (actor.kind === "ticket" && rsvp.userId && rsvp.userId !== actor.viewerUserId) return fail(SIGN_IN);
  if (!eligible(rsvp, sponsor)) return fail(NOT_ELIGIBLE);
  const boothCode = sponsor.boothCode;

  const attempt = () =>
    prisma.$transaction(async (tx) => {
      // Serialise with an organiser turning lead capture off or replacing the
      // code: once that commits, no share through the old code gets in.
      const [current] = await tx.$queryRaw<Array<{ boothCode: string | null }>>`SELECT "boothCode" FROM "EventSponsor" WHERE "id" = ${sponsor.id} FOR SHARE`;
      if (!current?.boothCode || (input.via === "booth" && current.boothCode !== boothCode)) return null;
      const existing = await tx.sponsorLead.findUnique({ where: { sponsorId_rsvpId: { sponsorId: sponsor.id, rsvpId: rsvp.id } }, select: { id: true } });
      const data = { sharesName: fields.shareName, sharesEmail: fields.shareEmail, consentAt: now, consentVersion: SPONSOR_LEAD_CONSENT_VERSION };
      const lead = existing
        ? await tx.sponsorLead.update({ where: { id: existing.id }, data, select: { id: true } })
        : await tx.sponsorLead.create({ data: { sponsorId: sponsor.id, rsvpId: rsvp.id, ...data }, select: { id: true } });
      await recordAuditEvent({
        action: "SPONSOR_LEAD_SHARED",
        organisationId: sponsor.event.organisationId,
        targetType: "EventSponsor",
        targetId: sponsor.id,
        metadata: { shareName: fields.shareName, shareEmail: fields.shareEmail, updated: Boolean(existing), via: input.via },
        client: tx,
      });
      return lead.id;
    });

  let leadId: string | null;
  try {
    leadId = await attempt();
  } catch (error) {
    // Two confirms at once (a double tap): the second finds the first's row.
    if (!isUniqueViolation(error)) throw error;
    leadId = await attempt();
  }
  if (!leadId) return fail(NOT_TAKING);
  revalidatePortalAndDashboard(sponsor.event);
  return { ok: true, data: { leadId, shareName: fields.shareName, shareEmail: fields.shareEmail, sharedAt: now.toISOString() } };
}

/** Booth page: share with the sponsor behind a booth code (`{ boothCode, shareName, shareEmail, consentVersion }`). */
export async function shareWithSponsorAtBooth(actor: LeadActor, input: unknown, now: Date = new Date()): Promise<ActionResult<SharedLead>> {
  const parsed = shareAtBoothSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues.some((issue) => issue.path[0] === "shareName") ? "Choose at least one thing to share." : NOT_TAKING);
  if (await rateLimited(actor)) return fail(LIMITED);
  const sponsor = await prisma.eventSponsor.findUnique({ where: { boothCode: parsed.data.boothCode }, select: sponsorSelect });
  return share(actor, { sponsor, fields: parsed.data, via: "booth" }, now);
}

/**
 * Ticket page: share with one of the event's sponsors (`{ sponsorId, ... }`).
 * Only a sponsor shown on the event page with lead capture on, as the ticket
 * page lists them.
 */
export async function shareWithSponsorFromTicket(actor: LeadActor, input: unknown, now: Date = new Date()): Promise<ActionResult<SharedLead>> {
  const parsed = shareFromTicketSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues.some((issue) => issue.path[0] === "shareName") ? "Choose at least one thing to share." : NOT_TAKING);
  if (await rateLimited(actor)) return fail(LIMITED);
  const sponsor = await prisma.eventSponsor.findFirst({ where: { id: parsed.data.sponsorId, visibility: "PUBLISHED", boothCode: { not: null } }, select: sponsorSelect });
  return share(actor, { sponsor, fields: parsed.data, via: "ticket" }, now);
}

/** Withdraw one of the holder's own leads (`{ leadId }`). Works at any time, whatever the event's state. */
export async function withdrawSponsorLead(actor: LeadActor, input: unknown): Promise<ActionResult> {
  const parsed = withdrawLeadSchema.safeParse(input);
  if (!parsed.success) return fail("Nothing to withdraw.");
  if (await rateLimited(actor)) return fail(LIMITED);
  if (actor.kind === "ticket" && !TICKET_TOKEN.test(actor.ticketToken)) return fail("Nothing to withdraw.");
  const holder: Prisma.RSVPWhereInput = actor.kind === "ticket" ? { checkInToken: actor.ticketToken } : { userId: actor.userId };
  const lead = await prisma.sponsorLead.findFirst({
    where: { id: parsed.data.leadId, rsvp: { is: holder } },
    select: { id: true, rsvpId: true, sponsorId: true, sponsor: { select: { event: { select: { id: true, organisationId: true, organisation: { select: { slug: true } } } } } } },
  });
  if (!lead) return fail("Nothing to withdraw: it may already be withdrawn.");
  const removed = await prisma.$transaction(async (tx) => {
    const { count } = await tx.sponsorLead.deleteMany({ where: { id: lead.id, rsvpId: lead.rsvpId } });
    if (count === 1) {
      await recordAuditEvent({ action: "SPONSOR_LEAD_WITHDRAWN", organisationId: lead.sponsor.event.organisationId, targetType: "EventSponsor", targetId: lead.sponsorId, client: tx });
    }
    return count === 1;
  });
  if (!removed) return fail("Nothing to withdraw: it may already be withdrawn.");
  revalidatePortalAndDashboard(lead.sponsor.event);
  return { ok: true };
}

/* ---------- Guests: what the pages show ---------- */

export type BoothView = {
  sponsor: { id: string; name: string; tier: SponsorTier; logoUrl: string | null };
  event: { id: string; title: string; slug: string; orgSlug: string; orgName: string; start: string; end: string; timezone: string; accentColor: string | null };
  open: boolean;
};

/**
 * The booth page, or null (a plain 404) for a malformed or unknown code, a
 * sponsor whose lead capture is off, or an event that isn't live. A known
 * code after the sharing window says it has closed.
 */
export async function loadBoothView(code: unknown, now: Date = new Date()): Promise<BoothView | null> {
  if (!isSponsorBoothCodeShape(code)) return null;
  const sponsor = await prisma.eventSponsor.findUnique({ where: { boothCode: code }, select: sponsorSelect });
  if (!sponsor || !eventLive(sponsor.event)) return null;
  const { event } = sponsor;
  return {
    sponsor: { id: sponsor.id, name: sponsor.name, tier: sponsor.tier, logoUrl: sponsor.logoUrl },
    event: {
      id: event.id,
      title: event.title,
      slug: event.slug,
      orgSlug: event.organisation.slug,
      orgName: event.organisation.name,
      start: event.startDateTime.toISOString(),
      end: event.endDateTime.toISOString(),
      timezone: event.timezone,
      accentColor: event.page?.accentColor ?? null,
    },
    open: leadsOpenFor(event, now),
  };
}

async function holderState(actor: LeadActor, sponsor: { id: string; eventId: string }, maskEmail: boolean): Promise<HolderShareState> {
  const rsvp = await registrationFor(actor, sponsor.eventId);
  if (!rsvp) return { kind: "none" };
  if (actor.kind === "ticket" && rsvp.userId && rsvp.userId !== actor.viewerUserId) return { kind: "sign-in" };
  if (!eligible(rsvp, sponsor)) return { kind: "not-eligible" };
  const lead = await prisma.sponsorLead.findUnique({
    where: { sponsorId_rsvpId: { sponsorId: sponsor.id, rsvpId: rsvp.id } },
    select: { id: true, sharesName: true, sharesEmail: true, consentAt: true },
  });
  const identity = holderIdentity(rsvp);
  return {
    kind: "ready",
    name: identity.name,
    email: identity.email && maskEmail ? maskLeadEmail(identity.email) : identity.email,
    lead: lead ? { leadId: lead.id, shareName: lead.sharesName, shareEmail: lead.sharesEmail, sharedAt: lead.consentAt.toISOString() } : null,
  };
}

/** The booth page for a signed-in person: their own registration's details and any earlier share with this sponsor. */
export async function boothStateForUser(userId: string, view: BoothView): Promise<HolderShareState> {
  return holderState({ kind: "user", userId }, { id: view.sponsor.id, eventId: view.event.id }, false);
}

/**
 * The booth page with a ticket saved in this browser (`{ boothCode, ticketToken }`).
 * The email is masked: whoever holds a ticket link sees the ticket, not the
 * address behind it.
 */
export async function boothStateForTicket(input: unknown, viewerUserId: string | null, now: Date = new Date()): Promise<ActionResult<HolderShareState>> {
  const parsed = boothTicketStateSchema.safeParse(input);
  if (!parsed.success) return fail(NOT_REGISTERED);
  const actor: LeadActor = { kind: "ticket", ticketToken: parsed.data.ticketToken, viewerUserId };
  if (await rateLimited(actor)) return fail(LIMITED);
  const view = await loadBoothView(parsed.data.boothCode, now);
  if (!view) return fail(NOT_TAKING);
  return { ok: true, data: await holderState(actor, { id: view.sponsor.id, eventId: view.event.id }, true) };
}

export type TicketSponsorLeads = {
  open: boolean;
  /** Sponsors on the event page with lead capture on. */
  sponsors: Array<{ id: string; name: string; tier: SponsorTier; logoUrl: string | null }>;
  /** What this registration shared, with any sponsor of the event. */
  leads: Array<{ leadId: string; sponsorId: string; sponsorName: string; shareName: boolean; shareEmail: boolean; sharedAt: string }>;
};

/**
 * The ticket page's sponsor section for one registration, or null when there
 * is nothing to show (no sponsor takes details and nothing was shared).
 * The caller decides whether the holder may share (`eligible` rules and the
 * account sign-in); withdrawing is offered whenever a lead exists.
 */
export async function loadTicketSponsorLeads(rsvp: { id: string; eventId: string }, now: Date = new Date()): Promise<TicketSponsorLeads | null> {
  const [event, sponsors, leads] = await Promise.all([
    prisma.event.findUnique({ where: { id: rsvp.eventId }, select: { status: true, endDateTime: true, page: { select: { isPublished: true } } } }),
    prisma.eventSponsor.findMany({
      where: { eventId: rsvp.eventId, visibility: "PUBLISHED", boothCode: { not: null } },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      select: { id: true, name: true, tier: true, logoUrl: true },
    }),
    prisma.sponsorLead.findMany({
      where: { rsvpId: rsvp.id },
      orderBy: [{ consentAt: "asc" }, { id: "asc" }],
      select: { id: true, sponsorId: true, sharesName: true, sharesEmail: true, consentAt: true, sponsor: { select: { name: true } } },
    }),
  ]);
  if (!event) return null;
  const open = sponsorLeadsOpen({ status: event.status, endDateTime: event.endDateTime, pageReleased: event.page?.isPublished === true }, now);
  if (leads.length === 0 && (!open || sponsors.length === 0)) return null;
  return {
    open,
    sponsors: open ? sponsors : [],
    leads: leads.map((lead) => ({ leadId: lead.id, sponsorId: lead.sponsorId, sponsorName: lead.sponsor.name, shareName: lead.sharesName, shareEmail: lead.sharesEmail, sharedAt: lead.consentAt.toISOString() })),
  };
}

/** Whether a ticket's registration could share at all (the ticket page hides the share list otherwise). */
export function ticketCanShare(rsvp: { status: string; guardianRsvpId: string | null; passId: string | null; eventId: string | null }) {
  return rsvp.eventId !== null && rsvp.status === RsvpStatus.CONFIRMED && rsvp.guardianRsvpId === null && rsvp.passId === null;
}

/* ---------- Sponsors: the portal ---------- */

/** Portal → Leads → Download: every lead of the contact's own sponsor as CSV, audited with the count only. */
export async function exportSponsorLeadsWithToken(rawToken: unknown, now: Date = new Date()): Promise<ActionResult<{ filename: string; csv: string; count: number }>> {
  if (!isSponsorPortalTokenShape(rawToken)) return fail(PORTAL_CLOSED);
  if (await isActionRateLimited("sponsorLeadExport", rawToken)) return fail("Too many downloads. Please try again shortly.");
  const contact = await sponsorContactForToken(rawToken, now);
  if (!contact) return fail(PORTAL_CLOSED);
  const { sponsor } = contact;
  const leads = await prisma.sponsorLead.findMany({ where: { sponsorId: sponsor.id }, orderBy: [{ consentAt: "asc" }, { id: "asc" }], take: EXPORT_MAX, select: leadRowSelect });
  const rows = leads.map(leadForSponsor);
  await recordAuditEvent({ action: "SPONSOR_LEADS_EXPORTED", organisationId: sponsor.event.organisationId, targetType: "EventSponsor", targetId: sponsor.id, metadata: { count: rows.length } });
  return { ok: true, data: { filename: sponsorLeadsFilename(sponsor.name, sponsor.event.title, now), csv: buildCsv(sponsorLeadsCsvRows(rows)), count: rows.length } };
}

/* ---------- Organisers (MANAGE_SPONSORS) ---------- */

async function organiserContext(userId: string | null, input: { organisationSlug: string; eventId: string }) {
  return eventWebsiteContextForUser(userId, input, EventPermission.MANAGE_SPONSORS);
}

async function lockSponsor(tx: Prisma.TransactionClient, sponsorId: string) {
  await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${sponsorId} FOR UPDATE`;
}

/**
 * Turn lead capture on (a new booth code, unless it already has one) or off
 * (the code is cleared, so a printed QR stops working). Leads already shared
 * stay with the sponsor until each guest withdraws.
 */
export async function setSponsorLeadCaptureForUser(userId: string | null, input: unknown): Promise<ActionResult<{ enabled: boolean }>> {
  const parsed = setSponsorLeadCaptureSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid lead capture setting.");
  const c = await organiserContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const { enabled } = parsed.data;
  const changed = await prisma.$transaction(async (tx) => {
    const sponsor = await tx.eventSponsor.findFirst({ where: { id: parsed.data.sponsorId, eventId: c.event.id }, select: { id: true } });
    if (!sponsor) return null;
    await lockSponsor(tx, sponsor.id);
    const current = await tx.eventSponsor.findUnique({ where: { id: sponsor.id }, select: { boothCode: true } });
    if (!current) return null;
    if (Boolean(current.boothCode) === enabled) return { id: sponsor.id, changed: false };
    await tx.eventSponsor.update({ where: { id: sponsor.id }, data: { boothCode: enabled ? generateSponsorBoothCode() : null } });
    await recordAuditEvent({ action: "SPONSOR_LEAD_CAPTURE_SET", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: sponsor.id, metadata: { enabled }, client: tx });
    return { id: sponsor.id, changed: true };
  });
  if (!changed) return fail("That sponsor is no longer on this event.");
  revalidatePath(`/dashboard/${c.org.slug}/event/${c.event.id}`);
  return { ok: true, data: { enabled } };
}

/** Replace a sponsor's booth code: the old QR stops working at once, leads stay. */
export async function replaceSponsorBoothCodeForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = replaceSponsorBoothCodeSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid sponsor.");
  const c = await organiserContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const outcome = await prisma.$transaction(async (tx) => {
    const sponsor = await tx.eventSponsor.findFirst({ where: { id: parsed.data.sponsorId, eventId: c.event.id }, select: { id: true } });
    if (!sponsor) return "missing" as const;
    await lockSponsor(tx, sponsor.id);
    const { count } = await tx.eventSponsor.updateMany({ where: { id: sponsor.id, boothCode: { not: null } }, data: { boothCode: generateSponsorBoothCode() } });
    if (count !== 1) return "off" as const;
    await recordAuditEvent({ action: "SPONSOR_BOOTH_CODE_REPLACED", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: sponsor.id, client: tx });
    return "ok" as const;
  });
  if (outcome === "missing") return fail("That sponsor is no longer on this event.");
  if (outcome === "off") return fail("Turn lead capture on first.");
  revalidatePath(`/dashboard/${c.org.slug}/event/${c.event.id}`);
  return { ok: true };
}
