import "server-only";

import { Prisma, RegistrationFieldType, type ProposalLevel, type SpeakerCallStatus, type SpeakerProposalStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { enqueueProposalReceived } from "@/lib/outbox";
import { canManageEvents, getMembership } from "@/lib/permissions";
import { resolvePublicEventAccessForUser } from "@/lib/publicEventAccess";
import { fieldSettingsSchema, fieldTypeMeta, generateFieldKey, resolveShowIfRule, settingsForType, toFieldDefinition, type FieldSettings } from "@/lib/registrationFields";
import { validateAndNormalizeAnswers } from "@/lib/rsvpCore";
import {
  COUNTED_PROPOSAL_STATUSES,
  DEFAULT_CALL_FORMATS,
  EDITABLE_PROPOSAL_STATUSES,
  MAX_CALL_QUESTIONS,
  MAX_FORMATS,
  callAcceptsProposals,
  callFormatSchema,
  callPhase,
  callSettingsSchema,
  newProposalSchema,
  proposalContentSchema,
  proposalSubmitterSchema,
  type CallPhase,
  type ProposalContentInput,
} from "@/lib/speakerCall";
import { canRespondToProposal } from "@/lib/proposalDecisions";
import { generateProposalManageToken, hashProposalManageToken, isProposalTokenShape } from "@/lib/speakerCallTokens";

/*
 * Call for speakers, part 1 (docs/SPEAKER_CALL.md, roadmap 4.4): the call's
 * settings, formats and questions (owners and admins: `events.manage`), and
 * the public proposal form with its manage link. Shared by the thin Server
 * Actions in app/actions/speaker-call.ts (organisers) and
 * app/actions/speaker-proposals.ts (speakers), which own rate limiting and
 * revalidation.
 *
 * Every write that depends on the call's state or on how many proposals a
 * person has takes the `SpeakerCall` row lock first, so two submissions from
 * one person cannot both pass the "proposals per person" count, and an edit
 * never lands after the call closed.
 *
 * Never log, audit or put in an error: the manage token, the email address
 * or the proposal text. Audit rows carry ids and counts only.
 */

export const SPEAKER_CALL_AUDIT = {
  created: "SPEAKER_CALL_CREATED",
  updated: "SPEAKER_CALL_UPDATED",
  statusChanged: "SPEAKER_CALL_STATUS_CHANGED",
  formatSaved: "SPEAKER_CALL_FORMAT_SAVED",
  formatRemoved: "SPEAKER_CALL_FORMAT_REMOVED",
  fieldSaved: "SPEAKER_CALL_FIELD_SAVED",
  fieldDeleted: "SPEAKER_CALL_FIELD_DELETED",
  proposalSubmitted: "SPEAKER_PROPOSAL_SUBMITTED",
  proposalUpdated: "SPEAKER_PROPOSAL_UPDATED",
  proposalWithdrawn: "SPEAKER_PROPOSAL_WITHDRAWN",
} as const;

/** A refusal whose message is safe to show (thrown inside a transaction to roll it back). */
class CallRefusal extends Error {}

const NO_PERMISSION = "Only owners, admins and roles that manage every event can run the call for speakers.";
const NO_CALL = "Set up the call for speakers first.";
const CALL_NOT_OPEN = "This call for speakers isn't taking proposals right now.";
const PROPOSAL_LOCKED = "This proposal can no longer be changed.";

const id = z.string().trim().min(1).max(64);
const organiserTarget = z.object({ organisationSlug: z.string().trim().min(1).max(128), eventId: id });

/* ---------- Organiser side ---------- */

type OrganiserContext = { userId: string; org: { id: string; slug: string }; event: { id: string; slug: string; timezone: string } };

/** A member of the event's organisation holding `events.manage`, or null. Never a co-organiser grant. */
export async function speakerCallOrganiser(actorUserId: string | null, input: { organisationSlug: string; eventId: string }): Promise<OrganiserContext | null> {
  if (!actorUserId) return null;
  const org = await prisma.organisation.findUnique({ where: { slug: input.organisationSlug }, select: { id: true, slug: true } });
  if (!org) return null;
  if (!canManageEvents(await getMembership(actorUserId, org.id))) return null;
  const event = await prisma.event.findFirst({ where: { id: input.eventId, organisationId: org.id }, select: { id: true, slug: true, timezone: true } });
  return event ? { userId: actorUserId, org, event } : null;
}

async function lockCall(tx: Prisma.TransactionClient, eventId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string; status: SpeakerCallStatus; opensAt: Date | null; closesAt: Date | null; maxProposalsPerPerson: number }>>`
    SELECT "id", "status", "opensAt", "closesAt", "maxProposalsPerPerson" FROM "SpeakerCall" WHERE "eventId" = ${eventId} FOR UPDATE`;
  return rows[0] ?? null;
}

async function lockCallById(tx: Prisma.TransactionClient, callId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string; status: SpeakerCallStatus; opensAt: Date | null; closesAt: Date | null; maxProposalsPerPerson: number }>>`
    SELECT "id", "status", "opensAt", "closesAt", "maxProposalsPerPerson" FROM "SpeakerCall" WHERE "id" = ${callId} FOR UPDATE`;
  return rows[0] ?? null;
}

function refusal(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof CallRefusal) return { ok: false, error: error.message };
  console.error("[speaker-call] change failed", { error: error instanceof Error ? error.name : "unknown" });
  return { ok: false, error: fallback };
}

