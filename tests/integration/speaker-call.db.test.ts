import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, OutboxStatus, RegistrationFieldType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const mocks = vi.hoisted(() => ({ sendProposalReceivedEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
const reauth = vi.hoisted(() => ({ recent: true }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => reauth.recent }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendProposalReceivedEmail: mocks.sendProposalReceivedEmail,
}));

import { prisma } from "@/lib/db";
import {
  createSpeakerCall,
  deleteSpeakerCallField,
  loadOwnProposal,
  loadProposalByManageToken,
  loadPublicSpeakerCall,
  loadSpeakerCallForOrganiser,
  removeSpeakerCallFormat,
  reorderSpeakerCallFields,
  saveSpeakerCallField,
  saveSpeakerCallFormat,
  saveSpeakerCallSettings,
  setSpeakerCallStatus,
  SPEAKER_CALL_AUDIT,
  submitSpeakerProposal,
  updateSpeakerProposal,
  withdrawSpeakerProposal,
} from "@/lib/core/speakerCalls";
import { submitProposalAction, updateProposalAction, withdrawProposalAction } from "@/app/actions/speaker-proposals";
import { createSpeakerCallAction, setSpeakerCallStatusAction } from "@/app/actions/speaker-call";
import { createEventCollaboratorInvite, updateEventCollaboratorPermissions } from "@/app/actions/event-collaborators";
import { deliverOutboxBatch } from "@/lib/outbox";
import { hashProposalManageToken } from "@/lib/speakerCallTokens";
import { loadSpeakerProposals } from "@/lib/personalData/exportLoaders";
import { deleteSpeakerProposalsOfAccount } from "@/lib/personalData/accountDeletion";
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replace(/-/g, "");
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let memberId = "";
let editorId = "";
let speakerId = "";
let otherSpeakerId = "";
let ownerBId = "";
const userIds: string[] = [];
let eventCounter = 0;

const DAY = 86_400_000;

async function makeEvent(organisationId: string, options: { status?: EventStatus; privacyType?: EventPrivacyType; released?: boolean } = {}) {
  eventCounter += 1;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Speaker call event ${eventCounter}`,
      slug: `speaker-call-${eventCounter}-${suffix}`,
      startDateTime: new Date(Date.now() + 30 * DAY),
      endDateTime: new Date(Date.now() + 30 * DAY + 8 * 3_600_000),
      timezone: "UTC",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
      page: { create: { isPublished: options.released ?? true } },
    },
  });
}

function target(event: { id: string }, orgSlug = orgASlug) {
  return { organisationSlug: orgSlug, eventId: event.id };
}

/** An event with an open call (default formats) in organisation A. */
async function openCall(options: { max?: number } = {}) {
  const event = await makeEvent(orgAId);
  const created = await createSpeakerCall(ownerId, target(event));
  if (!created.ok) throw new Error(created.error);
  if (options.max) await prisma.speakerCall.update({ where: { eventId: event.id }, data: { maxProposalsPerPerson: options.max } });
  const opened = await setSpeakerCallStatus(ownerId, { ...target(event), status: "OPEN" });
  if (!opened.ok) throw new Error(opened.error);
  const formats = await prisma.speakerCallFormat.findMany({ where: { call: { eventId: event.id } }, orderBy: { sortOrder: "asc" } });
  return { event, formats, callId: created.data!.callId };
}

function proposalInput(event: { slug: string }, overrides: Record<string, unknown> = {}, proposal: Record<string, unknown> = {}) {
  return { orgSlug: orgASlug, eventSlug: event.slug, name: "Robin Example", email: `robin-${suffix}@example.test`, ...overrides, proposal: { title: "Repairing everyday electronics", abstract: "A practical look at fixing things.", ...proposal } };
}

async function latestProposal(callId: string) {
  return prisma.speakerProposal.findFirstOrThrow({ where: { callId }, orderBy: { createdAt: "desc" } });
}

async function receiptFor(proposalId: string) {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: "proposal-received" } });
  return rows.find((row) => (row.payload as { proposalId?: string }).proposalId === proposalId) ?? null;
}

/** Creates a proposal by email and returns its raw manage token, read from the queued receipt. */
async function guestProposal(callId: string, event: { slug: string }, email = `guest-${randomUUID()}@example.test`, proposal: Record<string, unknown> = {}) {
  const result = await submitSpeakerProposal(proposalInput(event, { email }, proposal), { userId: null });
  if (!result.ok) throw new Error(result.error);
  const row = await latestProposal(callId);
  const receipt = await receiptFor(row.id);
  return { proposal: row, token: (receipt!.payload as { manageToken: string }).manageToken };
}

describe.sequential("call for speakers", () => {
  beforeAll(async () => {
    orgASlug = `cfs-a-${suffix}`;
    orgBSlug = `cfs-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Speaker call org A", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Speaker call org B", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const labels = ["owner", "member", "editor", "speaker", "other-speaker", "owner-b"];
    const users = await Promise.all(labels.map((label) => prisma.user.create({ data: { name: `Cfs ${label}`, email: `cfs-${label}-${suffix}@example.test`, emailVerified: new Date() } })));
    [ownerId, memberId, editorId, speakerId, otherSpeakerId, ownerBId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
    mocks.sendProposalReceivedEmail.mockClear();
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.outboxMessage.deleteMany({ where: { kind: "proposal-received" } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("running the call (organisers)", () => {
    it("starts a draft call once, with the three default formats", async () => {
      const event = await makeEvent(orgAId);
      const first = await createSpeakerCall(ownerId, target(event));
      const again = await createSpeakerCall(ownerId, target(event));
      expect(first.ok && again.ok).toBe(true);
      expect(first.ok && again.ok && first.data!.callId === again.data!.callId).toBe(true);
      const call = await loadSpeakerCallForOrganiser(event.id);
      expect(call?.status).toBe("DRAFT");
      expect(call?.formats.map((format) => [format.name, format.durationMinutes])).toEqual([["Talk", 30], ["Workshop", 90], ["Lightning talk", 5]]);
      expect(await prisma.auditEvent.count({ where: { action: SPEAKER_CALL_AUDIT.created, targetId: first.ok ? first.data!.callId : "" } })).toBe(1);
    });

    it("refuses members, co-organisers, outsiders and other organisations' owners", async () => {
      const event = await makeEvent(orgAId);
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: editorId, permissions: [EventPermission.EDIT_DETAILS, EventPermission.PUBLISH_AND_SCHEDULE] } });
      for (const actor of [memberId, editorId, speakerId, ownerBId, null]) {
        expect(await createSpeakerCall(actor, target(event))).toMatchObject({ ok: false });
      }
      // Another organisation's owner naming their own organisation and this event.
      expect(await createSpeakerCall(ownerBId, target(event, orgBSlug))).toMatchObject({ ok: false });
      expect(await prisma.speakerCall.count({ where: { eventId: event.id } })).toBe(0);

      await createSpeakerCall(ownerId, target(event));
      for (const actor of [memberId, editorId, ownerBId]) {
        expect(await setSpeakerCallStatus(actor, { ...target(event), status: "OPEN" })).toMatchObject({ ok: false });
        expect(await saveSpeakerCallSettings(actor, { ...target(event), settings: { intro: "Hijacked" } })).toMatchObject({ ok: false });
        expect(await saveSpeakerCallFormat(actor, { ...target(event), format: { name: "Panel", durationMinutes: 45 } })).toMatchObject({ ok: false });
        expect(await saveSpeakerCallField(actor, { ...target(event), label: "Question", type: "TEXT", required: false })).toMatchObject({ ok: false });
      }
      const call = await prisma.speakerCall.findUniqueOrThrow({ where: { eventId: event.id }, include: { formats: true, fields: true } });
      expect(call.status).toBe("DRAFT");
      expect(call.intro).toBe("");
      expect(call.formats).toHaveLength(3);
      expect(call.fields).toHaveLength(0);
    });

    it("works through the Server Actions for the signed-in owner only", async () => {
      const event = await makeEvent(orgAId);
      identity.id = memberId;
      expect(await createSpeakerCallAction(target(event))).toMatchObject({ ok: false });
      identity.id = ownerId;
      expect(await createSpeakerCallAction(target(event))).toMatchObject({ ok: true });
      expect(await setSpeakerCallStatusAction({ ...target(event), status: "OPEN" })).toMatchObject({ ok: true, data: { status: "OPEN" } });
    });

    it("assigns the REVIEW_PROPOSALS grant on one-off events, never on a series", async () => {
      const event = await makeEvent(orgAId);
      identity.id = ownerId;
      expect(await createEventCollaboratorInvite({ ...target(event), email: `reviewer-${suffix}@example.test`, permissions: [EventPermission.REVIEW_PROPOSALS] })).toMatchObject({ ok: true });
      expect(await prisma.eventCollaboratorInvite.count({ where: { eventId: event.id } })).toBe(1);
      const collaborator = await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: editorId, permissions: [EventPermission.CHECK_IN] } });
      expect(await updateEventCollaboratorPermissions({ ...target(event), collaboratorId: collaborator.id, permissions: [EventPermission.CHECK_IN, EventPermission.REVIEW_PROPOSALS] })).toMatchObject({ ok: true });
      expect((await prisma.eventCollaborator.findUniqueOrThrow({ where: { id: collaborator.id } })).permissions).toEqual([EventPermission.CHECK_IN, EventPermission.REVIEW_PROPOSALS]);
      // A series has no call for speakers.
      const series = await prisma.eventSeries.create({ data: { organisationId: orgAId, title: "Reviewed series", slug: `reviewed-series-${suffix}`, timezone: "UTC", recurrenceRule: "FREQ=WEEKLY" } });
      expect(await createEventCollaboratorInvite({ organisationSlug: orgASlug, eventSeriesId: series.id, email: `series-reviewer-${suffix}@example.test`, permissions: [EventPermission.REVIEW_PROPOSALS] })).toMatchObject({ ok: false });
      expect(await prisma.eventCollaboratorInvite.count({ where: { eventSeriesId: series.id } })).toBe(0);
      await prisma.outboxMessage.deleteMany({ where: { kind: "collaborator-invite", payload: { path: ["to"], equals: `reviewer-${suffix}@example.test` } } });
    });

    it("validates settings and keeps the window in order", async () => {
      const event = await makeEvent(orgAId);
      await createSpeakerCall(ownerId, target(event));
      const opensAt = new Date(Date.now() + DAY).toISOString();
      const closesAt = new Date(Date.now() + 2 * DAY).toISOString();
      const backwards = await saveSpeakerCallSettings(ownerId, { ...target(event), settings: { opensAt: closesAt, closesAt: opensAt } });
      expect(backwards).toMatchObject({ ok: false, fieldErrors: { closesAt: ["Close the call after it opens."] } });
      expect(await saveSpeakerCallSettings(ownerId, { ...target(event), settings: { maxProposalsPerPerson: 0 } })).toMatchObject({ ok: false });
      expect(await saveSpeakerCallSettings(ownerId, { ...target(event), settings: { intro: "Talks about repair", opensAt, closesAt, maxProposalsPerPerson: "2", anonymousReview: true } })).toEqual({ ok: true });
      const call = await prisma.speakerCall.findUniqueOrThrow({ where: { eventId: event.id } });
      expect(call).toMatchObject({ intro: "Talks about repair", maxProposalsPerPerson: 2, anonymousReview: true });
      expect(call.opensAt?.toISOString()).toBe(opensAt);
    });

    it("opens only with a format, and goes back to a draft only without proposals", async () => {
      const event = await makeEvent(orgAId);
      await createSpeakerCall(ownerId, target(event));
      const formats = await prisma.speakerCallFormat.findMany({ where: { call: { eventId: event.id } } });
      for (const format of formats) expect(await removeSpeakerCallFormat(ownerId, { ...target(event), formatId: format.id })).toMatchObject({ ok: true, data: { archived: false } });
      expect(await setSpeakerCallStatus(ownerId, { ...target(event), status: "OPEN" })).toMatchObject({ ok: false, error: "Add at least one format before opening the call." });
      await saveSpeakerCallFormat(ownerId, { ...target(event), format: { name: "Panel", durationMinutes: 45 } });
      expect(await setSpeakerCallStatus(ownerId, { ...target(event), status: "OPEN" })).toMatchObject({ ok: true });
      await submitSpeakerProposal(proposalInput(event, {}, { formatId: (await prisma.speakerCallFormat.findFirstOrThrow({ where: { call: { eventId: event.id } } })).id }), { userId: null });
      expect(await setSpeakerCallStatus(ownerId, { ...target(event), status: "DRAFT" })).toMatchObject({ ok: false });
      expect(await setSpeakerCallStatus(ownerId, { ...target(event), status: "CLOSED" })).toMatchObject({ ok: true });
      expect(await prisma.auditEvent.count({ where: { action: SPEAKER_CALL_AUDIT.statusChanged, organisationId: orgAId, metadata: { path: ["eventId"], equals: event.id } } })).toBe(2);
    });

    it("archives a format a proposal uses and keeps one format on an open call", async () => {
      const { event, formats, callId } = await openCall();
      await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      expect(await removeSpeakerCallFormat(ownerId, { ...target(event), formatId: formats[0]!.id })).toMatchObject({ ok: true, data: { archived: true } });
      expect(await removeSpeakerCallFormat(ownerId, { ...target(event), formatId: formats[1]!.id })).toMatchObject({ ok: true, data: { archived: false } });
      expect(await removeSpeakerCallFormat(ownerId, { ...target(event), formatId: formats[2]!.id })).toMatchObject({ ok: false, error: "An open call needs at least one format." });
      const left = await prisma.speakerCallFormat.findMany({ where: { callId }, orderBy: { sortOrder: "asc" } });
      expect(left.map((format) => [format.name, Boolean(format.archivedAt)])).toEqual([["Talk", true], ["Lightning talk", false]]);
      // Another organisation's owner can't touch the format through their own event either.
      const otherEvent = await makeEvent(orgBId);
      await createSpeakerCall(ownerBId, target(otherEvent, orgBSlug));
      expect(await removeSpeakerCallFormat(ownerBId, { ...target(otherEvent, orgBSlug), formatId: formats[2]!.id })).toMatchObject({ ok: false, error: "Format not found." });
    });

    it("builds questions with the registration rules, scoped to the call", async () => {
      const { event, callId } = await openCall();
      const text = await saveSpeakerCallField(ownerId, { ...target(event), label: "Have you spoken before?", type: RegistrationFieldType.RADIO, required: true, options: ["Yes", "No"] });
      expect(text.ok).toBe(true);
      expect(await saveSpeakerCallField(ownerId, { ...target(event), label: "Pick one", type: RegistrationFieldType.SELECT, required: false, options: [] })).toMatchObject({ ok: false, error: "Add at least one choice." });
      const second = await saveSpeakerCallField(ownerId, { ...target(event), label: "Where?", type: RegistrationFieldType.TEXT, required: false, settings: { showIf: { fieldKey: "have_you_spoken_before", values: ["Yes"] } } });
      expect(second.ok).toBe(true);
      const fields = await prisma.speakerCallField.findMany({ where: { callId }, orderBy: { sortOrder: "asc" } });
      expect(fields.map((field) => field.label)).toEqual(["Have you spoken before?", "Where?"]);
      expect(await reorderSpeakerCallFields(ownerId, { ...target(event), ids: [fields[1]!.id, fields[0]!.id] })).toEqual({ ok: true });
      // Another event's owner can't delete it by id.
      const otherEvent = await makeEvent(orgBId);
      await createSpeakerCall(ownerBId, target(otherEvent, orgBSlug));
      expect(await deleteSpeakerCallField(ownerBId, { ...target(otherEvent, orgBSlug), fieldId: fields[0]!.id })).toMatchObject({ ok: false });
      expect(await deleteSpeakerCallField(ownerId, { ...target(event), fieldId: fields[0]!.id })).toEqual({ ok: true });
      expect(await prisma.speakerCallField.count({ where: { callId } })).toBe(1);
    });
  });

  describe("the public page", () => {
    it("hides a draft call from the public and shows it to the owner as a preview", async () => {
      const event = await makeEvent(orgAId);
      await createSpeakerCall(ownerId, target(event));
      expect(await loadPublicSpeakerCall(orgASlug, event.slug, null)).toBeNull();
      expect(await loadPublicSpeakerCall(orgASlug, event.slug, speakerId)).toBeNull();
      const preview = await loadPublicSpeakerCall(orgASlug, event.slug, ownerId);
      expect(preview).toMatchObject({ preview: true, call: { phase: "draft" } });
      expect(await submitSpeakerProposal(proposalInput(event), { userId: ownerId })).toMatchObject({ ok: false });
    });

    it("follows the event page: unpublished, unreleased and invite-only events stay hidden", async () => {
      for (const options of [{ status: EventStatus.DRAFT }, { released: false }, { privacyType: EventPrivacyType.INVITE_ONLY }]) {
        const event = await makeEvent(orgAId, options);
        await createSpeakerCall(ownerId, target(event));
        await setSpeakerCallStatus(ownerId, { ...target(event), status: "OPEN" });
        expect(await loadPublicSpeakerCall(orgASlug, event.slug, null)).toBeNull();
        expect(await submitSpeakerProposal(proposalInput(event), { userId: null })).toMatchObject({ ok: false, error: "This call for speakers was not found." });
      }
      // A slug from another organisation never resolves under this one.
      const other = await makeEvent(orgBId);
      await createSpeakerCall(ownerBId, target(other, orgBSlug));
      await setSpeakerCallStatus(ownerBId, { ...target(other, orgBSlug), status: "OPEN" });
      expect(await loadPublicSpeakerCall(orgASlug, other.slug, null)).toBeNull();
      expect(await loadPublicSpeakerCall(orgBSlug, other.slug, null)).not.toBeNull();
    });

    it("lists the open formats only and reports the window", async () => {
      const { event, formats } = await openCall();
      await removeSpeakerCallFormat(ownerId, { ...target(event), formatId: formats[1]!.id });
      await prisma.speakerCall.update({ where: { eventId: event.id }, data: { opensAt: new Date(Date.now() + DAY) } });
      const upcoming = await loadPublicSpeakerCall(orgASlug, event.slug, null);
      expect(upcoming?.call.phase).toBe("upcoming");
      expect(upcoming?.formats.map((format) => format.name)).toEqual(["Talk", "Lightning talk"]);
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id }), { userId: null })).toMatchObject({ ok: false, error: "This call for speakers isn't taking proposals right now." });
      await prisma.speakerCall.update({ where: { eventId: event.id }, data: { opensAt: new Date(Date.now() - 2 * DAY), closesAt: new Date(Date.now() - DAY) } });
      expect((await loadPublicSpeakerCall(orgASlug, event.slug, null))?.call.phase).toBe("closed");
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id }), { userId: null })).toMatchObject({ ok: false });
    });
  });

  describe("sending a proposal", () => {
    it("by email: stores a digest only and queues a receipt with the private link", async () => {
      const { event, formats, callId } = await openCall();
      const result = await submitSpeakerProposal(proposalInput(event, { email: `Mixed.Case-${suffix}@Example.test` }, { formatId: formats[0]!.id, level: "BEGINNER", coSpeakers: [{ name: "Sam Example", email: "" }] }), { userId: null });
      expect(result).toEqual({ ok: true, data: { signedIn: false } });
      const proposal = await prisma.speakerProposal.findFirstOrThrow({ where: { callId }, include: { speakers: true } });
      expect(proposal).toMatchObject({ status: "SUBMITTED", submitterEmail: `mixed.case-${suffix}@example.test`, userId: null, level: "BEGINNER" });
      expect(proposal.manageTokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(proposal.speakers.map((speaker) => [speaker.name, speaker.email])).toEqual([["Sam Example", null]]);
      const receipt = await receiptFor(proposal.id);
      const payload = receipt!.payload as { to: string; manageToken: string };
      expect(receipt!.organisationId).toBe(orgAId);
      expect(payload.to).toBe(proposal.submitterEmail);
      expect(hashProposalManageToken(payload.manageToken)).toBe(proposal.manageTokenHash);
      // Audit rows carry ids only: never the token, the email or the title.
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: SPEAKER_CALL_AUDIT.proposalSubmitted, targetId: proposal.id } });
      const serialised = JSON.stringify(audit);
      expect(serialised).not.toContain(payload.manageToken);
      expect(serialised).not.toContain(proposal.submitterEmail);
      expect(serialised).not.toContain(proposal.title);
    });

    it("signed in: uses the account's email, never one typed in, and needs no link", async () => {
      const { event, formats, callId } = await openCall();
      identity.id = speakerId;
      const result = await submitProposalAction(proposalInput(event, { email: "someone-else@example.test", name: "Stage Name" }, { formatId: formats[1]!.id }));
      expect(result).toEqual({ ok: true, data: { signedIn: true } });
      const proposal = await latestProposal(callId);
      expect(proposal).toMatchObject({ userId: speakerId, submitterEmail: `cfs-speaker-${suffix}@example.test`, submitterName: "Stage Name", manageTokenHash: null });
      const receipt = await receiptFor(proposal.id);
      expect((receipt!.payload as { manageToken?: string }).manageToken).toBeUndefined();
      const page = await loadPublicSpeakerCall(orgASlug, event.slug, speakerId);
      expect(page?.ownProposals.map((own) => own.id)).toEqual([proposal.id]);
      expect((await loadPublicSpeakerCall(orgASlug, event.slug, otherSpeakerId))?.ownProposals).toEqual([]);
    });

    it("requires an active format of this call and valid answers", async () => {
      const { event, formats, callId } = await openCall();
      await saveSpeakerCallField(ownerId, { ...target(event), label: "Have you spoken before?", type: RegistrationFieldType.RADIO, required: true, options: ["Yes", "No"] });
      expect(await submitSpeakerProposal(proposalInput(event), { userId: null })).toMatchObject({ ok: false, error: "Choose a format." });
      const other = await openCall();
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId: other.formats[0]!.id }), { userId: null })).toMatchObject({ ok: false, error: "That format is no longer offered. Choose another." });
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id }), { userId: null })).toMatchObject({ ok: false, error: "Have you spoken before? is required." });
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id, abstract: "" }), { userId: null })).toMatchObject({ ok: false, error: "Write an abstract." });
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id, answers: { have_you_spoken_before: "Yes" } }), { userId: null })).toMatchObject({ ok: true });
      const proposal = await prisma.speakerProposal.findFirstOrThrow({ where: { callId }, include: { answers: true } });
      expect(proposal.answers.map((answer) => answer.valueText)).toEqual(["Yes"]);
    });

    it("holds the per-person limit, counting the account and its address, not withdrawals", async () => {
      const { event, formats, callId } = await openCall({ max: 2 });
      const email = `cfs-other-speaker-${suffix}@example.test`;
      const formatId = formats[0]!.id;
      expect(await submitSpeakerProposal(proposalInput(event, { email }, { formatId }), { userId: null })).toMatchObject({ ok: true });
      // The same person signed in: the proposal sent to their address counts.
      expect(await submitSpeakerProposal(proposalInput(event, {}, { formatId }), { userId: otherSpeakerId })).toMatchObject({ ok: true });
      expect(await submitSpeakerProposal(proposalInput(event, { email: email.toUpperCase() }, { formatId }), { userId: null })).toMatchObject({ ok: false });
      const first = await prisma.speakerProposal.findFirstOrThrow({ where: { callId, userId: null } });
      await prisma.speakerProposal.update({ where: { id: first.id }, data: { status: "WITHDRAWN" } });
      expect(await submitSpeakerProposal(proposalInput(event, { email }, { formatId }), { userId: null })).toMatchObject({ ok: true });
    });

    it("lets only one of several simultaneous proposals through when one is allowed", async () => {
      const { event, formats, callId } = await openCall({ max: 1 });
      const email = `race-${suffix}@example.test`;
      const results = await Promise.all(Array.from({ length: 4 }, () => submitSpeakerProposal(proposalInput(event, { email }, { formatId: formats[0]!.id }), { userId: null })));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await prisma.speakerProposal.count({ where: { callId, submitterEmail: email } })).toBe(1);
      expect(await prisma.outboxMessage.count({ where: { kind: "proposal-received", payload: { path: ["to"], equals: email } } })).toBe(1);
    });

    it("never accepts a proposal for a call closed after the page loaded", async () => {
      const { event, formats } = await openCall();
      const pending = submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id }), { userId: null });
      await setSpeakerCallStatus(ownerId, { ...target(event), status: "CLOSED" });
      const result = await pending;
      // Either it landed before the close took the lock, or it was refused; never a proposal on a closed call afterwards.
      const after = await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id }), { userId: null });
      expect(after).toMatchObject({ ok: false });
      expect(typeof result.ok).toBe("boolean");
    });
  });

  describe("managing a proposal", () => {
    it("opens, edits and withdraws through the private link only", async () => {
      const { event, formats, callId } = await openCall();
      const { proposal, token } = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      const managed = await loadProposalByManageToken(token);
      expect(managed).toMatchObject({ canEdit: true, canWithdraw: true, proposal: { id: proposal.id, title: proposal.title } });
      expect(JSON.stringify(managed)).not.toContain(proposal.submitterEmail);
      for (const wrong of ["", "short", token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), `${token}x`]) expect(await loadProposalByManageToken(wrong)).toBeNull();

      expect(await updateSpeakerProposal({ kind: "token", token }, { title: "Fixing things together", abstract: "Hands-on.", formatId: formats[2]!.id, coSpeakers: [{ name: "Sam", email: "sam@example.test" }] })).toEqual({ ok: true });
      const edited = await prisma.speakerProposal.findUniqueOrThrow({ where: { id: proposal.id }, include: { speakers: true } });
      expect(edited).toMatchObject({ title: "Fixing things together", formatId: formats[2]!.id });
      expect(edited.speakers.map((speaker) => speaker.email)).toEqual(["sam@example.test"]);
      expect(await updateSpeakerProposal({ kind: "token", token: "x".repeat(43) }, { title: "Nope", abstract: "Nope", formatId: formats[0]!.id })).toMatchObject({ ok: false, error: "This proposal was not found." });

      expect(await withdrawProposalAction({ token })).toEqual({ ok: true });
      expect((await prisma.speakerProposal.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe("WITHDRAWN");
      expect(await updateProposalAction({ token, proposal: { title: "Again", abstract: "Again", formatId: formats[0]!.id } })).toMatchObject({ ok: false, error: "This proposal can no longer be changed." });
      expect(await withdrawSpeakerProposal({ kind: "token", token })).toMatchObject({ ok: false });
      const audits = await prisma.auditEvent.findMany({ where: { targetId: proposal.id } });
      expect(audits.map((audit) => audit.action).sort()).toEqual([SPEAKER_CALL_AUDIT.proposalSubmitted, SPEAKER_CALL_AUDIT.proposalUpdated, SPEAKER_CALL_AUDIT.proposalWithdrawn].sort());
    });

    it("refuses edits once the call closes but still allows withdrawing", async () => {
      const { event, formats, callId } = await openCall();
      const { token } = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      await setSpeakerCallStatus(ownerId, { ...target(event), status: "CLOSED" });
      expect(await loadProposalByManageToken(token)).toMatchObject({ canEdit: false, canWithdraw: true });
      expect(await updateSpeakerProposal({ kind: "token", token }, { title: "Late", abstract: "Late", formatId: formats[0]!.id })).toMatchObject({ ok: false, error: "This call for speakers isn't taking proposals right now." });
      expect(await withdrawSpeakerProposal({ kind: "token", token })).toEqual({ ok: true });
    });

    it("keeps an archived format on an edit that doesn't change it", async () => {
      const { event, formats, callId } = await openCall();
      const { proposal, token } = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      await removeSpeakerCallFormat(ownerId, { ...target(event), formatId: formats[0]!.id });
      expect(await updateSpeakerProposal({ kind: "token", token }, { title: "Same format", abstract: "Still a talk.", formatId: formats[0]!.id })).toEqual({ ok: true });
      expect((await prisma.speakerProposal.findUniqueOrThrow({ where: { id: proposal.id } })).formatId).toBe(formats[0]!.id);
    });

    it("lets a signed-in speaker manage their own proposals, and proposals sent to their verified address", async () => {
      const { event, formats, callId } = await openCall();
      identity.id = speakerId;
      await submitProposalAction(proposalInput(event, {}, { formatId: formats[0]!.id }));
      const own = await latestProposal(callId);
      // Sent signed out to the speaker's verified address: theirs too once signed in.
      await guestProposal(callId, event, `cfs-speaker-${suffix}@example.test`, { formatId: formats[0]!.id });
      const byAddress = await latestProposal(callId);
      expect((await loadPublicSpeakerCall(orgASlug, event.slug, speakerId))?.ownProposals.map((proposal) => proposal.id).sort()).toEqual([own.id, byAddress.id].sort());
      expect(await loadOwnProposal(speakerId, byAddress.id)).not.toBeNull();

      expect(await updateProposalAction({ proposalId: own.id, proposal: { title: "Edited", abstract: "Edited.", formatId: formats[0]!.id } })).toEqual({ ok: true });
      // Someone else, signed in, can't reach it by id.
      identity.id = otherSpeakerId;
      expect(await updateProposalAction({ proposalId: own.id, proposal: { title: "Taken", abstract: "Taken.", formatId: formats[0]!.id } })).toMatchObject({ ok: false, error: "This proposal was not found." });
      expect(await withdrawProposalAction({ proposalId: byAddress.id })).toMatchObject({ ok: false });
      expect(await loadOwnProposal(otherSpeakerId, own.id)).toBeNull();
      identity.id = "";
      expect(await withdrawProposalAction({ proposalId: own.id })).toMatchObject({ ok: false });
      // An unverified address finds nothing.
      await prisma.user.update({ where: { id: speakerId }, data: { emailVerified: null } });
      expect(await loadOwnProposal(speakerId, byAddress.id)).toBeNull();
      await prisma.user.update({ where: { id: speakerId }, data: { emailVerified: new Date() } });
    });
  });

  describe("a proposal sent from an account", () => {
    it("stays that account's when another account verifies the same address", async () => {
      const { event, formats, callId } = await openCall();
      identity.id = speakerId;
      await submitProposalAction(proposalInput(event, {}, { formatId: formats[0]!.id }));
      const own = await latestProposal(callId);
      expect(own.userId).toBe(speakerId);
      // The speaker's address later belongs to another, verified account (say, after the speaker changed theirs).
      const other = await prisma.user.create({ data: { name: "Later owner", email: `later-owner-${suffix}@example.test`, emailVerified: new Date() } });
      userIds.push(other.id);
      await prisma.speakerProposal.update({ where: { id: own.id }, data: { submitterEmail: other.email! } });

      expect(await loadOwnProposal(other.id, own.id)).toBeNull();
      expect((await loadPublicSpeakerCall(orgASlug, event.slug, other.id))?.ownProposals.map((proposal) => proposal.id)).not.toContain(own.id);
      identity.id = other.id;
      expect(await updateProposalAction({ proposalId: own.id, proposal: { title: "Taken", abstract: "Taken.", formatId: formats[0]!.id } })).toMatchObject({ ok: false, error: "This proposal was not found." });
      expect(await withdrawProposalAction({ proposalId: own.id })).toMatchObject({ ok: false });
      const user = { name: other.name, email: other.email, emailVerified: other.emailVerified, createdAt: other.createdAt, mfaEnabledAt: null };
      expect((await loadSpeakerProposals(prisma, { userId: other.id, user })).map((row) => row.title)).not.toContain(own.title);
      expect(await deleteSpeakerProposalsOfAccount(prisma, { userId: other.id, email: other.email })).toBe(0);

      // The account that sent it still has it.
      expect(await loadOwnProposal(speakerId, own.id)).not.toBeNull();
      await expect(prisma.speakerProposal.findUniqueOrThrow({ where: { id: own.id } })).resolves.toMatchObject({ status: own.status, title: own.title });
      identity.id = "";
    });
  });

  describe("the receipt", () => {
    beforeEach(clearOutboxQueue);

    it("sends the private link for an email proposal and the call page for a signed-in one", async () => {
      const { event, formats, callId } = await openCall();
      const { proposal: guest, token } = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[1]!.id }), { userId: speakerId });
      const signedIn = await latestProposal(callId);
      await deliverOutboxBatch(50);
      expect(mocks.sendProposalReceivedEmail).toHaveBeenCalledTimes(2);
      expect(mocks.sendProposalReceivedEmail).toHaveBeenCalledWith(expect.objectContaining({ managePath: `/proposal/${token}`, privateLink: true, formatName: "Talk", eventTitle: event.title, organisationId: orgAId }));
      expect(mocks.sendProposalReceivedEmail).toHaveBeenCalledWith(expect.objectContaining({ managePath: `/${orgASlug}/${event.slug}/call-for-speakers`, privateLink: false, to: `cfs-speaker-${suffix}@example.test` }));
      expect(await prisma.outboxMessage.count({ where: { kind: "proposal-received", status: OutboxStatus.PENDING } })).toBe(0);
      // The receipt carrying the raw manage link is removed once delivered; the signed-in one has no link and is kept.
      expect(await receiptFor(guest.id)).toBeNull();
      expect((await receiptFor(signedIn.id))?.status).toBe(OutboxStatus.SENT);
    });

    it("removes a receipt carrying the manage link when its delivery fails for good", async () => {
      const { event, formats, callId } = await openCall();
      const { proposal: guest } = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      const receipt = await receiptFor(guest.id);
      await prisma.outboxMessage.update({ where: { id: receipt!.id }, data: { attempts: 7 } });
      mocks.sendProposalReceivedEmail.mockRejectedValueOnce(new Error("mailbox unavailable"));
      await deliverOutboxBatch(50);
      expect(await receiptFor(guest.id)).toBeNull();
    });

    it("drops the receipt for a withdrawn proposal or a replaced link", async () => {
      const { event, formats, callId } = await openCall();
      const withdrawn = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      await withdrawSpeakerProposal({ kind: "token", token: withdrawn.token });
      const replaced = await guestProposal(callId, event, undefined, { formatId: formats[0]!.id });
      await prisma.speakerProposal.update({ where: { id: replaced.proposal.id }, data: { manageTokenHash: "b".repeat(64) } });
      await deliverOutboxBatch(50);
      expect(mocks.sendProposalReceivedEmail).not.toHaveBeenCalled();
      // Both messages were deleted rather than sent or left queued.
      expect(await receiptFor(withdrawn.proposal.id)).toBeNull();
      expect(await receiptFor(replaced.proposal.id)).toBeNull();
    });
  });

  describe("personal data", () => {
    it("exports the person's proposals without the link digest, and account deletion removes the same ones", async () => {
      const { event, formats, callId } = await openCall();
      const user = await prisma.user.create({ data: { name: "Leaving speaker", email: `leaving-${suffix}@example.test`, emailVerified: new Date() } });
      userIds.push(user.id);
      await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id, coSpeakers: [{ name: "Co", email: "" }] }), { userId: user.id });
      await guestProposal(callId, event, user.email!, { formatId: formats[0]!.id });
      const exported = await loadSpeakerProposals(prisma, { userId: user.id, user: { name: user.name, email: user.email, emailVerified: user.emailVerified, createdAt: user.createdAt, mfaEnabledAt: null } });
      expect(exported).toHaveLength(2);
      expect(JSON.stringify(exported)).not.toContain("manageTokenHash");
      expect(exported.some((row) => row.speakers.some((speaker) => speaker.name === "Co"))).toBe(true);

      const removed = await deleteSpeakerProposalsOfAccount(prisma, { userId: user.id, email: user.email });
      expect(removed).toBe(2);
      // The one sent signed out to the verified address goes too, as the export counts it as theirs.
      expect(await prisma.speakerProposal.count({ where: { callId, submitterEmail: user.email!.toLowerCase() } })).toBe(0);
      expect(await prisma.proposalSpeaker.count({ where: { proposal: { callId, userId: user.id } } })).toBe(0);
    });

    it("matches proposals sent signed out by address only once the account's address is verified", async () => {
      const { event, formats, callId } = await openCall();
      const user = await prisma.user.create({ data: { name: "Unverified speaker", email: `unverified-${suffix}@example.test`, emailVerified: null } });
      userIds.push(user.id);
      await submitSpeakerProposal(proposalInput(event, {}, { formatId: formats[0]!.id }), { userId: user.id });
      await guestProposal(callId, event, user.email!, { formatId: formats[0]!.id });
      const removed = await deleteSpeakerProposalsOfAccount(prisma, { userId: user.id, email: user.email });
      expect(removed).toBe(1);
      expect(await prisma.speakerProposal.count({ where: { callId, submitterEmail: user.email!.toLowerCase() } })).toBe(1);
    });
  });
});
