import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, OutboxStatus, type SpeakerProposalStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const mocks = vi.hoisted(() => ({ sendProposalDecisionEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/email/proposalDecisions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/proposalDecisions")>()),
  sendProposalDecisionEmail: mocks.sendProposalDecisionEmail,
}));

import { prisma } from "@/lib/db";
import {
  PROPOSAL_DECISION_AUDIT,
  loadDecisionSummary,
  loadUnscheduledProposals,
  respondToProposal,
  scheduleProposal,
  sendProposalDecisions,
  setProposalDecision,
} from "@/lib/core/proposalDecisions";
import { createSpeakerCall, loadOwnProposal, loadProposalByManageToken, withdrawSpeakerProposal } from "@/lib/core/speakerCalls";
import { loadProposalForReview, resolveProposalReviewer, saveProposalReview } from "@/lib/core/proposalReviews";
import { respondToProposalAction, sendProposalDecisionsAction, setProposalDecisionAction } from "@/app/actions/proposal-decisions";
import { deliverOutboxBatch } from "@/lib/outbox";
import { generateProposalManageToken, hashProposalManageToken } from "@/lib/speakerCallTokens";
import { clearOutboxQueue } from "../helpers/queues";

/*
 * Call for speakers, part 3 (docs/SPEAKER_CALL.md, "Decisions"): only call
 * organisers decide, never on their own proposal, never across tenants;
 * pending decisions stay invisible to speakers and reviewers until Send
 * decisions; sending is all-or-nothing under the call lock and only for
 * exactly the decisions the organiser saw; acceptance links are digests; the speaker confirms once
 * (a draft EventSpeaker) or declines; the Unscheduled tray places a draft
 * session once; stale decision emails are dropped.
 */

const suffix = randomUUID().replace(/-/g, "");
const DAY = 86_400_000;
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
const users: Record<string, string> = {};
const userIds: string[] = [];
let counter = 0;

const LABELS = ["owner", "admin", "member", "reviewer", "speaker", "manager", "ownerB", "outsider"] as const;
const emailOf = (label: string) => `pd-${label.toLowerCase()}-${suffix}@example.test`;
const target = (event: { id: string }, orgSlug = orgASlug) => ({ organisationSlug: orgSlug, eventId: event.id });