async function audit(ctx: OrganiserContext, action: string, targetType: string, targetId: string, metadata: Record<string, string | number | boolean | null> = {}) {
  await recordAuditEvent({ action, actorUserId: ctx.userId, organisationId: ctx.org.id, targetType, targetId, metadata: { eventId: ctx.event.id, ...metadata } });
}

/** Starts the event's call (a draft with the default formats). Idempotent. */
export async function createSpeakerCall(actorUserId: string | null, input: unknown): Promise<ActionResult<{ callId: string }>> {
  const parsed = organiserTarget.strict().safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const existing = await prisma.speakerCall.findUnique({ where: { eventId: ctx.event.id }, select: { id: true } });
  if (existing) return { ok: true, data: { callId: existing.id } };
  try {
    const call = await prisma.speakerCall.create({
      data: {
        eventId: ctx.event.id,
        formats: { create: DEFAULT_CALL_FORMATS.map((format, index) => ({ ...format, sortOrder: index + 1 })) },
      },
      select: { id: true },
    });
    await audit(ctx, SPEAKER_CALL_AUDIT.created, "SpeakerCall", call.id);
    return { ok: true, data: { callId: call.id } };
  } catch (error) {
    // Two organisers pressing "Start" at once: the unique eventId keeps one call.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const call = await prisma.speakerCall.findUnique({ where: { eventId: ctx.event.id }, select: { id: true } });
      if (call) return { ok: true, data: { callId: call.id } };
    }
    return refusal(error, "Could not start the call. Please try again.");
  }
}

const settingsInput = organiserTarget.extend({ settings: z.unknown() }).strict();

export async function saveSpeakerCallSettings(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const target = settingsInput.safeParse(input);
  if (!target.success) return { ok: false, error: "Invalid request." };
  const parsed = callSettingsSchema.safeParse(target.data.settings);
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      (fieldErrors[key] ??= []).push(issue.message);
    }
    return { ok: false, error: "Check the highlighted settings.", fieldErrors };
  }
  const ctx = await speakerCallOrganiser(actorUserId, target.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const call = await prisma.speakerCall.findUnique({ where: { eventId: ctx.event.id }, select: { id: true } });
  if (!call) return { ok: false, error: NO_CALL };
  const settings = parsed.data;
  await prisma.speakerCall.update({
    where: { id: call.id },
    data: { intro: settings.intro, opensAt: settings.opensAt, closesAt: settings.closesAt, anonymousReview: settings.anonymousReview, maxProposalsPerPerson: settings.maxProposalsPerPerson },
  });
  await audit(ctx, SPEAKER_CALL_AUDIT.updated, "SpeakerCall", call.id, {
    anonymousReview: settings.anonymousReview,
    maxProposalsPerPerson: settings.maxProposalsPerPerson,
    hasWindow: Boolean(settings.opensAt || settings.closesAt),
  });
  return { ok: true };
}

const statusInput = organiserTarget.extend({ status: z.enum(["DRAFT", "OPEN", "CLOSED"]) }).strict();

/**
 * Opens, closes or reopens the call, or takes it back to a draft. Opening
 * needs at least one format; a call that has proposals can't go back to a
 * draft (it would hide the page their links point at).
 */
export async function setSpeakerCallStatus(actorUserId: string | null, input: unknown): Promise<ActionResult<{ status: SpeakerCallStatus }>> {
  const parsed = statusInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const status = parsed.data.status;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const call = await lockCall(tx, ctx.event.id);
      if (!call) throw new CallRefusal(NO_CALL);
      if (call.status === status) return { id: call.id, changed: false, from: call.status };
      if (status === "OPEN") {
        const formats = await tx.speakerCallFormat.count({ where: { callId: call.id, archivedAt: null } });
        if (formats === 0) throw new CallRefusal("Add at least one format before opening the call.");
      }
      if (status === "DRAFT") {
        const proposals = await tx.speakerProposal.count({ where: { callId: call.id } });
        if (proposals > 0) throw new CallRefusal("A call that has proposals can't go back to a draft. Close it instead.");
      }
      await tx.speakerCall.update({ where: { id: call.id }, data: { status } });
      return { id: call.id, changed: true, from: call.status };
    });
    if (result.changed) await audit(ctx, SPEAKER_CALL_AUDIT.statusChanged, "SpeakerCall", result.id, { from: result.from, to: status });
    return { ok: true, data: { status } };
  } catch (error) {
    return refusal(error, "Could not change the call. Please try again.");
  }
}

const formatInput = organiserTarget.extend({ formatId: id.optional(), format: z.unknown() }).strict();

