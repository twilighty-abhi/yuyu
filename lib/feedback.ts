import "server-only";

import { Prisma, EventStatus, RegistrationFieldType, RsvpStatus, type EventPrivacyType } from "@prisma/client";
import crypto from "node:crypto";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { prisma } from "@/lib/db";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { resolvePublicEventAccessForUser } from "@/lib/publicEventAccess";
import { checkRateLimitById } from "@/lib/rateLimit";
import { readFeedbackCertificateClaim } from "@/lib/feedbackCertificateClaim";
import { enqueueFeedbackCertificateMail, FEEDBACK_CERTIFICATE_OUTBOX_KIND, isCertificateEligible } from "@/lib/feedbackCertificateMail";
import {
  isValidInternationalPhone,
  normalizeInternationalPhone,
  phoneValidationMessage,
} from "@/lib/phone";

const submissionSchema = z.object({
  orgSlug: z.string().trim().min(1).max(120),
  eventSlug: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(320).optional(),
  /** The registration's ticket token, from a personal feedback link (`?t=`). */
  ticketToken: z.string().trim().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
  answers: z.record(z.string().trim().min(1).max(64), z.unknown()).default({}),
}).strict().refine((value) => Object.keys(value.answers).length <= 100, { message: "Too many feedback answers." });

type AnswerRow = {
  fieldId: string;
  fieldKey: string;
  fieldLabel: string;
  fieldType: RegistrationFieldType;
  valueText?: string | null;
  valueBool?: boolean | null;
  valueNumber?: number | null;
  valueDate?: Date | null;
};

function optionsFromJson(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];
}