async function makeEvent(organisationId: string, options: { endsInDays?: number } = {}) {
  counter += 1;
  const end = Date.now() + (options.endsInDays ?? 30) * DAY;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Decisions event ${counter}`,
      slug: `pd-event-${counter}-${suffix}`,
      startDateTime: new Date(end - 8 * 3_600_000),
      endDateTime: new Date(end),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
}

/** An event with a closed call, a reviewer, a track and proposals. */
async function seed(options: { organisationId?: string; endsInDays?: number } = {}) {
  const organisationId = options.organisationId ?? orgAId;
  const event = await makeEvent(organisationId, options);
  const owner = organisationId === orgAId ? users.owner! : users.ownerB!;
  const created = await createSpeakerCall(owner, target(event, organisationId === orgAId ? orgASlug : orgBSlug));
  if (!created.ok) throw new Error(created.error);
  const callId = created.data!.callId;
  await prisma.speakerCall.update({ where: { id: callId }, data: { status: "CLOSED" } });
  const formats = await prisma.speakerCallFormat.findMany({ where: { callId }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true, durationMinutes: true } });
  await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: users.reviewer!, permissions: [EventPermission.REVIEW_PROPOSALS] } });
  const track = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Main hall" } });
  const make = async (title: string, data: { status?: SpeakerProposalStatus; userId?: string; submitterEmail?: string; submitterName?: string; manageToken?: string } = {}) =>
    (
      await prisma.speakerProposal.create({
        data: {
          callId,
          title,
          abstract: `${title} abstract\n\nSecond <b>paragraph</b>`,
          details: `${title} private notes`,
          formatId: formats[0]!.id,
          status: data.status ?? "SUBMITTED",
          submitterName: data.submitterName ?? `Speaker ${title}`,
          submitterEmail: data.submitterEmail ?? `speaker-${randomUUID()}@example.test`,
          userId: data.userId ?? null,
          manageTokenHash: data.manageToken ? hashProposalManageToken(data.manageToken) : null,
          submittedAt: new Date(),
          withdrawnAt: data.status === "WITHDRAWN" ? new Date() : null,
        },
      })
    ).id;
  return { event, callId, formats, track, make };
}

async function decisionMessages(proposalId: string) {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: { in: ["proposal-accepted", "proposal-waitlisted", "proposal-rejected"] } } });
  return rows.filter((row) => (row.payload as { proposalId?: string }).proposalId === proposalId);
}

async function responseToken(proposalId: string): Promise<string> {
  const [message] = await decisionMessages(proposalId);
  const token = (message?.payload as { responseToken?: string } | undefined)?.responseToken;
  if (!token) throw new Error("no response token");
  return token;
}

async function decide(eventId: string, proposalId: string, decision: "ACCEPTED" | "WAITLISTED" | "REJECTED" | null, actor = users.owner!) {
  return setProposalDecision(actor, { organisationSlug: orgASlug, eventId, proposalId, decision });
}

/** The fingerprint of the pending decisions, as the Decisions panel shows it. */
async function seen(eventId: string): Promise<string> {
  const summary = await loadDecisionSummary(eventId);
  if (!summary) throw new Error("no call");
  return summary.pendingDigest;
}

/** Send decisions with what the organiser saw (by default, what is pending now). */
async function send(eventId: string, expected?: string, actor = users.owner!) {
  return sendProposalDecisions(actor, { organisationSlug: orgASlug, eventId, expected: expected ?? (await seen(eventId)) });
}

describe.sequential("proposal decisions", () => {
  beforeAll(async () => {
    orgASlug = `pd-a-${suffix}`;
    orgBSlug = `pd-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Decisions org A", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Decisions org B", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    for (const label of LABELS) {
      const user = await prisma.user.create({ data: { name: `Pd ${label}`, email: emailOf(label), emailVerified: new Date() } });
      users[label] = user.id;
      userIds.push(user.id);
    }
    const manageRole = await prisma.organisationRole.create({ data: { organisationId: orgAId, name: `Programme ${suffix}`, permissions: ["events.manage"] } });
    await prisma.membership.createMany({
      data: [
        { userId: users.owner!, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: users.admin!, organisationId: orgAId, role: MembershipRole.ADMIN },
        { userId: users.member!, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: users.manager!, organisationId: orgAId, role: MembershipRole.MEMBER, customRoleId: manageRole.id },
        { userId: users.ownerB!, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(async () => {
    identity.id = "";
    mocks.sendProposalDecisionEmail.mockClear();
    await clearOutboxQueue();
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.outboxMessage.deleteMany({ where: { kind: { in: ["proposal-accepted", "proposal-waitlisted", "proposal-rejected"] } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("setting decisions", () => {
    it("is for call organisers only: owners, admins and events.manage roles", async () => {
      const { event, make } = await seed();
      const id = await make("Talk");
      for (const label of ["owner", "admin", "manager"] as const) expect((await decide(event.id, id, "ACCEPTED", users[label]!)).ok, label).toBe(true);
      for (const label of ["member", "reviewer", "outsider", "ownerB"] as const) {
        expect(await decide(event.id, id, "REJECTED", users[label]!), label).toMatchObject({ ok: false });
      }
      // Another organisation's owner, through their own organisation's slug, can't reach this event either.
      expect(await setProposalDecision(users.ownerB!, { organisationSlug: orgBSlug, eventId: event.id, proposalId: id, decision: "REJECTED" })).toMatchObject({ ok: false });
      identity.id = "";
      expect(await setProposalDecisionAction({ organisationSlug: orgASlug, eventId: event.id, proposalId: id, decision: "REJECTED" })).toMatchObject({ ok: false });
      expect((await prisma.speakerProposal.findUniqueOrThrow({ where: { id } })).decision).toBe("ACCEPTED");
    });

    it("refuses a proposal of another event's call, and one the organiser is a speaker on", async () => {
      const first = await seed();
      const second = await seed();
      const elsewhere = await second.make("Other event's talk");
      expect(await decide(first.event.id, elsewhere, "ACCEPTED")).toMatchObject({ ok: false, error: "This proposal was not found." });
      const own = await first.make("Owner's talk", { submitterEmail: emailOf("owner") });
      expect(await decide(first.event.id, own, "ACCEPTED")).toMatchObject({ ok: false });
      expect((await decide(first.event.id, own, "ACCEPTED", users.admin!)).ok).toBe(true);
    });

    it("keeps a pending decision private: the speaker and reviewers still see a submitted proposal", async () => {
      const { event, make } = await seed();
      const token = generateProposalManageToken().raw;
      const id = await make("Private decision", { manageToken: token });
      expect((await decide(event.id, id, "ACCEPTED")).ok).toBe(true);
      const managed = await loadProposalByManageToken(token);
      expect(managed?.proposal.status).toBe("SUBMITTED");
      expect(managed?.canRespond).toBe(false);
      const reviewer = await resolveProposalReviewer(users.reviewer!, target(event));
      const forReviewer = await loadProposalForReview(reviewer!, id);
      expect(forReviewer?.status).toBe("SUBMITTED");
      expect(forReviewer?.decision).toBeNull();
      // Reviews stay open until the decision is sent.
      expect((await saveProposalReview(users.reviewer!, { ...target(event), proposalId: id, review: { score: 4 } })).ok).toBe(true);
      const organiser = await resolveProposalReviewer(users.owner!, target(event));
      expect((await loadProposalForReview(organiser!, id))?.decision).toMatchObject({ pending: "ACCEPTED", canDecide: true });
    });

    it("clears the pending decision when the speaker withdraws, and refuses one on a withdrawn proposal", async () => {
      const { event, make } = await seed();
      const token = generateProposalManageToken().raw;
      const id = await make("Withdrawn later", { manageToken: token });
      await decide(event.id, id, "REJECTED");
      expect((await withdrawSpeakerProposal({ kind: "token", token })).ok).toBe(true);
      const row = await prisma.speakerProposal.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ status: "WITHDRAWN", decision: null });
      expect(await decide(event.id, id, "ACCEPTED")).toMatchObject({ ok: false, error: "The speaker withdrew this proposal." });
    });

    it("lets the database refuse a pending decision on a decided proposal", async () => {
      const { make } = await seed();
      const id = await make("Already accepted", { status: "ACCEPTED" });
      await expect(prisma.speakerProposal.update({ where: { id }, data: { decision: "REJECTED" } })).rejects.toThrow();
      await expect(prisma.speakerProposal.update({ where: { id }, data: { responseTokenHash: "not-a-digest" } })).rejects.toThrow();
    });
  });

  describe("sending decisions", () => {
    it("turns every pending decision into the status, with one email each and a link only for signed-out acceptances", async () => {
      const { event, callId, make } = await seed();
      const byEmail = await make("Accepted by email");
      const signedIn = await make("Accepted signed in", { userId: users.speaker!, submitterEmail: emailOf("speaker") });
      const waitlisted = await make("Waitlisted");
      const rejected = await make("Rejected");
      const undecided = await make("Undecided");
      for (const [id, decision] of [[byEmail, "ACCEPTED"], [signedIn, "ACCEPTED"], [waitlisted, "WAITLISTED"]] as const) await decide(event.id, id, decision);
      const stale = await seen(event.id);
      await decide(event.id, rejected, "REJECTED");
      expect(await loadDecisionSummary(event.id)).toMatchObject({ pendingTotal: 4, pending: { ACCEPTED: 2, WAITLISTED: 1, REJECTED: 1 }, undecided: 1 });

      // The organiser saw fewer decisions: nothing is sent.
      expect(await send(event.id, stale)).toMatchObject({ ok: false, error: expect.stringContaining("changed since you opened this page") });
      expect(await prisma.outboxMessage.count({ where: { kind: { startsWith: "proposal-" } } })).toBe(0);
      expect(await send(event.id, undefined, users.member!)).toMatchObject({ ok: false });

      const result = await send(event.id);
      expect(result).toMatchObject({ ok: true, data: { sent: 4, accepted: 2, waitlisted: 1, rejected: 1 } });
      const rows = await prisma.speakerProposal.findMany({ where: { id: { in: [byEmail, signedIn, waitlisted, rejected, undecided] } } });
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(byEmail)).toMatchObject({ status: "ACCEPTED", decision: null });
      expect(byId.get(byEmail)!.decisionSentAt).not.toBeNull();
      expect(byId.get(signedIn)).toMatchObject({ status: "ACCEPTED", responseTokenHash: null });
      expect(byId.get(waitlisted)?.status).toBe("WAITLISTED");
      expect(byId.get(rejected)?.status).toBe("REJECTED");
      expect(byId.get(undecided)).toMatchObject({ status: "SUBMITTED", decisionSentAt: null });

      const token = await responseToken(byEmail);
      expect(byId.get(byEmail)!.responseTokenHash).toBe(hashProposalManageToken(token));
      expect((await decisionMessages(signedIn))[0]?.payload).not.toHaveProperty("responseToken");
      expect((await decisionMessages(waitlisted))[0]?.kind).toBe("proposal-waitlisted");
      expect((await decisionMessages(rejected))[0]?.kind).toBe("proposal-rejected");
      expect((await decisionMessages(undecided))).toHaveLength(0);
      for (const message of await prisma.outboxMessage.findMany({ where: { kind: { startsWith: "proposal-" } } })) expect(message.organisationId).toBe(orgAId);

      // The audit row has counts only.
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgAId, action: PROPOSAL_DECISION_AUDIT.decisionsSent, targetType: "SpeakerCall", targetId: callId } });
      expect(JSON.stringify(audit.metadata)).not.toContain(token);
      expect(JSON.stringify(audit.metadata)).not.toContain("@");

      // A sent acceptance or rejection is final; nothing is pending any more.
      expect(await decide(event.id, byEmail, "REJECTED")).toMatchObject({ ok: false });
      expect(await decide(event.id, rejected, "ACCEPTED")).toMatchObject({ ok: false });
      expect(await send(event.id)).toMatchObject({ ok: false, error: "There are no decisions to send." });
    });

    it("moves a waitlisted proposal on to accepted with a new email", async () => {
      const { event, make } = await seed();
      const id = await make("From the waiting list");
      await decide(event.id, id, "WAITLISTED");
      await send(event.id);
      expect(await decide(event.id, id, "WAITLISTED")).toMatchObject({ ok: false });
      expect((await decide(event.id, id, "ACCEPTED")).ok).toBe(true);
      identity.id = users.owner!;
      expect(await sendProposalDecisionsAction({ ...target(event), expected: await seen(event.id) })).toMatchObject({ ok: true, data: { accepted: 1 } });
      const kinds = (await decisionMessages(id)).map((message) => message.kind).sort();
      expect(kinds).toEqual(["proposal-accepted", "proposal-waitlisted"]);
    });

    it("sends once when two organisers press Send decisions at the same time", async () => {
      const { event, make } = await seed();
      const ids = await Promise.all(["One", "Two", "Three"].map((title) => make(title)));
      for (const id of ids) await decide(event.id, id, "REJECTED");
      const digest = await seen(event.id);
      const results = await Promise.all([send(event.id, digest), send(event.id, digest, users.admin!)]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await prisma.outboxMessage.count({ where: { kind: "proposal-rejected" } })).toBe(3);
    });

    it("refuses when another organiser flipped or swapped decisions without changing the total", async () => {
      const { event, make } = await seed();
      const [first, second, third] = await Promise.all(["Flip one", "Flip two", "Flip three"].map((title) => make(title)));
      await decide(event.id, first!, "ACCEPTED");
      await decide(event.id, second!, "REJECTED");
      const shown = await seen(event.id);

      // Another organiser flips one decision: still 2 pending, 1 accepted and 1 not selected.
      await decide(event.id, first!, "REJECTED", users.admin!);
      await decide(event.id, second!, "ACCEPTED", users.admin!);
      expect(await loadDecisionSummary(event.id)).toMatchObject({ pendingTotal: 2, pending: { ACCEPTED: 1, WAITLISTED: 0, REJECTED: 1 } });
      expect(await send(event.id, shown)).toMatchObject({ ok: false, error: expect.stringContaining("changed since you opened this page") });

      // Or clears one and decides another: still 2 pending.
      const shownAgain = await seen(event.id);
      await decide(event.id, first!, null, users.admin!);
      await decide(event.id, third!, "REJECTED", users.admin!);
      expect(await send(event.id, shownAgain)).toMatchObject({ ok: false });
      expect(await prisma.outboxMessage.count({ where: { kind: { startsWith: "proposal-" } } })).toBe(0);
      const rows = await prisma.speakerProposal.findMany({ where: { id: { in: [first!, second!, third!] } }, select: { status: true } });
      expect(rows.every((row) => row.status === "SUBMITTED")).toBe(true);

      // What the page shows after a refresh is sent.
      expect(await send(event.id)).toMatchObject({ ok: true, data: { sent: 2, accepted: 1, rejected: 1 } });
      expect((await decisionMessages(second!))[0]?.kind).toBe("proposal-accepted");
      expect((await decisionMessages(third!))[0]?.kind).toBe("proposal-rejected");
      expect(await decisionMessages(first!)).toHaveLength(0);
    });
  });

  describe("delivering decision emails", () => {
    it("sends each email with the right link, and drops one that is no longer true", async () => {
      const { event, make } = await seed();
      const byEmail = await make("Link talk", { submitterName: "Robin Visible" });
      const signedIn = await make("Account talk", { userId: users.speaker!, submitterEmail: emailOf("speaker") });
      const waitlistedThenAccepted = await make("Moved on");
      await decide(event.id, byEmail, "ACCEPTED");
      await decide(event.id, signedIn, "ACCEPTED");
      await decide(event.id, waitlistedThenAccepted, "WAITLISTED");
      await send(event.id);
      const token = await responseToken(byEmail);
      // Before the waitlist email goes, the proposal is accepted: the waitlist email is no longer true.
      await decide(event.id, waitlistedThenAccepted, "ACCEPTED");
      await send(event.id);
      await deliverOutboxBatch(50);
      const calls = mocks.sendProposalDecisionEmail.mock.calls.map((call) => (call as unknown[])[0] as { decision: string; respondPath?: string; privateLink?: boolean; proposalTitle: string });
      expect(calls).toHaveLength(3);
      expect(calls).toContainEqual(expect.objectContaining({ decision: "ACCEPTED", proposalTitle: "Link talk", respondPath: `/proposal/${token}`, privateLink: true, recipientName: "Robin Visible", organisationId: orgAId }));
      expect(calls).toContainEqual(expect.objectContaining({ decision: "ACCEPTED", proposalTitle: "Account talk", respondPath: `/${orgASlug}/${event.slug}/call-for-speakers`, privateLink: false }));
      expect(calls).toContainEqual(expect.objectContaining({ decision: "ACCEPTED", proposalTitle: "Moved on" }));
      expect(calls.some((call) => call.decision === "WAITLISTED")).toBe(false);
      // The acceptance carrying a private link is removed once delivered.
      expect(await prisma.outboxMessage.count({ where: { kind: { startsWith: "proposal-" }, status: OutboxStatus.PENDING } })).toBe(0);
      expect(await decisionMessages(byEmail)).toHaveLength(0);
    });

    it("drops an acceptance whose link was replaced", async () => {
      const { event, make } = await seed();
      const id = await make("Replaced link");
      await decide(event.id, id, "ACCEPTED");
      await send(event.id);
      await prisma.speakerProposal.update({ where: { id }, data: { responseTokenHash: "c".repeat(64) } });
      await deliverOutboxBatch(50);
      expect(mocks.sendProposalDecisionEmail).not.toHaveBeenCalled();
      expect(await decisionMessages(id)).toHaveLength(0);
    });
  });

  describe("the speaker's answer", () => {
    it("confirms once through the acceptance link, creating one draft programme speaker", async () => {
      const { event, make } = await seed();
      const manageToken = generateProposalManageToken().raw;
      const id = await make("Confirmed talk", { submitterName: "Sam Example", manageToken });
      await decide(event.id, id, "ACCEPTED");
      await send(event.id);
      const token = await responseToken(id);
      // Both of the speaker's links open the proposal and offer the answer.
      expect((await loadProposalByManageToken(token))?.canRespond).toBe(true);
      expect((await loadProposalByManageToken(manageToken))?.canRespond).toBe(true);
      const results = await Promise.all([respondToProposalAction({ token, response: "CONFIRM" }), respondToProposalAction({ token: manageToken, response: "CONFIRM" })]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const row = await prisma.speakerProposal.findUniqueOrThrow({ where: { id }, include: { eventSpeaker: true } });
      expect(row.status).toBe("CONFIRMED");
      expect(row.respondedAt).not.toBeNull();
      expect(row.eventSpeaker).toMatchObject({ eventId: event.id, name: "Sam Example", visibility: "DRAFT" });
      // The speaker portal (docs/SPEAKER_PORTAL.md) can invite them at the address they used; nothing is sent yet.
      expect(row.eventSpeaker?.email).toBe(row.submitterEmail.toLowerCase());
      expect(row.eventSpeaker?.portalTokenHash).toBeNull();
      expect(await prisma.eventSpeaker.count({ where: { eventId: event.id } })).toBe(1);
      expect(await respondToProposal({ kind: "token", token }, { response: "DECLINE" })).toMatchObject({ ok: false, error: "You already answered." });
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgAId, action: PROPOSAL_DECISION_AUDIT.confirmed, targetId: id } });
      expect(JSON.stringify(audit.metadata)).not.toContain(token);
    });

    it("keeps one programme speaker for a submitter with several confirmed talks", async () => {
      const { event, make, track } = await seed();
      const email = `repeat-${randomUUID()}@example.test`;
      const first = await make("First talk", { submitterName: "Kim Example", submitterEmail: email });
      const second = await make("Second talk", { submitterName: "Kim Example", submitterEmail: email });
      const namesake = await make("Namesake's talk", { submitterName: "Kim Example" });
      const ownFirst = await make("Account talk one", { userId: users.speaker!, submitterEmail: emailOf("speaker"), submitterName: "Pat Example" });
      const ownSecond = await make("Account talk two", { userId: users.speaker!, submitterEmail: `old-${randomUUID()}@example.test`, submitterName: "Pat Example" });
      for (const id of [first, second, namesake, ownFirst, ownSecond]) await decide(event.id, id, "ACCEPTED");
      expect((await send(event.id)).ok).toBe(true);

      // The second talk is placed before its speaker confirms.
      const start = event.startDateTime;
      const placed = await scheduleProposal(users.owner!, { ...target(event), proposalId: second, trackId: track.id, startDateTime: start.toISOString(), endDateTime: new Date(start.getTime() + 1_800_000).toISOString() });
      if (!placed.ok) throw new Error(placed.error);

      for (const id of [first, second, namesake]) expect((await respondToProposal({ kind: "token", token: await responseToken(id) }, { response: "CONFIRM" })).ok).toBe(true);
      for (const id of [ownFirst, ownSecond]) expect((await respondToProposal({ kind: "own", userId: users.speaker!, proposalId: id }, { response: "CONFIRM" })).ok).toBe(true);

      const rows = await prisma.speakerProposal.findMany({ where: { id: { in: [first, second, namesake, ownFirst, ownSecond] } }, select: { id: true, eventSpeakerId: true } });
      const speakerOf = new Map(rows.map((row) => [row.id, row.eventSpeakerId]));
      // Same email address: one speaker. Same account (even with another address): one speaker. Same name only: a different person.
      expect(speakerOf.get(first)).toBeTruthy();
      expect(speakerOf.get(second)).toBe(speakerOf.get(first));
      expect(speakerOf.get(ownSecond)).toBe(speakerOf.get(ownFirst));
      expect(new Set([speakerOf.get(first), speakerOf.get(namesake), speakerOf.get(ownFirst)]).size).toBe(3);
      const speakers = await prisma.eventSpeaker.findMany({ where: { eventId: event.id }, select: { id: true, slug: true } });
      expect(speakers).toHaveLength(3);
      // The reused speaker joined the session placed earlier.
      expect(await prisma.eventSessionSpeaker.findMany({ where: { eventSessionId: placed.data!.sessionId }, select: { speakerId: true } })).toEqual([{ speakerId: speakerOf.get(first) }]);
    });

    it("lets a signed-in speaker answer their own proposal only, and decline", async () => {
      const { event, make } = await seed();
      const id = await make("Signed-in talk", { userId: users.speaker!, submitterEmail: emailOf("speaker") });
      await decide(event.id, id, "ACCEPTED");
      await send(event.id);
      expect(await respondToProposal({ kind: "own", userId: users.outsider!, proposalId: id }, { response: "DECLINE" })).toMatchObject({ ok: false, error: "This proposal was not found." });
      expect((await loadOwnProposal(users.speaker!, id))?.canRespond).toBe(true);
      identity.id = users.speaker!;
      expect(await respondToProposalAction({ proposalId: id, response: "DECLINE" })).toMatchObject({ ok: true, data: { status: "DECLINED" } });
      expect(await prisma.eventSpeaker.count({ where: { eventId: event.id } })).toBe(0);
      expect((await prisma.speakerProposal.findUniqueOrThrow({ where: { id } })).status).toBe("DECLINED");
    });

    it("refuses an answer before the acceptance is sent, for a waitlisted proposal, with a bad link, and after the event", async () => {
      const { event, make } = await seed();
      const manageToken = generateProposalManageToken().raw;
      const pending = await make("Pending", { manageToken });
      await decide(event.id, pending, "ACCEPTED");
      expect(await respondToProposal({ kind: "token", token: manageToken }, { response: "CONFIRM" })).toMatchObject({ ok: false });
      await decide(event.id, pending, "WAITLISTED");
      await send(event.id);
      expect(await respondToProposal({ kind: "token", token: manageToken }, { response: "CONFIRM" })).toMatchObject({ ok: false });
      expect(await respondToProposal({ kind: "token", token: "x".repeat(43) }, { response: "CONFIRM" })).toMatchObject({ ok: false, error: "This proposal was not found." });
      expect(await respondToProposal({ kind: "token", token: "short" }, { response: "CONFIRM" })).toMatchObject({ ok: false });

      const past = await seed({ endsInDays: 30 });
      const late = await past.make("Late");
      await decide(past.event.id, late, "ACCEPTED");
      await send(past.event.id);
      const token = await responseToken(late);
      expect(await respondToProposal({ kind: "token", token }, { response: "CONFIRM" }, { now: new Date(Date.now() + 31 * DAY) })).toMatchObject({ ok: false });
    });
  });

  describe("the Unscheduled tray", () => {
    it("lists accepted proposals until placed, and places each once as a draft session", async () => {
      const { event, make, track, formats } = await seed();
      const accepted = await make("Tray talk");
      const waitlisted = await make("Not in the tray");
      await decide(event.id, accepted, "ACCEPTED");
      await decide(event.id, waitlisted, "WAITLISTED");
      await send(event.id);
      expect((await loadUnscheduledProposals(event.id)).map((row) => row.title)).toEqual(["Tray talk"]);

      const start = new Date(event.startDateTime.getTime() + 3_600_000);
      const end = new Date(start.getTime() + formats[0]!.durationMinutes * 60_000);
      const input = { ...target(event), proposalId: accepted, trackId: track.id, startDateTime: start.toISOString(), endDateTime: end.toISOString() };
      for (const label of ["member", "reviewer", "ownerB", "outsider"] as const) expect(await scheduleProposal(users[label]!, input), label).toMatchObject({ ok: false });
      expect(await scheduleProposal(users.owner!, { ...input, proposalId: waitlisted })).toMatchObject({ ok: false });
      const otherTrack = (await seed()).track;
      expect(await scheduleProposal(users.owner!, { ...input, trackId: otherTrack.id })).toMatchObject({ ok: false, error: "Choose a track belonging to this event." });

      const placed = await Promise.all([scheduleProposal(users.owner!, input), scheduleProposal(users.admin!, input)]);
      expect(placed.filter((result) => result.ok)).toHaveLength(1);
      const sessions = await prisma.eventSession.findMany({ where: { eventId: event.id }, include: { speakers: true } });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ title: "Tray talk", type: "Talk", visibility: "DRAFT", trackId: track.id });
      expect(sessions[0]!.descriptionHtml).toContain("&lt;b&gt;paragraph&lt;/b&gt;");
      expect(sessions[0]!.descriptionHtml).not.toContain("private notes");
      expect(sessions[0]!.speakers).toHaveLength(0);
      expect(await loadUnscheduledProposals(event.id)).toEqual([]);

      // The speaker confirms after placing: their draft speaker joins the session.
      const token = await responseToken(accepted);
      expect((await respondToProposal({ kind: "token", token }, { response: "CONFIRM" })).ok).toBe(true);
      const speakers = await prisma.eventSessionSpeaker.findMany({ where: { eventSessionId: sessions[0]!.id } });
      expect(speakers).toHaveLength(1);

      // Removing the session puts the proposal back in the tray.
      await prisma.eventSession.delete({ where: { id: sessions[0]!.id } });
      expect((await loadUnscheduledProposals(event.id)).map((row) => [row.title, row.status, row.hasSpeaker])).toEqual([["Tray talk", "CONFIRMED", true]]);
    });

    it("attaches a confirmed speaker when the proposal is placed", async () => {
      const { event, make, track } = await seed();
      const id = await make("Confirmed first", { userId: users.speaker!, submitterEmail: emailOf("speaker") });
      await decide(event.id, id, "ACCEPTED");
      await send(event.id);
      await respondToProposal({ kind: "own", userId: users.speaker!, proposalId: id }, { response: "CONFIRM" });
      const start = event.startDateTime;
      const result = await scheduleProposal(users.manager!, { ...target(event), proposalId: id, trackId: track.id, startDateTime: start.toISOString(), endDateTime: new Date(start.getTime() + 1_800_000).toISOString() });
      if (!result.ok) throw new Error(result.error);
      const session = await prisma.eventSession.findUniqueOrThrow({ where: { id: result.data!.sessionId }, include: { speakers: true } });
      const proposal = await prisma.speakerProposal.findUniqueOrThrow({ where: { id } });
      expect(session.speakers.map((speaker) => speaker.speakerId)).toEqual([proposal.eventSpeakerId]);
      expect(proposal.eventSessionId).toBe(session.id);
    });
  });
});