export async function saveSpeakerCallFormat(actorUserId: string | null, input: unknown): Promise<ActionResult<{ formatId: string }>> {
  const target = formatInput.safeParse(input);
  if (!target.success) return { ok: false, error: "Invalid request." };
  const parsed = callFormatSchema.safeParse(target.data.format);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the format." };
  const ctx = await speakerCallOrganiser(actorUserId, target.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const formatId = target.data.formatId;
  try {
    const saved = await prisma.$transaction(async (tx) => {
      const call = await lockCall(tx, ctx.event.id);
      if (!call) throw new CallRefusal(NO_CALL);
      if (formatId) {
        const updated = await tx.speakerCallFormat.updateMany({ where: { id: formatId, callId: call.id }, data: parsed.data });
        if (updated.count !== 1) throw new CallRefusal("Format not found.");
        return formatId;
      }
      const count = await tx.speakerCallFormat.count({ where: { callId: call.id } });
      if (count >= MAX_FORMATS) throw new CallRefusal(`A call can have up to ${MAX_FORMATS} formats.`);
      const max = await tx.speakerCallFormat.aggregate({ where: { callId: call.id }, _max: { sortOrder: true } });
      const created = await tx.speakerCallFormat.create({ data: { callId: call.id, ...parsed.data, sortOrder: (max._max.sortOrder ?? 0) + 1 }, select: { id: true } });
      return created.id;
    });
    await audit(ctx, SPEAKER_CALL_AUDIT.formatSaved, "SpeakerCallFormat", saved, { created: !formatId });
    return { ok: true, data: { formatId: saved } };
  } catch (error) {
    return refusal(error, "Could not save the format. Please try again.");
  }
}

const formatTarget = organiserTarget.extend({ formatId: id }).strict();

/**
 * Removes a format: deleted when no proposal chose it, archived (hidden
 * from the form, kept on its proposals) otherwise. An open call keeps at
 * least one format.
 */
export async function removeSpeakerCallFormat(actorUserId: string | null, input: unknown): Promise<ActionResult<{ archived: boolean }>> {
  const parsed = formatTarget.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  try {
    const archived = await prisma.$transaction(async (tx) => {
      const call = await lockCall(tx, ctx.event.id);
      if (!call) throw new CallRefusal(NO_CALL);
      const format = await tx.speakerCallFormat.findFirst({ where: { id: parsed.data.formatId, callId: call.id }, select: { id: true, archivedAt: true } });
      if (!format) throw new CallRefusal("Format not found.");
      if (format.archivedAt) return true;
      if (call.status === "OPEN") {
        const active = await tx.speakerCallFormat.count({ where: { callId: call.id, archivedAt: null } });
        if (active <= 1) throw new CallRefusal("An open call needs at least one format.");
      }
      const used = await tx.speakerProposal.count({ where: { formatId: format.id } });
      if (used > 0) {
        await tx.speakerCallFormat.update({ where: { id: format.id }, data: { archivedAt: new Date() } });
        return true;
      }
      await tx.speakerCallFormat.delete({ where: { id: format.id } });
      return false;
    });
    await audit(ctx, SPEAKER_CALL_AUDIT.formatRemoved, "SpeakerCallFormat", parsed.data.formatId, { archived });
    return { ok: true, data: { archived } };
  } catch (error) {
    return refusal(error, "Could not remove the format. Please try again.");
  }
}

export async function restoreSpeakerCallFormat(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = formatTarget.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  // Under the call's row lock, like submissions and edits, so a proposal never sees a format change mid-write.
  const updated = await prisma.$transaction(async (tx) => {
    await lockCall(tx, ctx.event.id);
    return tx.speakerCallFormat.updateMany({ where: { id: parsed.data.formatId, call: { eventId: ctx.event.id } }, data: { archivedAt: null } });
  });
  if (updated.count !== 1) return { ok: false, error: "Format not found." };
  await audit(ctx, SPEAKER_CALL_AUDIT.formatSaved, "SpeakerCallFormat", parsed.data.formatId, { restored: true });
  return { ok: true };
}

const reorderInput = organiserTarget
  .extend({ ids: z.array(id).min(1).max(200).refine((ids) => new Set(ids).size === ids.length, "Each item once.") })
  .strict();

export async function reorderSpeakerCallFormats(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = reorderInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  try {
    await prisma.$transaction(async (tx) => {
      const call = await lockCall(tx, ctx.event.id);
      if (!call) throw new CallRefusal(NO_CALL);
      const existing = await tx.speakerCallFormat.findMany({ where: { callId: call.id }, select: { id: true } });
      const known = new Set(existing.map((row) => row.id));
      if (existing.length !== parsed.data.ids.length || parsed.data.ids.some((formatId) => !known.has(formatId))) throw new CallRefusal("The formats changed. Reload and try again.");
      for (const [index, formatId] of parsed.data.ids.entries()) await tx.speakerCallFormat.update({ where: { id: formatId }, data: { sortOrder: index + 1 } });
    });
    return { ok: true };
  } catch (error) {
    return refusal(error, "Could not reorder the formats. Please try again.");
  }
}

/* ---------- Questions (the registration question builder) ---------- */

const NEEDS_OPTIONS: readonly RegistrationFieldType[] = [RegistrationFieldType.SELECT, RegistrationFieldType.MULTI_SELECT, RegistrationFieldType.RADIO];

const fieldInput = organiserTarget
  .extend({
    fieldId: id.optional(),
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

export async function saveSpeakerCallField(actorUserId: string | null, input: unknown): Promise<ActionResult<{ fieldId: string }>> {
  const parsed = fieldInput.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) (fieldErrors[String(issue.path[0] ?? "form")] ??= []).push(issue.message);
    return { ok: false, error: "Invalid input.", fieldErrors };
  }
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  const { fieldId, label, type, required, helpText, placeholder } = parsed.data;
  const needsOptions = NEEDS_OPTIONS.includes(type);
  if (needsOptions && parsed.data.options.length === 0) return { ok: false, error: "Add at least one choice." };
  const settings: FieldSettings = settingsForType(type, parsed.data.settings);
  try {
    const savedId = await prisma.$transaction(async (tx) => {
      const call = await lockCall(tx, ctx.event.id);
      if (!call) throw new CallRefusal(NO_CALL);
      const siblings = await tx.speakerCallField.findMany({ where: { callId: call.id }, select: { id: true, key: true, type: true, options: true, sortOrder: true } });
      if (fieldId && !siblings.some((field) => field.id === fieldId)) throw new CallRefusal("Question not found.");
      if (!fieldId && siblings.length >= MAX_CALL_QUESTIONS) throw new CallRefusal(`A call can ask up to ${MAX_CALL_QUESTIONS} questions.`);
      if (settings.showIf) {
        const rule = resolveShowIfRule(settings.showIf, siblings, fieldId);
        if (!rule.ok) throw new CallRefusal(rule.error);
        settings.showIf = rule.showIf;
      }
      const data = {
        label,
        type,
        required,
        options: needsOptions ? parsed.data.options : [],
        helpText,
        placeholder: fieldTypeMeta(type).isText ? placeholder : "",
        settings,
      };
      if (fieldId) {
        // The key stays fixed so existing answers keep their question.
        await tx.speakerCallField.update({ where: { id: fieldId }, data });
        return fieldId;
      }
      const sortOrder = Math.max(0, ...siblings.map((field) => field.sortOrder)) + 1;
      const requested = parsed.data.key?.trim();
      const taken = siblings.map((field) => field.key);
      const key = requested && !taken.includes(requested) ? requested : generateFieldKey(label, taken);
      const created = await tx.speakerCallField.create({ data: { callId: call.id, key, sortOrder, ...data }, select: { id: true } });
      return created.id;
    });
    await audit(ctx, SPEAKER_CALL_AUDIT.fieldSaved, "SpeakerCallField", savedId, { created: !fieldId });
    return { ok: true, data: { fieldId: savedId } };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { ok: false, error: "That question already exists. Try again." };
    return refusal(error, "Could not save the question.");
  }
}

const fieldTarget = organiserTarget.extend({ fieldId: id }).strict();

export async function deleteSpeakerCallField(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = fieldTarget.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  // Under the call's row lock: a submission or edit holding it has already read
  // the questions, and its answers must not lose their question mid-write.
  const deleted = await prisma.$transaction(async (tx) => {
    await lockCall(tx, ctx.event.id);
    return tx.speakerCallField.deleteMany({ where: { id: parsed.data.fieldId, call: { eventId: ctx.event.id } } });
  });
  if (deleted.count !== 1) return { ok: false, error: "Question not found." };
  await audit(ctx, SPEAKER_CALL_AUDIT.fieldDeleted, "SpeakerCallField", parsed.data.fieldId);
  return { ok: true };
}

export async function reorderSpeakerCallFields(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = reorderInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const ctx = await speakerCallOrganiser(actorUserId, parsed.data);
  if (!ctx) return { ok: false, error: NO_PERMISSION };
  try {
    await prisma.$transaction(async (tx) => {
      const call = await lockCall(tx, ctx.event.id);
      if (!call) throw new CallRefusal(NO_CALL);
      const existing = await tx.speakerCallField.findMany({ where: { callId: call.id }, select: { id: true } });
      const known = new Set(existing.map((row) => row.id));
      if (existing.length !== parsed.data.ids.length || parsed.data.ids.some((fieldId) => !known.has(fieldId))) throw new CallRefusal("The questions changed. Reload and try again.");
      for (const [index, fieldId] of parsed.data.ids.entries()) await tx.speakerCallField.update({ where: { id: fieldId }, data: { sortOrder: index + 1 } });
    });
    return { ok: true };
  } catch (error) {
    return refusal(error, "Could not reorder the questions.");
  }
}

/* ---------- Organiser view ---------- */

export type OrganiserSpeakerCall = {
  id: string;
  status: SpeakerCallStatus;
  phase: CallPhase;
  opensAt: Date | null;
  closesAt: Date | null;
  intro: string;
  anonymousReview: boolean;
  maxProposalsPerPerson: number;
  formats: Array<{ id: string; name: string; durationMinutes: number; description: string; archived: boolean; proposals: number }>;
  fields: Array<ReturnType<typeof toFieldRow>>;
  counts: Record<SpeakerProposalStatus, number>;
  total: number;
};

function toFieldRow(field: { id: string; key: string; label: string; type: RegistrationFieldType; required: boolean; sortOrder: number; options: Prisma.JsonValue; helpText: string; placeholder: string; settings: Prisma.JsonValue }) {
  const definition = toFieldDefinition(field);
  return { id: field.id, key: field.key, label: field.label, type: field.type, required: field.required, sortOrder: field.sortOrder, options: definition.options, helpText: definition.helpText, placeholder: definition.placeholder, settings: definition.settings };
}

/** The call as the organiser page shows it. Call only after `speakerCallOrganiser` (or the page guard) passed. */
export async function loadSpeakerCallForOrganiser(eventId: string, now: Date = new Date()): Promise<OrganiserSpeakerCall | null> {
  const call = await prisma.speakerCall.findUnique({
    where: { eventId },
    include: {
      formats: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], include: { _count: { select: { proposals: true } } } },
      fields: { orderBy: { sortOrder: "asc" } },
    },
  });
  if (!call) return null;
  const grouped = await prisma.speakerProposal.groupBy({ by: ["status"], where: { callId: call.id }, _count: { _all: true } });
  const counts = { DRAFT: 0, SUBMITTED: 0, WITHDRAWN: 0, ACCEPTED: 0, WAITLISTED: 0, REJECTED: 0, CONFIRMED: 0, DECLINED: 0 } satisfies Record<SpeakerProposalStatus, number>;
  for (const row of grouped) counts[row.status] = row._count._all;
  return {
    id: call.id,
    status: call.status,
    phase: callPhase(call, now),
    opensAt: call.opensAt,
    closesAt: call.closesAt,
    intro: call.intro,
    anonymousReview: call.anonymousReview,
    maxProposalsPerPerson: call.maxProposalsPerPerson,
    formats: call.formats.map((format) => ({ id: format.id, name: format.name, durationMinutes: format.durationMinutes, description: format.description, archived: Boolean(format.archivedAt), proposals: format._count.proposals })),
    fields: call.fields.map(toFieldRow),
    counts,
    total: grouped.reduce((sum, row) => sum + row._count._all, 0),
  };
}