function validateAnswers(fields: Array<{ id: string; key: string; label: string; type: RegistrationFieldType; required: boolean; options: unknown }>, answers: Record<string, unknown>): { rows: AnswerRow[] } | { error: string } {
  const rows: AnswerRow[] = [];
  const fieldKeys = new Set(fields.map((field) => field.key));
  if (Object.keys(answers).some((key) => !fieldKeys.has(key))) return { error: "The feedback form has changed. Reload and try again." };
  for (const field of fields) {
    const raw = answers[field.key];
    const required = field.required;
    const text = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
    if (field.type === "CHECKBOX") {
      if (raw !== undefined && raw !== true && raw !== false && raw !== "on") return { error: `${field.label} has an invalid value.` };
      const value = raw === true || raw === "on";
      if (required && !value) return { error: `${field.label} must be checked.` };
      if (raw !== undefined) rows.push({ fieldId: field.id, fieldKey: field.key, fieldLabel: field.label, fieldType: field.type, valueBool: value });
      continue;
    }
    if (field.type === "MULTI_SELECT") {
      if (raw !== undefined && !Array.isArray(raw)) return { error: `${field.label} has an invalid value.` };
      const rawValues = Array.isArray(raw) ? raw : [];
      if (rawValues.length > 50 || rawValues.some((value) => typeof value !== "string" || value.length > 200)) return { error: `${field.label} has too many or invalid options.` };
      const values = [...new Set(rawValues.map((value) => (value as string).trim()).filter(Boolean))];
      if (required && values.length === 0) return { error: `${field.label} is required.` };
      const options = optionsFromJson(field.options);
      if (values.some((value) => options.length > 0 && !options.includes(value))) return { error: `${field.label} contains an invalid option.` };
      rows.push(...values.map((value) => ({ fieldId: field.id, fieldKey: field.key, fieldLabel: field.label, fieldType: field.type, valueText: value })));
      continue;
    }
    if (raw !== undefined && (field.type === "NUMBER" ? typeof raw !== "string" && typeof raw !== "number" : typeof raw !== "string")) {
      return { error: `${field.label} has an invalid value.` };
    }
    if (field.type === "NUMBER") {
      if (!text) { if (required) return { error: `${field.label} is required.` }; continue; }
      if (text.length > 100) return { error: `${field.label} must be a number.` };
      const value = Number(text);
      if (!Number.isFinite(value) || Math.abs(value) > 1_000_000_000_000_000) return { error: `${field.label} must be a number.` };
      rows.push({ fieldId: field.id, fieldKey: field.key, fieldLabel: field.label, fieldType: field.type, valueNumber: value });
      continue;
    }
    if (field.type === "DATE") {
      if (!text) { if (required) return { error: `${field.label} is required.` }; continue; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return { error: `${field.label} must be a valid date.` };
      const value = new Date(`${text}T00:00:00.000Z`);
      if (Number.isNaN(value.getTime()) || value.toISOString().slice(0, 10) !== text) return { error: `${field.label} must be a valid date.` };
      rows.push({ fieldId: field.id, fieldKey: field.key, fieldLabel: field.label, fieldType: field.type, valueDate: value });
      continue;
    }
    if (!text) { if (required) return { error: `${field.label} is required.` }; continue; }
    const maxTextLength = field.type === "TEXTAREA" ? 10_000 : field.type === "EMAIL" ? 320 : field.type === "PHONE" ? 40 : 500;
    if (text.length > maxTextLength) return { error: `${field.label} is too long.` };
    if (field.type === "EMAIL" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { error: `${field.label} must be a valid email.` };
    const phone = field.type === "PHONE" ? normalizeInternationalPhone(text) : null;
    if (phone !== null && !isValidInternationalPhone(phone)) return { error: phoneValidationMessage(field.label, phone) };
    if (field.type === "SELECT" || field.type === "RADIO") {
      const options = optionsFromJson(field.options);
      if (options.length > 0 && !options.includes(text)) return { error: `${field.label} must be one of the available options.` };
    }
    rows.push({ fieldId: field.id, fieldKey: field.key, fieldLabel: field.label, fieldType: field.type, valueText: phone ?? text });
  }
  return { rows };
}

/** What `canReachFeedbackForm` reads from an event row. */
export const feedbackAccessSelect = {
  id: true,
  organisationId: true,
  status: true,
  privacyType: true,
  page: { select: { isPublished: true } },
} satisfies Prisma.EventSelect;

type FeedbackAccessEvent = { id: string; organisationId: string; status: EventStatus; privacyType: EventPrivacyType; page: { isPublished: boolean } | null };

const TICKET_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * The confirmed registration of this event that a personal feedback link
 * (`?t=<ticket token>`) names, or null. The token is the guest's own bearer
 * capability, already sent to them with their ticket.
 */
export async function findFeedbackTicket(eventId: string, ticketToken: string | null | undefined, client: Pick<Prisma.TransactionClient, "rSVP"> = prisma) {
  const token = ticketToken?.trim();
  if (!token || !TICKET_TOKEN.test(token)) return null;
  return client.rSVP.findFirst({
    where: { eventId, checkInToken: token, status: RsvpStatus.CONFIRMED },
    select: { id: true, status: true, checkedInAt: true },
  });
}

/** The signed-in viewer's own confirmed registration for the event (not a group pass), or null. */
export async function findOwnFeedbackRegistration(eventId: string, viewerUserId: string | null | undefined, client: Pick<Prisma.TransactionClient, "rSVP"> = prisma) {
  if (!viewerUserId) return null;
  return client.rSVP.findFirst({
    where: { eventId, userId: viewerUserId, passId: null, status: RsvpStatus.CONFIRMED },
    select: { id: true, status: true, checkedInAt: true },
  });
}

/**
 * Whether this viewer may reach the event's public feedback form (the page,
 * the mobile form endpoint and the submission). It is the event page's own
 * decision, `resolvePublicEventAccessForUser`: the event is published, its
 * website is released, and an invite-only event opens only to a signed-in
 * invited viewer or an organiser of the event. Knowing the address is not an
 * invitation. A personal feedback link (`?t=`, the guest's ticket token for a
 * confirmed registration of this event) also opens it, so invited guests
 * without an account can answer. The form needs a PUBLISHED event for
 * everyone: there is no organiser preview of a draft's feedback form.
 */
export async function canReachFeedbackForm(viewerUserId: string | null, event: FeedbackAccessEvent, options: { ticketToken?: string | null } = {}): Promise<boolean> {
  if (event.status !== EventStatus.PUBLISHED) return false;
  if (options.ticketToken && await findFeedbackTicket(event.id, options.ticketToken)) return true;
  const access = await resolvePublicEventAccessForUser(viewerUserId, {
    organisationId: event.organisationId,
    eventId: event.id,
    status: event.status,
    privacyType: event.privacyType,
    websiteReleased: event.page?.isPublished ?? false,
  });
  return access.allowed;
}

/**
 * Who a certificate-mode form recognises without asking for an e-mail: the
 * guest of a personal feedback link, else the signed-in viewer's own
 * registration. "email" means the form asks for the address and answers
 * every address alike.
 */
export async function feedbackCertificateIdentity(eventId: string, input: { viewerUserId?: string | null; ticketToken?: string | null }): Promise<"ticket" | "account" | "email"> {
  if (await findFeedbackTicket(eventId, input.ticketToken)) return "ticket";
  if (await findOwnFeedbackRegistration(eventId, input.viewerUserId)) return "account";
  return "email";
}

const NOT_OPEN = "Feedback is not open for this event.";

/** What a submission returns: the certificate token when one was issued, and why not when the guest was identified but is not eligible. */
export type FeedbackSubmitResult = { certificateToken: string | null; certificateNotice?: "checked-in-only" };

/** How recently an unclaimed certificate link to the same mailbox for the same event stops another one being sent. */
const PENDING_LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

function mailboxKey(address: string, eventId: string) {
  return `mail:${crypto.createHash("sha256").update(address.trim().toLowerCase()).digest("hex").slice(0, 32)}:${eventId}`;
}

/**
 * Whether a certificate link sent to this mailbox for this event in the last
 * day is still unclaimed. Run for every typed address (a mailbox nobody
 * registered simply has no rows), so the work does not depend on a match.
 */
async function hasPendingCertificateLink(address: string, eventId: string) {
  const rows = await prisma.outboxMessage.findMany({
    where: { kind: FEEDBACK_CERTIFICATE_OUTBOX_KIND, createdAt: { gte: new Date(Date.now() - PENDING_LINK_WINDOW_MS) }, payload: { path: ["to"], equals: address } },
    select: { payload: true },
    take: 20,
  });
  const responseIds = rows.map((row) => (row.payload as { responseId?: unknown } | null)?.responseId).filter((id): id is string => typeof id === "string");
  if (responseIds.length === 0) return false;
  return (await prisma.eventFeedbackResponse.count({ where: { id: { in: responseIds }, rsvpId: null, form: { eventId } } })) > 0;
}

/**
 * Submit repeatable feedback. On a form without certificates every response
 * is anonymous. With certificates (docs/SECURITY.md, "Data privacy"):
 * - a personal feedback link (`ticketToken`) or the signed-in viewer's own
 *   registration identifies the guest: the response is linked and the
 *   certificate token is returned at once;
 *   An identified guest who may not have a certificate ("only for guests who
 *   checked in") keeps their feedback: it is stored without identity and the
 *   answer says why there is no certificate;
 * - otherwise the typed e-mail never identifies anyone. The answers are stored
 *   without identity, every address gets the same answer, and when the
 *   address belongs to an eligible registration, that address is sent a link
 *   to claim the certificate (`claimFeedbackCertificate`).
 *
 * `viewerUserId` is the signed-in caller (web session or mobile bearer), or
 * null. It decides access (`canReachFeedbackForm`) and the own-registration
 * case and is otherwise never stored. An event the caller may not see answers
 * exactly like an event that does not exist.
 */
export async function submitFeedback(input: unknown, options: { viewerUserId?: string | null } = {}): Promise<ActionResult<FeedbackSubmitResult>> {
  const parsed = submissionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Complete the feedback form and try again." };
  const viewerUserId = options.viewerUserId ?? null;
  const ticketToken = parsed.data.ticketToken ?? null;
  const event = await prisma.event.findFirst({
    where: { organisation: { slug: parsed.data.orgSlug }, slug: parsed.data.eventSlug, status: EventStatus.PUBLISHED },
    select: { ...feedbackAccessSelect, feedbackForm: { select: { id: true } } },
  });
  if (!event?.feedbackForm || !(await canReachFeedbackForm(viewerUserId, event, { ticketToken }))) return { ok: false, error: NOT_OPEN };
  const formId = event.feedbackForm.id;
  let createdResponseId: string | null = null;
  let mail: { to: string; responseId: string; rsvpId: string } | null = null;
  let mailTo: string | null = null;
  try {
    const result = await prisma.$transaction(async (tx): Promise<ActionResult<FeedbackSubmitResult>> => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "EventFeedbackForm" WHERE "id" = ${formId} FOR UPDATE`;
      const currentEvent = await tx.event.findUnique({ where: { id: event.id }, select: { status: true } });
      const form = await tx.eventFeedbackForm.findUnique({
        where: { id: formId },
        include: { fields: { orderBy: { sortOrder: "asc" } } },
      });
      if (currentEvent?.status !== EventStatus.PUBLISHED || !form?.isOpen) return { ok: false, error: NOT_OPEN };
      const normalized = validateAnswers(form.fields, parsed.data.answers);
      if ("error" in normalized) return { ok: false, error: normalized.error };
      let rsvpId: string | null = null;
      let emailMatch: { id: string; to: string } | null = null;
      let certificateNotice: FeedbackSubmitResult["certificateNotice"];
      if (form.certificateEnabled) {
        const identified = ticketToken
          ? await findFeedbackTicket(event.id, ticketToken, tx)
          : await findOwnFeedbackRegistration(event.id, viewerUserId, tx);
        if (ticketToken && !identified) return { ok: false, error: "This personal feedback link no longer works. Open the link from your ticket or your latest email." };
        if (identified) {
          // The switch limits certificates, never feedback: keep the answers, without identity.
          if (isCertificateEligible(identified, form)) rsvpId = identified.id;
          else certificateNotice = "checked-in-only";
        } else {
          const email = parsed.data.email?.trim().toLowerCase();
          if (!email) return { ok: false, error: "Enter the email you registered with, so we can send you the certificate." };
          emailMatch = await eligibleRegistrationByEmail(tx, event.id, email, form);
          // The mailbox the link would go to: the registration's own address, else the typed one (never mailed).
          mailTo = emailMatch?.to ?? email;
        }
      }
      const certificateToken = rsvpId ? crypto.randomBytes(32).toString("hex") : null;
      const created = await tx.eventFeedbackResponse.create({
        data: {
          formId: form.id,
          rsvpId,
          certificateToken,
          certificateTemplate: certificateToken && form.certificateTemplate ? form.certificateTemplate as Prisma.InputJsonValue : Prisma.DbNull,
          answers: { create: normalized.rows },
        },
        select: { id: true },
      });
      createdResponseId = created.id;
      if (emailMatch) mail = { to: emailMatch.to, responseId: created.id, rsvpId: emailMatch.id };
      return { ok: true, data: certificateNotice ? { certificateToken, certificateNotice } : { certificateToken } };
    });
    if (result.ok && createdResponseId) emitWebhookEvent({ type: "feedback.submitted", feedbackResponseId: createdResponseId });
    // The same steps for every address, so neither the answer nor its timing
    // says whether the address is registered. No new link while one sent in
    // the last day is unclaimed, and at most three a day per mailbox and
    // event, so the form cannot be used to flood someone's inbox.
    if (result.ok && mailTo) {
      const pendingLink = await hasPendingCertificateLink(mailTo, event.id).catch(() => true);
      const allowed = !pendingLink && await checkRateLimitById("certificateMail", mailboxKey(mailTo, event.id)).catch(() => false);
      const queued = mail as { to: string; responseId: string; rsvpId: string } | null;
      if (allowed && queued) await enqueueFeedbackCertificateMail(prisma, queued).catch(() => console.error("[feedback] certificate email could not be queued"));
    }
    return result;
  } catch {
    console.error("[feedback] submission failed");
    return { ok: false, error: "Could not submit feedback. Please try again." };
  }
}

/**
 * The registration a typed address belongs to when it may have a
 * certificate, or null. Event-group passes (docs/EVENT_GROUPS.md): one
 * contact's address can belong to several people, each with their own
 * certificate. An own registration wins; a single pass registration is
 * unambiguous; with several, the address can't say whose certificate it is.
 * The link always goes to the registration's own address.
 */
export async function eligibleRegistrationByEmail(tx: Prisma.TransactionClient, eventId: string, email: string, form: { certificateRequiresCheckIn: boolean }) {
  const byEmail = {
    eventId,
    status: RsvpStatus.CONFIRMED,
    OR: [
      { guestEmail: { equals: email, mode: "insensitive" as const } },
      { user: { is: { email: { equals: email, mode: "insensitive" as const } } } },
    ],
  };
  const select = { id: true, status: true, checkedInAt: true, guestEmail: true, user: { select: { email: true } } } as const;
  // Never a child's registration: children a parent registered share the
  // parent's email (docs/FEATURES.md, "Registering children"), and the
  // certificate is for the person who owns the address.
  const own = await tx.rSVP.findFirst({ where: { ...byEmail, passId: null, NOT: { attendeeKey: { startsWith: "child:" } } }, select });
  // On an event group, the booking contact's own pass, never a child's: a
  // parent and the children they registered share the contact's email.
  const passes = own ? [] : await tx.rSVP.findMany({ where: { ...byEmail, passId: { not: null }, pass: { isChild: false } }, select, take: 2 });
  const rsvp = own ?? (passes.length === 1 ? passes[0]! : null);
  if (!rsvp || !isCertificateEligible(rsvp, form)) return null;
  const to = rsvp.user?.email?.trim() || rsvp.guestEmail?.trim();
  return to ? { id: rsvp.id, to } : null;
}

/**
 * Claim the certificate for an anonymous response from the e-mailed link
 * (`lib/feedbackCertificateClaim.ts`). Opening the link proves control of
 * the registration's inbox; the guest confirms on the page before the
 * response is linked to their registration. Claiming again returns the same
 * certificate.
 */
export async function claimFeedbackCertificate(claimValue: unknown): Promise<ActionResult<{ certificateToken: string }>> {
  const expired = { ok: false as const, error: "This certificate link has expired or no longer works. Send the feedback form again to get a new one." };
  const claim = readFeedbackCertificateClaim(claimValue);
  if (!claim) return expired;
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventFeedbackResponse" WHERE "id" = ${claim.responseId} FOR UPDATE`;
      const response = await tx.eventFeedbackResponse.findUnique({
        where: { id: claim.responseId },
        select: { id: true, rsvpId: true, certificateToken: true, form: { select: { eventId: true, certificateEnabled: true, certificateRequiresCheckIn: true, certificateTemplate: true } } },
      });
      if (!response) return expired;
      if (response.rsvpId === claim.rsvpId && response.certificateToken) return { ok: true, data: { certificateToken: response.certificateToken } };
      if (response.rsvpId || response.certificateToken || !response.form.certificateEnabled) return expired;
      const rsvp = await tx.rSVP.findUnique({ where: { id: claim.rsvpId }, select: { eventId: true, status: true, checkedInAt: true } });
      if (!rsvp || rsvp.eventId !== response.form.eventId || !isCertificateEligible(rsvp, response.form)) return expired;
      const certificateToken = crypto.randomBytes(32).toString("hex");
      await tx.eventFeedbackResponse.update({
        where: { id: response.id },
        data: {
          rsvpId: claim.rsvpId,
          certificateToken,
          certificateTemplate: response.form.certificateTemplate ? response.form.certificateTemplate as Prisma.InputJsonValue : Prisma.DbNull,
        },
      });
      return { ok: true, data: { certificateToken } };
    });
  } catch {
    console.error("[feedback] certificate claim failed");
    return { ok: false, error: "Could not get the certificate. Please try again." };
  }
}