/* ---------- Speaker side ---------- */

type StoredAnswer = { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null; field: { key: string; type: RegistrationFieldType } };

/** Saved answers as the question form holds them (MULTI_SELECT as a list, dates as YYYY-MM-DD). */
export function answersRecord(rows: readonly StoredAnswer[]): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const row of rows) {
    const key = row.field.key;
    if (row.field.type === RegistrationFieldType.MULTI_SELECT) {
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

const proposalContentSelect = {
  id: true,
  title: true,
  formatId: true,
  level: true,
  abstract: true,
  details: true,
  status: true,
  submittedAt: true,
  updatedAt: true,
  submitterName: true,
  format: { select: { name: true } },
  speakers: { orderBy: { sortOrder: "asc" as const }, select: { name: true, email: true } },
  answers: { select: { valueText: true, valueBool: true, valueNumber: true, valueDate: true, field: { select: { key: true, type: true } } } },
} satisfies Prisma.SpeakerProposalSelect;

type ProposalContentRow = Prisma.SpeakerProposalGetPayload<{ select: typeof proposalContentSelect }>;

export type ProposalView = {
  id: string;
  title: string;
  formatId: string | null;
  formatName: string | null;
  level: ProposalLevel | null;
  abstract: string;
  details: string;
  status: SpeakerProposalStatus;
  submittedAt: Date | null;
  submitterName: string;
  coSpeakers: Array<{ name: string; email: string | null }>;
  answers: Record<string, unknown>;
};

function toProposalView(row: ProposalContentRow): ProposalView {
  return {
    id: row.id,
    title: row.title,
    formatId: row.formatId,
    formatName: row.format?.name ?? null,
    level: row.level,
    abstract: row.abstract,
    details: row.details,
    status: row.status,
    submittedAt: row.submittedAt,
    submitterName: row.submitterName,
    coSpeakers: row.speakers.map((speaker) => ({ name: speaker.name, email: speaker.email })),
    answers: answersRecord(row.answers),
  };
}

const publicCallInclude = {
  formats: { where: { archivedAt: null }, orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }], select: { id: true, name: true, durationMinutes: true, description: true } },
  fields: { orderBy: { sortOrder: "asc" as const } },
} satisfies Prisma.SpeakerCallInclude;

export type PublicSpeakerCall = {
  organisation: { id: string; slug: string; name: string };
  event: { id: string; title: string; slug: string; timezone: string; startDateTime: Date; endDateTime: Date; accentColor: string | null };
  call: { id: string; phase: CallPhase; intro: string; opensAt: Date | null; closesAt: Date | null; maxProposalsPerPerson: number };
  formats: Array<{ id: string; name: string; durationMinutes: number; description: string }>;
  fields: Array<ReturnType<typeof toFieldDefinition>>;
  /** An organiser looking at a call or event page that isn't public yet. */
  preview: boolean;
  viewer: { name: string; email: string } | null;
  /** The signed-in viewer's own proposals in this call. */
  ownProposals: ProposalView[];
};

/**
 * Proposals a signed-in person may see and manage: their own, and ones sent
 * signed out to their verified address. A proposal sent from an account
 * belongs to that account alone, so whoever later verifies the same address
 * on another account never reaches it.
 */
async function ownProposalWhere(userId: string): Promise<Prisma.SpeakerProposalWhereInput> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true } });
  const verified = user?.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  return verified ? { OR: [{ userId }, { userId: null, submitterEmail: verified }] } : { userId };
}

/** The public call page, or null when the event or call isn't visible to this viewer. */
export async function loadPublicSpeakerCall(orgSlug: string, eventSlug: string, viewerUserId: string | null, now: Date = new Date()): Promise<PublicSpeakerCall | null> {
  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, slug: true, name: true } });
  if (!organisation) return null;
  const event = await prisma.event.findUnique({
    where: { organisationId_slug: { organisationId: organisation.id, slug: eventSlug } },
    select: { id: true, title: true, slug: true, timezone: true, startDateTime: true, endDateTime: true, status: true, privacyType: true, page: { select: { isPublished: true, accentColor: true } }, speakerCall: { include: publicCallInclude } },
  });
  if (!event?.speakerCall) return null;
  const access = await resolvePublicEventAccessForUser(viewerUserId, { organisationId: organisation.id, eventId: event.id, status: event.status, privacyType: event.privacyType, websiteReleased: event.page?.isPublished ?? false });
  if (!access.allowed) return null;
  const call = event.speakerCall;
  if (call.status === "DRAFT" && !access.preview) return null;
  let viewer: PublicSpeakerCall["viewer"] = null;
  let ownProposals: ProposalView[] = [];
  if (viewerUserId) {
    const user = await prisma.user.findUnique({ where: { id: viewerUserId }, select: { name: true, email: true } });
    if (user?.email) viewer = { name: user.name?.trim() ?? "", email: user.email.toLowerCase() };
    const rows = await prisma.speakerProposal.findMany({ where: { callId: call.id, ...(await ownProposalWhere(viewerUserId)) }, orderBy: { createdAt: "asc" }, take: 50, select: proposalContentSelect });
    ownProposals = rows.map(toProposalView);
  }
  return {
    organisation: { id: organisation.id, slug: organisation.slug, name: organisation.name },
    event: { id: event.id, title: event.title, slug: event.slug, timezone: event.timezone, startDateTime: event.startDateTime, endDateTime: event.endDateTime, accentColor: event.page?.accentColor ?? null },
    call: { id: call.id, phase: callPhase(call, now), intro: call.intro, opensAt: call.opensAt, closesAt: call.closesAt, maxProposalsPerPerson: call.maxProposalsPerPerson },
    formats: call.formats,
    fields: call.fields.map((field) => toFieldDefinition(field)),
    preview: access.preview,
    viewer,
    ownProposals,
  };
}

type CallForWrite = {
  formats: Array<{ id: string }>;
  fields: Array<{ id: string; key: string; label: string; type: RegistrationFieldType; required: boolean; options: Prisma.JsonValue; settings: Prisma.JsonValue }>;
};

async function loadCallForWrite(tx: Prisma.TransactionClient, callId: string): Promise<CallForWrite> {
  const [formats, fields] = await Promise.all([
    tx.speakerCallFormat.findMany({ where: { callId, archivedAt: null }, select: { id: true } }),
    tx.speakerCallField.findMany({ where: { callId }, orderBy: { sortOrder: "asc" }, select: { id: true, key: true, label: true, type: true, required: true, options: true, settings: true } }),
  ]);
  return { formats, fields };
}

/** Checks the format and answers against the call; throws a CallRefusal with the message to show. */
function checkContent(call: CallForWrite, content: ProposalContentInput, keepFormatId: string | null = null) {
  const activeIds = new Set(call.formats.map((format) => format.id));
  if (activeIds.size > 0 || content.formatId) {
    // An edit may keep a format that was archived after the proposal chose it.
    const allowed = content.formatId && (activeIds.has(content.formatId) || content.formatId === keepFormatId);
    if (!allowed) throw new CallRefusal(content.formatId ? "That format is no longer offered. Choose another." : "Choose a format.");
  }
  const validated = validateAndNormalizeAnswers({ fields: call.fields, answers: content.answers });
  if ("error" in validated) throw new CallRefusal(validated.error);
  return validated.rows;
}

async function writeContent(tx: Prisma.TransactionClient, proposalId: string, content: ProposalContentInput, rows: ReturnType<typeof checkContent>) {
  await tx.proposalSpeaker.deleteMany({ where: { proposalId } });
  await tx.proposalAnswer.deleteMany({ where: { proposalId } });
  if (content.coSpeakers.length > 0) {
    await tx.proposalSpeaker.createMany({ data: content.coSpeakers.map((speaker, index) => ({ proposalId, name: speaker.name, email: speaker.email, sortOrder: index + 1 })) });
  }
  if (rows.length > 0) {
    await tx.proposalAnswer.createMany({ data: rows.map((row) => ({ proposalId, fieldId: row.fieldId, valueText: row.valueText ?? null, valueBool: row.valueBool ?? null, valueNumber: row.valueNumber ?? null, valueDate: row.valueDate ?? null })) });
  }
}

export type SubmitOutcome = { signedIn: boolean };

/**
 * Sends a proposal from the public form. Signed in, it is tied to the
 * account and uses the account's email; signed out, the person gives a name
 * and email and gets a private manage link in the receipt. The receipt
 * (`proposal-received`) is queued in the same transaction.
 */
export async function submitSpeakerProposal(input: unknown, opts: { userId: string | null; now?: Date }): Promise<ActionResult<SubmitOutcome>> {
  const parsed = newProposalSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.find((issue) => issue.path[0] === "proposal")?.message ?? "Check the form and try again." };
  const now = opts.now ?? new Date();
  const loaded = await loadPublicSpeakerCall(parsed.data.orgSlug, parsed.data.eventSlug, opts.userId, now);
  if (!loaded) return { ok: false, error: "This call for speakers was not found." };
  if (loaded.call.phase !== "open") return { ok: false, error: CALL_NOT_OPEN };

  let submitter: { name: string; email: string };
  if (opts.userId) {
    if (!loaded.viewer) return { ok: false, error: "Your account needs an email address to send a proposal." };
    const name = proposalSubmitterSchema.shape.name.safeParse(parsed.data.name?.trim() || loaded.viewer.name);
    if (!name.success) return { ok: false, error: name.error.issues[0]?.message ?? "Enter your name." };
    submitter = { name: name.data, email: loaded.viewer.email };
  } else {
    const who = proposalSubmitterSchema.safeParse({ name: parsed.data.name ?? "", email: parsed.data.email ?? "" });
    if (!who.success) return { ok: false, error: who.error.issues[0]?.message ?? "Enter your name and email." };
    submitter = who.data;
  }
  const content = parsed.data.proposal;
  const manage = opts.userId ? null : generateProposalManageToken();

  try {
    const proposalId = await prisma.$transaction(async (tx) => {
      const call = await lockCallById(tx, loaded.call.id);
      if (!call || !callAcceptsProposals(call, now)) throw new CallRefusal(CALL_NOT_OPEN);
      const mine: Prisma.SpeakerProposalWhereInput = opts.userId ? { OR: [{ userId: opts.userId }, { submitterEmail: submitter.email }] } : { submitterEmail: submitter.email };
      const count = await tx.speakerProposal.count({ where: { callId: call.id, status: { in: [...COUNTED_PROPOSAL_STATUSES] }, ...mine } });
      if (count >= call.maxProposalsPerPerson) {
        throw new CallRefusal(call.maxProposalsPerPerson === 1 ? "This call takes one proposal per person, and you've already sent one." : `This call takes up to ${call.maxProposalsPerPerson} proposals per person, and you've reached that.`);
      }
      const rows = checkContent(await loadCallForWrite(tx, call.id), content);
      const created = await tx.speakerProposal.create({
        data: {
          callId: call.id,
          formatId: content.formatId,
          title: content.title,
          abstract: content.abstract,
          details: content.details,
          level: content.level,
          status: "SUBMITTED",
          submitterName: submitter.name,
          submitterEmail: submitter.email,
          userId: opts.userId,
          manageTokenHash: manage?.hash ?? null,
          submittedAt: now,
        },
        select: { id: true },
      });
      await writeContent(tx, created.id, content, rows);
      await enqueueProposalReceived(tx, { to: submitter.email, proposalId: created.id, ...(manage ? { manageToken: manage.raw } : {}) });
      return created.id;
    });
    await recordAuditEvent({
      action: SPEAKER_CALL_AUDIT.proposalSubmitted,
      actorUserId: opts.userId,
      organisationId: loaded.organisation.id,
      targetType: "SpeakerProposal",
      targetId: proposalId,
      metadata: { eventId: loaded.event.id, via: opts.userId ? "account" : "email", coSpeakers: content.coSpeakers.length },
    });
    return { ok: true, data: { signedIn: Boolean(opts.userId) } };
  } catch (error) {
    return refusal(error, "Could not send your proposal. Please try again.");
  }
}

/* ---------- Managing a proposal (manage link or own account) ---------- */

export type ManagedProposal = {
  proposal: ProposalView;
  organisation: { slug: string; name: string };
  event: { id: string; title: string; slug: string; timezone: string; accentColor: string | null };
  call: { id: string; phase: CallPhase; closesAt: Date | null };
  formats: Array<{ id: string; name: string; durationMinutes: number; description: string }>;
  fields: Array<ReturnType<typeof toFieldDefinition>>;
  canEdit: boolean;
  canWithdraw: boolean;
  /** Accepted and emailed, not answered yet, event not over: Confirm and Decline (part 3). */
  canRespond: boolean;
};

const managedInclude = {
  ...proposalContentSelect,
  call: {
    select: {
      id: true,
      status: true,
      opensAt: true,
      closesAt: true,
      ...publicCallInclude,
      event: { select: { id: true, title: true, slug: true, timezone: true, endDateTime: true, organisationId: true, page: { select: { accentColor: true } }, organisation: { select: { slug: true, name: true } } } },
    },
  },
} satisfies Prisma.SpeakerProposalSelect;

type ManagedRow = Prisma.SpeakerProposalGetPayload<{ select: typeof managedInclude }>;

function toManaged(row: ManagedRow, now: Date): ManagedProposal {
  const phase = callPhase(row.call, now);
  const editable = EDITABLE_PROPOSAL_STATUSES.includes(row.status);
  const formats = [...row.call.formats];
  // Show the proposal's own format even when it was archived since.
  if (row.formatId && row.format && !formats.some((format) => format.id === row.formatId)) formats.push({ id: row.formatId, name: row.format.name, durationMinutes: 0, description: "" });
  return {
    proposal: toProposalView(row),
    organisation: row.call.event.organisation,
    event: { id: row.call.event.id, title: row.call.event.title, slug: row.call.event.slug, timezone: row.call.event.timezone, accentColor: row.call.event.page?.accentColor ?? null },
    call: { id: row.call.id, phase, closesAt: row.call.closesAt },
    formats,
    fields: row.call.fields.map((field) => toFieldDefinition(field)),
    canEdit: editable && phase === "open",
    // Withdrawing is the speaker's right until a decision, even after the call closes.
    canWithdraw: row.status === "SUBMITTED",
    canRespond: canRespondToProposal(row.status, row.call.event.endDateTime, now),
  };
}

/**
 * Where a proposal link's digest may be: the manage link from the receipt,
 * or the link in the acceptance email (lib/core/proposalDecisions.ts). Both
 * are 256-bit tokens stored only as SHA-256 digests and open the same page.
 */
export function proposalTokenWhere(rawToken: string): Prisma.SpeakerProposalWhereInput {
  const hash = hashProposalManageToken(rawToken);
  return { OR: [{ manageTokenHash: hash }, { responseTokenHash: hash }] };
}

/** The proposal behind a manage link, or null for an unknown, malformed or replaced link. */
export async function loadProposalByManageToken(rawToken: unknown, now: Date = new Date()): Promise<ManagedProposal | null> {
  if (!isProposalTokenShape(rawToken)) return null;
  const row = await prisma.speakerProposal.findFirst({ where: proposalTokenWhere(rawToken), select: managedInclude });
  return row ? toManaged(row, now) : null;
}

/** One of the signed-in person's own proposals (or one sent to their verified address), or null. */
export async function loadOwnProposal(userId: string, proposalId: string, now: Date = new Date()): Promise<ManagedProposal | null> {
  const row = await prisma.speakerProposal.findFirst({ where: { id: proposalId, ...(await ownProposalWhere(userId)) }, select: managedInclude });
  return row ? toManaged(row, now) : null;
}

export type ProposalHandle = { kind: "token"; token: unknown } | { kind: "own"; userId: string; proposalId: unknown };

/** The proposal behind a speaker's link or own account, with its tenant, or null. */
export async function resolveProposalHandle(handle: ProposalHandle): Promise<{ id: string; organisationId: string; eventId: string; actorUserId: string | null } | null> {
  if (handle.kind === "token") {
    if (!isProposalTokenShape(handle.token)) return null;
    const row = await prisma.speakerProposal.findFirst({ where: proposalTokenWhere(handle.token), select: { id: true, call: { select: { event: { select: { id: true, organisationId: true } } } } } });
    return row ? { id: row.id, organisationId: row.call.event.organisationId, eventId: row.call.event.id, actorUserId: null } : null;
  }
  const proposalId = id.safeParse(handle.proposalId);
  if (!proposalId.success) return null;
  const row = await prisma.speakerProposal.findFirst({ where: { id: proposalId.data, ...(await ownProposalWhere(handle.userId)) }, select: { id: true, call: { select: { event: { select: { id: true, organisationId: true } } } } } });
  return row ? { id: row.id, organisationId: row.call.event.organisationId, eventId: row.call.event.id, actorUserId: handle.userId } : null;
}

const NOT_FOUND = "This proposal was not found.";

/** Edits a proposal while the call is open and no decision has been made. */
export async function updateSpeakerProposal(handle: ProposalHandle, input: unknown, opts: { now?: Date } = {}): Promise<ActionResult> {
  const parsed = proposalContentSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form and try again." };
  const target = await resolveProposalHandle(handle);
  if (!target) return { ok: false, error: NOT_FOUND };
  const now = opts.now ?? new Date();
  try {
    await prisma.$transaction(async (tx) => {
      const current = await tx.speakerProposal.findUnique({ where: { id: target.id }, select: { callId: true } });
      if (!current) throw new CallRefusal(NOT_FOUND);
      const call = await lockCallById(tx, current.callId);
      if (!call || !callAcceptsProposals(call, now)) throw new CallRefusal(CALL_NOT_OPEN);
      // Re-read under the call lock: a withdrawal or decision may have landed first.
      const proposal = await tx.speakerProposal.findUnique({ where: { id: target.id }, select: { status: true, formatId: true } });
      if (!proposal || !EDITABLE_PROPOSAL_STATUSES.includes(proposal.status)) throw new CallRefusal(PROPOSAL_LOCKED);
      const rows = checkContent(await loadCallForWrite(tx, call.id), parsed.data, proposal.formatId);
      await tx.speakerProposal.update({ where: { id: target.id }, data: { title: parsed.data.title, formatId: parsed.data.formatId, level: parsed.data.level, abstract: parsed.data.abstract, details: parsed.data.details } });
      await writeContent(tx, target.id, parsed.data, rows);
    });
    await recordAuditEvent({ action: SPEAKER_CALL_AUDIT.proposalUpdated, actorUserId: target.actorUserId, organisationId: target.organisationId, targetType: "SpeakerProposal", targetId: target.id, metadata: { eventId: target.eventId, via: handle.kind === "token" ? "link" : "account" } });
    return { ok: true };
  } catch (error) {
    return refusal(error, "Could not save your proposal. Please try again.");
  }
}

/** Withdraws a submitted proposal (any time before a decision). It then no longer counts against the per-person limit. */
export async function withdrawSpeakerProposal(handle: ProposalHandle, opts: { now?: Date } = {}): Promise<ActionResult> {
  const target = await resolveProposalHandle(handle);
  if (!target) return { ok: false, error: NOT_FOUND };
  const now = opts.now ?? new Date();
  try {
    await prisma.$transaction(async (tx) => {
      const current = await tx.speakerProposal.findUnique({ where: { id: target.id }, select: { callId: true } });
      if (!current) throw new CallRefusal(NOT_FOUND);
      await lockCallById(tx, current.callId);
      // An unsent decision goes with it (the speaker never saw it).
      const updated = await tx.speakerProposal.updateMany({ where: { id: target.id, status: "SUBMITTED" }, data: { status: "WITHDRAWN", withdrawnAt: now, decision: null } });
      if (updated.count !== 1) throw new CallRefusal(PROPOSAL_LOCKED);
    });
    await recordAuditEvent({ action: SPEAKER_CALL_AUDIT.proposalWithdrawn, actorUserId: target.actorUserId, organisationId: target.organisationId, targetType: "SpeakerProposal", targetId: target.id, metadata: { eventId: target.eventId, via: handle.kind === "token" ? "link" : "account" } });
    return { ok: true };
  } catch (error) {
    return refusal(error, "Could not withdraw your proposal. Please try again.");
  }
}
