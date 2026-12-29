import { randomBytes, randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Retention policies on PostgreSQL (docs/RETENTION.md, roadmap 2.3): off by
 * default; owners are told 14 days ahead and nothing goes sooner; each part
 * is removed at its own time through the personal data registry, in
 * batches, keeping counts and check-ins; other organisations are never
 * touched; event groups and series dates are covered; who may change a
 * policy; a change withdraws pending notices (also after a part was
 * removed); the 14 days run from the notice's delivery; a pass hands over
 * with a cursor; the audit log limit; and the daily claim lets one runner in
 * at a time.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
const reauth = vi.hoisted(() => ({ recent: true }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => reauth.recent }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Only the SMTP hand-off is replaced (another suite may leave SMTP settings behind); the outbox checks are real.
const sentNotices = vi.hoisted(() => [] as Array<{ to: string }>);
vi.mock("@/lib/email/retentionNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/retentionNotice")>()),
  sendRetentionNoticeEmail: async (params: { to: string }) => {
    sentNotices.push({ to: params.to });
  },
}));

import { prisma } from "@/lib/db";
import { ANONYMISED_NAME, anonymisedEmail } from "@/lib/personalData/placeholder";
import { RETENTION_BATCH, claimRetentionRun, runRetentionPolicies, runRetentionWork } from "@/lib/retention/job";
import { RETENTION_HEARTBEAT_KEY } from "@/lib/operationalHeartbeat";
import { updateEventRetention, updateInstanceRetention, updateOrganisationRetention } from "@/lib/core/retention";
import { updateEventRetentionAction, updateOrganisationRetentionAction } from "@/app/actions/retention";
import { getEventRetention } from "@/lib/retention/settings";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { addMonths } from "@/lib/retention/policy";
import { RETENTION_NOTICE_OUTBOX_KIND } from "@/lib/email/retentionNotice";
import { markRetentionNoticeDelivered } from "@/lib/retention/notices";

const DAY = 86_400_000;
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgIds: string[] = [];
const userIds: string[] = [];
let sequence = 0;
const token = () => randomBytes(24).toString("base64url");
const later = () => Date.now() + 60_000;

async function makeUser(label: string) {
  const user = await prisma.user.create({ data: { email: `${label}-${suffix}@example.test`, name: `${label} Example` } });
  userIds.push(user.id);
  return user;
}

async function makeOrg(label: string, members: Array<{ userId: string; role: MembershipRole }>, policy: { retentionGuestMonths?: number | null; retentionAnswerMonths?: number | null; retentionFeedbackTextMonths?: number | null } = {}) {
  const org = await prisma.organisation.create({
    data: { name: `Retention ${label}`, slug: `retention-${label}-${suffix}`, ...policy, memberships: { create: members } },
  });
  orgIds.push(org.id);
  return org;
}

async function makeEvent(organisationId: string, end: Date, extra: Record<string, unknown> = {}) {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Meetup ${sequence}`,
      slug: `retention-meetup-${suffix}-${sequence}`,
      startDateTime: new Date(end.getTime() - 8 * 3_600_000),
      endDateTime: end,
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      ...extra,
    },
  });
}

/** Registrations of every kind, with answers, feedback (text, email, rating), an invite list and a crew card. */
async function seedGuests(eventId: string, accountId: string, extraGuests = 0) {
  sequence += 1;
  const field = await prisma.eventRegistrationField.create({
    data: { form: { create: { eventId } }, key: `company_${sequence}`, label: "Company", type: RegistrationFieldType.TEXT },
  });
  const member = await prisma.rSVP.create({
    data: { eventId, userId: accountId, attendeeKey: `user:${accountId}`, status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2026-01-10T10:00:00Z"), answers: { create: [{ fieldId: field.id, valueText: "Analytical Engines" }] } },
  });
  const guestEmail = `guest-${sequence}-${suffix}@example.test`;
  const guest = await prisma.rSVP.create({
    data: { eventId, attendeeKey: `guest:${guestEmail}`, guestEmail, guestName: "Grace Guest", status: RsvpStatus.WAITLISTED, answers: { create: [{ fieldId: field.id, valueText: "Compilers Ltd" }] } },
  });
  const child = await prisma.rSVP.create({
    data: {
      eventId, attendeeKey: `child:${guest.id}:1`, guardianRsvpId: guest.id, guestName: "Kim Child", guestEmail,
      guardianName: "Grace Guest", guardianEmail: guestEmail, guardianConsentAt: new Date("2026-01-01T10:00:00Z"), guardianConsentVersion: "2027-01-1", status: RsvpStatus.WAITLISTED,
    },
  });
  const crewEmail = `crew-${sequence}-${suffix}@example.test`;
  const crew = await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${crewEmail}`, guestName: "Casey Crew", guestEmail: crewEmail, isCrew: true, status: RsvpStatus.CONFIRMED } });
  await prisma.eventCrewMember.create({ data: { eventId, rsvpId: crew.id, name: "Casey Crew", email: crewEmail, role: "Door lead", bio: "Runs the door." } });
  await prisma.eventInvite.createMany({ data: [{ eventId, email: `invited-a-${sequence}-${suffix}@example.test` }, { eventId, email: `invited-b-${sequence}-${suffix}@example.test` }] });
  const comments = await prisma.eventFeedbackField.create({ data: { form: { create: { eventId, isOpen: true, certificateEnabled: true } }, key: "comments", label: "Comments", type: RegistrationFieldType.TEXTAREA } });
  await prisma.eventFeedbackResponse.create({
    data: {
      formId: comments.formId, rsvpId: member.id, certificateToken: token(), certificateTemplate: { name: "Member" },
      answers: {
        create: [
          { fieldId: comments.id, fieldKey: "comments", fieldLabel: "Comments", fieldType: RegistrationFieldType.TEXTAREA, valueText: "Loved the talks" },
          { fieldKey: "rating", fieldLabel: "Rating", fieldType: RegistrationFieldType.RADIO, valueText: "5" },
        ],
      },
    },
  });
  // Feedback no registration points at (anonymous), with a contact answer.
  await prisma.eventFeedbackResponse.create({
    data: {
      formId: comments.formId,
      answers: { create: [{ fieldKey: "contact", fieldLabel: "Email", fieldType: RegistrationFieldType.EMAIL, valueText: `anon-${sequence}-${suffix}@example.test` }, { fieldKey: "rating", fieldLabel: "Rating", fieldType: RegistrationFieldType.RADIO, valueText: "4" }] },
    },
  });
  if (extraGuests > 0) {
    await prisma.rSVP.createMany({
      data: Array.from({ length: extraGuests }, (_, index) => ({ eventId, attendeeKey: `guest:bulk-${index}-${sequence}-${suffix}@example.test`, guestEmail: `bulk-${index}-${sequence}-${suffix}@example.test`, guestName: `Bulk ${index}`, status: RsvpStatus.CONFIRMED })),
    });
  }
  return { member, guest, child, crew };
}

async function rsvpSnapshot(eventId: string) {
  return prisma.rSVP.findMany({ where: { eventId }, orderBy: { id: "asc" }, select: { id: true, status: true, checkedInAt: true, isCrew: true, guestName: true, guestEmail: true, userId: true } });
}

/** Turn every policy in an organisation off, so later runs leave it alone. */
async function endPolicies(organisationId: string) {
  await prisma.organisation.update({ where: { id: organisationId }, data: { retentionGuestMonths: null, retentionAnswerMonths: null, retentionFeedbackTextMonths: null } });
  await prisma.event.updateMany({ where: { organisationId }, data: { retentionMonths: null } });
}

const notices = (organisationId: string) => prisma.outboxMessage.findMany({ where: { kind: RETENTION_NOTICE_OUTBOX_KIND, organisationId }, orderBy: { createdAt: "asc" } });

/** What the outbox does once a notice email is accepted: record its delivery (at a test time). */
async function deliverNotices(organisationId: string, at: Date) {
  for (const message of await notices(organisationId)) {
    await markRetentionNoticeDelivered((message.payload as { noticeBatch: string }).noticeBatch, at);
  }
}

let owner = { id: "", email: "" as string | null };
let admin = { id: "" };
let member = { id: "" };
let outsider = { id: "" };
let attendee = { id: "" };

beforeAll(async () => {
  // Nothing from another run of this suite may hold an instance limit.
  await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { retentionMaxGuestMonths: null, auditLogRetentionMonths: null } });
  const [o, a, m, x, g] = await Promise.all([makeUser("owner"), makeUser("admin"), makeUser("member"), makeUser("outsider"), makeUser("attendee")]);
  owner = o;
  admin = a;
  member = m;
  outsider = x;
  attendee = g;
});

beforeEach(() => {
  identity.id = "";
});

afterAll(async () => {
  for (const organisationId of orgIds) {
    await prisma.rSVP.deleteMany({ where: { OR: [{ event: { organisationId } }, { eventInstance: { series: { organisationId } } }] } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } });
    await prisma.outboxMessage.deleteMany({ where: { organisationId } });
    await prisma.auditEvent.deleteMany({ where: { organisationId } });
  }
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { retentionMaxGuestMonths: null, auditLogRetentionMonths: null } });
  await prisma.operationalHeartbeat.deleteMany({ where: { key: RETENTION_HEARTBEAT_KEY } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("off by default", () => {
  it("changes nothing for an organisation that never chose a period", async () => {
    const org = await makeOrg("off", [{ userId: owner.id, role: MembershipRole.OWNER }]);
    const event = await makeEvent(org.id, new Date("2020-01-10T18:00:00Z"));
    await seedGuests(event.id, attendee.id);
    const before = await rsvpSnapshot(event.id);
    await runRetentionWork(new Date("2027-06-01T00:00:00Z"), later());
    expect(await rsvpSnapshot(event.id)).toEqual(before);
    expect(await prisma.retentionState.count({ where: { organisationId: org.id } })).toBe(0);
    expect(await notices(org.id)).toHaveLength(0);
    expect(await getEventRetention(org.id, event.id)).toBeNull();
  });
});

describe("notice, then removal in stages", () => {
  const end = new Date("2026-01-10T18:00:00Z");
  let orgId = "";
  let otherOrgId = "";
  let eventId = "";
  let otherEventId = "";
  let guests: Awaited<ReturnType<typeof seedGuests>>;
  let otherBefore: Awaited<ReturnType<typeof rsvpSnapshot>>;
  let noticeAt: Date;

  beforeAll(async () => {
    const org = await makeOrg("staged", [{ userId: owner.id, role: MembershipRole.OWNER }, { userId: admin.id, role: MembershipRole.ADMIN }], { retentionGuestMonths: 3, retentionAnswerMonths: 1, retentionFeedbackTextMonths: 1 });
    orgId = org.id;
    eventId = (await makeEvent(orgId, end)).id;
    guests = await seedGuests(eventId, attendee.id, RETENTION_BATCH * 2 + 50);
    // Another tenant with the same kind of data and no policy.
    const other = await makeOrg("bystander", [{ userId: outsider.id, role: MembershipRole.OWNER }]);
    otherOrgId = other.id;
    otherEventId = (await makeEvent(otherOrgId, end)).id;
    await seedGuests(otherEventId, attendee.id);
    otherBefore = await rsvpSnapshot(otherEventId);
  });

  afterAll(async () => {
    await endPolicies(orgId);
  });

  it("sends nothing while no part is within 14 days", async () => {
    await runRetentionWork(new Date(addMonths(end, 1).getTime() - 20 * DAY), later());
    expect(await prisma.retentionState.count({ where: { eventId } })).toBe(0);
    expect(await notices(orgId)).toHaveLength(0);
  });

  it("tells the owners, not the admins, once the first removal is 14 days away; once only", async () => {
    noticeAt = new Date(addMonths(end, 1).getTime() - 10 * DAY);
    const result = await runRetentionWork(noticeAt, later());
    expect(result).toMatchObject({ notices: 1, complete: true });
    const state = await prisma.retentionState.findUniqueOrThrow({ where: { eventId } });
    expect(state).toMatchObject({ organisationId: orgId, noticeAt, noticeDeliveredAt: null, answersRemovedAt: null, guestsRemovedAt: null });
    const queued = await notices(orgId);
    expect(queued).toHaveLength(1);
    const payload = queued[0]!.payload as { to: string; userId: string; noticeBatch: string; items: Array<{ title: string; what: string; date: string }> };
    expect(payload).toMatchObject({ to: owner.email, userId: owner.id, noticeBatch: state.noticeBatch });
    // Removal is 14 days after the notice, which is later than the policy's due date here.
    expect(payload.items).toEqual([{ title: expect.stringMatching(/^Meetup /), what: "Registration answers", date: "14 Feb 2026" }]);
    // Titles and counts only in the audit: no names or addresses.
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgId, action: "RETENTION_NOTICE_QUEUED" } });
    expect(audit.metadata).toEqual({ targets: 1, recipients: 1 });

    await runRetentionWork(new Date(noticeAt.getTime() + DAY), later());
    expect(await notices(orgId)).toHaveLength(1);
    await deliverNotices(orgId, noticeAt);
    const schedule = await getEventRetention(orgId, eventId, noticeAt);
    expect(schedule?.next).toMatchObject({ stage: "answers", removeOn: new Date(noticeAt.getTime() + 14 * DAY) });
  });

  it("removes nothing until the notice is 14 days old", async () => {
    await runRetentionWork(new Date(noticeAt.getTime() + 13 * DAY), later());
    expect(await prisma.rsvpAnswer.count({ where: { rsvp: { eventId } } })).toBe(2);
  });

  it("removes answers and feedback text first, keeping names, ratings and counts", async () => {
    const before = await rsvpSnapshot(eventId);
    await runRetentionWork(new Date(noticeAt.getTime() + 14 * DAY), later());
    expect(await prisma.rsvpAnswer.count({ where: { rsvp: { eventId } } })).toBe(0);
    const answers = await prisma.eventFeedbackAnswer.findMany({ where: { response: { form: { eventId } } }, select: { fieldType: true } });
    expect(answers.map((answer) => answer.fieldType).sort()).toEqual([RegistrationFieldType.RADIO, RegistrationFieldType.RADIO]);
    expect(await rsvpSnapshot(eventId)).toEqual(before);
    const state = await prisma.retentionState.findUniqueOrThrow({ where: { eventId } });
    expect(state.answersRemovedAt).not.toBeNull();
    expect(state.feedbackTextRemovedAt).not.toBeNull();
    expect(state.guestsRemovedAt).toBeNull();
  });

  it("anonymises every registration through the registry in batches when the guests are due, and nobody else's", async () => {
    const before = await rsvpSnapshot(eventId);
    const now = new Date(addMonths(end, 3).getTime() + DAY);
    const result = await runRetentionWork(now, later());
    expect(result.complete).toBe(true);
    const after = await rsvpSnapshot(eventId);
    expect(after).toHaveLength(before.length);
    for (const [index, row] of after.entries()) {
      expect(row).toMatchObject({ id: before[index]!.id, status: before[index]!.status, checkedInAt: before[index]!.checkedInAt, isCrew: before[index]!.isCrew, guestName: ANONYMISED_NAME, guestEmail: anonymisedEmail(row.id), userId: null });
    }
    const child = await prisma.rSVP.findUniqueOrThrow({ where: { id: guests.child.id } });
    expect(child).toMatchObject({ guardianName: ANONYMISED_NAME, attendeeKey: `child:${guests.guest.id}:1` });
    expect(await prisma.eventInvite.count({ where: { eventId } })).toBe(0);
    expect(await prisma.eventCrewMember.findUniqueOrThrow({ where: { rsvpId: guests.crew.id } })).toMatchObject({ name: ANONYMISED_NAME, showOnPage: false, role: "Door lead" });
    const feedback = await prisma.eventFeedbackResponse.findMany({ where: { form: { eventId } }, select: { rsvpId: true, certificateToken: true } });
    expect(feedback.every((response) => response.rsvpId === null && response.certificateToken === null)).toBe(true);
    expect(await prisma.eventFeedbackAnswer.count({ where: { response: { form: { eventId } }, fieldType: { in: [RegistrationFieldType.EMAIL, RegistrationFieldType.PHONE] } } })).toBe(0);
    const state = await prisma.retentionState.findUniqueOrThrow({ where: { eventId } });
    expect(state.guestsRemovedAt).toEqual(now);
    const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgId, action: "RETENTION_PERSONAL_DATA_REMOVED", targetId: eventId }, select: { metadata: true } });
    expect(audits.map((audit) => (audit.metadata as { stage: string }).stage).sort()).toEqual(["answers", "feedbackText", "guests"]);
    // The other organisation is untouched.
    expect(await rsvpSnapshot(otherEventId)).toEqual(otherBefore);
    expect(await prisma.eventInvite.count({ where: { eventId: otherEventId } })).toBe(2);
    expect(await prisma.retentionState.count({ where: { organisationId: otherOrgId } })).toBe(0);
  });

  it("removes someone added after the removal at the next run, without a new notice", async () => {
    const email = `late-${suffix}@example.test`;
    const late = await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: "Late Addition", status: RsvpStatus.CONFIRMED } });
    await runRetentionWork(new Date(Date.now() + 2 * DAY), later());
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ guestName: ANONYMISED_NAME, guestEmail: anonymisedEmail(late.id) });
    expect(await notices(orgId)).toHaveLength(1);
  });
});

describe("the 14 days run from the notice's delivery", () => {
  it("removes nothing while the notice is undelivered, sends it again after 14 days, and counts only the new one", async () => {
    const org = await makeOrg("undelivered", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 3 });
    const event = await makeEvent(org.id, new Date("2025-01-10T18:00:00Z"));
    await seedGuests(event.id, attendee.id);
    const before = await rsvpSnapshot(event.id);
    const first = new Date("2026-01-01T00:00:00Z");
    await runRetentionWork(first, later());
    const original = ((await notices(org.id))[0]!.payload as { noticeBatch: string }).noticeBatch;
    // Queued, never delivered: no second email yet and nothing removed.
    await runRetentionWork(new Date(first.getTime() + 13 * DAY), later());
    expect(await notices(org.id)).toHaveLength(1);
    await runRetentionWork(new Date(first.getTime() + 20 * DAY), later());
    expect(await rsvpSnapshot(event.id)).toEqual(before);
    const queued = await notices(org.id);
    expect(queued).toHaveLength(2);
    const resent = (queued[1]!.payload as { noticeBatch: string }).noticeBatch;
    expect(resent).not.toBe(original);
    expect(await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } })).toMatchObject({ noticeBatch: resent, noticeAt: new Date(first.getTime() + 20 * DAY), noticeDeliveredAt: null });
    // The replaced email arriving late no longer counts.
    expect(await markRetentionNoticeDelivered(original, new Date(first.getTime() + 20 * DAY))).toBe(0);
    const delivered = new Date(first.getTime() + 21 * DAY);
    expect(await markRetentionNoticeDelivered(resent, delivered)).toBe(1);
    await runRetentionWork(new Date(delivered.getTime() + 13 * DAY), later());
    expect(await rsvpSnapshot(event.id)).toEqual(before);
    await runRetentionWork(new Date(delivered.getTime() + 14 * DAY), later());
    expect((await rsvpSnapshot(event.id)).every((row) => row.guestName === ANONYMISED_NAME)).toBe(true);
    await endPolicies(org.id);
  });

  it("follows the policy from the notice date when no owner can receive email", async () => {
    const unreachable = await prisma.user.create({ data: { name: "No Address" } });
    userIds.push(unreachable.id);
    const org = await makeOrg("unreachable", [{ userId: unreachable.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 3 });
    const event = await makeEvent(org.id, new Date("2025-01-10T18:00:00Z"));
    await seedGuests(event.id, attendee.id);
    const first = new Date("2026-01-01T00:00:00Z");
    await runRetentionWork(first, later());
    expect(await notices(org.id)).toHaveLength(0);
    expect(await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } })).toMatchObject({ noticeAt: first, noticeDeliveredAt: first });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: org.id, action: "RETENTION_NOTICE_QUEUED" } });
    expect(audit.metadata).toEqual({ targets: 1, recipients: 0 });
    await runRetentionWork(new Date(first.getTime() + 14 * DAY), later());
    expect((await rsvpSnapshot(event.id)).every((row) => row.guestName === ANONYMISED_NAME)).toBe(true);
    await endPolicies(org.id);
  });
});

describe("handing over between passes", () => {
  it("stops when the pass runs out of time and the next pass carries on", async () => {
    const org = await makeOrg("handover", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 3 });
    const event = await makeEvent(org.id, new Date("2025-01-10T18:00:00Z"));
    await seedGuests(event.id, attendee.id);
    const now = new Date("2026-01-01T00:00:00Z");
    expect(await runRetentionWork(now, Date.now() - 1)).toMatchObject({ complete: false, notices: 0 });
    expect(await prisma.retentionState.count({ where: { eventId: event.id } })).toBe(0);
    expect(await runRetentionWork(now, later())).toMatchObject({ complete: true, notices: 1 });
    await endPolicies(org.id);
  });

  it("resumes after the last organisation the previous pass finished", async () => {
    const first = await makeOrg("resume-a", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 6 });
    const second = await makeOrg("resume-b", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 6 });
    const [earlier, laterOrg] = [first, second].sort((a, b) => (a.id < b.id ? -1 : 1));
    await makeEvent(earlier!.id, new Date("2025-01-10T18:00:00Z"));
    await makeEvent(laterOrg!.id, new Date("2025-01-10T18:00:00Z"));
    const now = new Date("2026-01-01T00:00:00Z");
    // Out of time before any organisation: the cursor stays where it was.
    expect(await runRetentionWork(now, Date.now() - 1, earlier!.id)).toMatchObject({ complete: false, resumeAfter: earlier!.id });
    const result = await runRetentionWork(now, later(), earlier!.id);
    expect(result.complete).toBe(true);
    expect(result.resumeAfter! >= laterOrg!.id).toBe(true);
    expect(await notices(earlier!.id)).toHaveLength(0);
    expect(await notices(laterOrg!.id)).toHaveLength(1);

    // The scheduler wrapper reads the cursor a hand-over left and clears it when the run completes.
    await prisma.operationalHeartbeat.upsert({
      where: { key: RETENTION_HEARTBEAT_KEY },
      create: { key: RETENTION_HEARTBEAT_KEY, resumeAfter: laterOrg!.id },
      update: { lastStartedAt: null, lastSucceededAt: null, resumeAfter: laterOrg!.id },
    });
    expect(await runRetentionPolicies({ now, budgetMs: 60_000 })).toMatchObject({ complete: true });
    expect(await notices(earlier!.id)).toHaveLength(0);
    expect(await prisma.operationalHeartbeat.findUniqueOrThrow({ where: { key: RETENTION_HEARTBEAT_KEY } })).toMatchObject({ resumeAfter: null });
    await prisma.operationalHeartbeat.deleteMany({ where: { key: RETENTION_HEARTBEAT_KEY } });
    await endPolicies(earlier!.id);
    await endPolicies(laterOrg!.id);
  });

  it("queues one notice per owner when two passes race", async () => {
    const org = await makeOrg("race", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 6 });
    await makeEvent(org.id, new Date("2025-01-10T18:00:00Z"));
    const now = new Date("2026-01-01T00:00:00Z");
    await Promise.all([runRetentionWork(now, later()), runRetentionWork(now, later())]);
    expect(await notices(org.id)).toHaveLength(1);
    expect(await prisma.retentionState.count({ where: { organisationId: org.id } })).toBe(1);
    await endPolicies(org.id);
  });
});

describe("one event's shorter period", () => {
  it("applies to that event only, even with the organisation's policy off", async () => {
    const org = await makeOrg("override", [{ userId: owner.id, role: MembershipRole.OWNER }]);
    const short = await makeEvent(org.id, new Date("2025-06-01T18:00:00Z"), { retentionMonths: 1 });
    const kept = await makeEvent(org.id, new Date("2025-06-01T18:00:00Z"));
    await seedGuests(short.id, attendee.id);
    await seedGuests(kept.id, attendee.id);
    const keptBefore = await rsvpSnapshot(kept.id);
    const first = new Date("2026-01-01T00:00:00Z");
    await runRetentionWork(first, later());
    await deliverNotices(org.id, first);
    await runRetentionWork(new Date(first.getTime() + 15 * DAY), later());
    expect((await rsvpSnapshot(short.id)).every((row) => row.guestName === ANONYMISED_NAME)).toBe(true);
    expect(await rsvpSnapshot(kept.id)).toEqual(keptBefore);
    await endPolicies(org.id);
  });
});

describe("event groups and series dates", () => {
  it("anonymises a group's bookings, passes, answers and pass registrations, and a series date's registrations", async () => {
    const org = await makeOrg("groups", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 3 });
    const group = await prisma.eventGroup.create({
      data: { organisationId: org.id, title: "Family day", slug: `family-${suffix}`, startDateTime: new Date("2025-05-01T08:00:00Z"), endDateTime: new Date("2025-05-01T18:00:00Z"), timezone: "UTC", isPublished: true, collectMinorDetails: true },
    });
    const hall = await makeEvent(org.id, new Date("2025-05-01T17:00:00Z"), { eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY });
    const field = await prisma.eventGroupField.create({ data: { groupId: group.id, key: "needs", label: "Access needs", type: RegistrationFieldType.TEXT, askPer: "PERSON" } });
    const contactEmail = `contact-${suffix}@example.test`;
    const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Pat Parent", contactEmail, manageTokenHash: randomBytes(32).toString("hex"), guardianConsentAt: new Date("2025-04-01T10:00:00Z"), consentTextVersion: "2026-12-1" } });
    const pass = await prisma.pass.create({
      data: { bookingId: booking.id, eventGroupId: group.id, name: "Kim Child", isMinor: true, isChild: true, age: 9, guardianName: "Pat Parent", guardianPhone: "+447700900123", scanCode: `yyp_${token()}`, viewToken: token(), answers: { create: [{ bookingId: booking.id, fieldId: field.id, valueText: "Wheelchair" }] } },
    });
    const passRsvp = await prisma.rSVP.create({ data: { eventId: hall.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: "Kim Child", status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2025-05-01T09:30:00Z") } });

    const series = await prisma.eventSeries.create({ data: { organisationId: org.id, title: "Weekly", slug: `weekly-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC" } });
    const occurrence = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date("2025-05-02T18:00:00Z"), endDateTime: new Date("2025-05-02T20:00:00Z") } });
    const upcoming = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date("2027-05-02T18:00:00Z"), endDateTime: new Date("2027-05-02T20:00:00Z") } });
    const seriesEmail = `series-${suffix}@example.test`;
    const pastSeat = await prisma.rSVP.create({ data: { eventInstanceId: occurrence.id, attendeeKey: `guest:${seriesEmail}`, guestEmail: seriesEmail, guestName: "Sam Series", status: RsvpStatus.CONFIRMED } });
    const futureSeat = await prisma.rSVP.create({ data: { eventInstanceId: upcoming.id, attendeeKey: `guest:${seriesEmail}`, guestEmail: seriesEmail, guestName: "Sam Series", status: RsvpStatus.CONFIRMED } });

    const first = new Date("2026-01-01T00:00:00Z");
    await runRetentionWork(first, later());
    expect(await prisma.retentionState.count({ where: { organisationId: org.id } })).toBe(3);
    await deliverNotices(org.id, first);
    await runRetentionWork(new Date(first.getTime() + 15 * DAY), later());

    expect(await prisma.passBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ contactName: ANONYMISED_NAME, contactEmail: anonymisedEmail(booking.id), guardianConsentAt: null });
    expect(await prisma.pass.findUniqueOrThrow({ where: { id: pass.id } })).toMatchObject({ name: ANONYMISED_NAME, age: null, guardianName: null, guardianPhone: null });
    expect(await prisma.passAnswer.count({ where: { bookingId: booking.id } })).toBe(0);
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: passRsvp.id } })).toMatchObject({ guestName: ANONYMISED_NAME, attendeeKey: `pass:${pass.id}`, checkedInAt: new Date("2025-05-01T09:30:00Z") });
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: pastSeat.id } })).toMatchObject({ guestName: ANONYMISED_NAME });
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: futureSeat.id } })).toMatchObject({ guestName: "Sam Series", guestEmail: seriesEmail });
    await endPolicies(org.id);
  });
});

describe("changing a policy", () => {
  let orgId = "";
  let eventId = "";
  let groupedEventId = "";
  let otherEventId = "";

  beforeAll(async () => {
    const org = await makeOrg("settings", [
      { userId: owner.id, role: MembershipRole.OWNER },
      { userId: admin.id, role: MembershipRole.ADMIN },
      { userId: member.id, role: MembershipRole.MEMBER },
    ]);
    orgId = org.id;
    eventId = (await makeEvent(orgId, new Date("2025-01-10T18:00:00Z"))).id;
    const group = await prisma.eventGroup.create({ data: { organisationId: orgId, title: "Grouped", slug: `grouped-${suffix}`, startDateTime: new Date("2025-01-01T08:00:00Z"), endDateTime: new Date("2025-01-01T18:00:00Z"), timezone: "UTC" } });
    groupedEventId = (await makeEvent(orgId, new Date("2025-01-01T17:00:00Z"), { eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY })).id;
    const other = await makeOrg("settings-other", [{ userId: outsider.id, role: MembershipRole.OWNER }]);
    otherEventId = (await makeEvent(other.id, new Date("2025-01-10T18:00:00Z"))).id;
  });

  afterAll(async () => {
    await endPolicies(orgId);
  });

  it("lets only the owner change the organisation's policy", async () => {
    const input = { organisationSlug: `retention-settings-${suffix}`, guestMonths: 12, answerMonths: 3, feedbackTextMonths: null };
    for (const userId of [admin.id, member.id, outsider.id]) {
      identity.id = userId;
      expect(await updateOrganisationRetentionAction(input)).toEqual({ ok: false, error: "Only the organisation's owner can change the retention policy." });
    }
    identity.id = "";
    expect(await updateOrganisationRetentionAction(input)).toEqual({ ok: false, error: "You must be signed in." });
    identity.id = owner.id;
    expect(await updateOrganisationRetentionAction({ ...input, guestMonths: 5 })).toEqual({ ok: false, error: "Choose one of the offered periods." });
    expect(await updateOrganisationRetentionAction({ ...input, answerMonths: 24 })).toMatchObject({ ok: false, field: "answerMonths" });
    expect(await updateOrganisationRetentionAction(input)).toMatchObject({ ok: true });
    expect(await prisma.organisation.findUniqueOrThrow({ where: { id: orgId }, select: { retentionGuestMonths: true, retentionAnswerMonths: true } })).toEqual({ retentionGuestMonths: 12, retentionAnswerMonths: 3 });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgId, action: "RETENTION_POLICY_UPDATED" }, orderBy: { createdAt: "desc" } });
    expect(audit).toMatchObject({ actorUserId: owner.id, metadata: { guestMonths: 12, answerMonths: 3, feedbackTextMonths: null, noticesWithdrawn: 0 } });
  });

  it("lets owners and admins shorten one event, never lengthen it, never on another tenant's or a grouped event", async () => {
    const slug = `retention-settings-${suffix}`;
    identity.id = member.id;
    expect(await updateEventRetentionAction({ organisationSlug: slug, eventId, months: 3 })).toEqual({ ok: false, error: "Only organisation owners and admins can change an event's retention period." });
    identity.id = outsider.id;
    expect(await updateEventRetentionAction({ organisationSlug: slug, eventId, months: 3 })).toEqual({ ok: false, error: "Only organisation owners and admins can change an event's retention period." });
    identity.id = admin.id;
    expect(await updateEventRetentionAction({ organisationSlug: slug, eventId, months: 24 })).toMatchObject({ ok: false, field: "eventMonths" });
    expect(await updateEventRetentionAction({ organisationSlug: slug, eventId: otherEventId, months: 3 })).toEqual({ ok: false, error: "Event not found." });
    expect(await updateEventRetentionAction({ organisationSlug: slug, eventId: groupedEventId, months: 3 })).toMatchObject({ ok: false, field: "eventMonths" });
    expect(await updateEventRetentionAction({ organisationSlug: slug, eventId, months: 3 })).toEqual({ ok: true, data: undefined });
    expect(await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { retentionMonths: true } })).toEqual({ retentionMonths: 3 });
    expect(await prisma.event.findUniqueOrThrow({ where: { id: otherEventId }, select: { retentionMonths: true } })).toEqual({ retentionMonths: null });
  });

  it("withdraws notices that have not led to a removal, so owners are told again", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    await runRetentionWork(now, later());
    expect(await prisma.retentionState.count({ where: { eventId } })).toBe(1);
    const result = await updateOrganisationRetention({ organisationId: orgId, actorUserId: owner.id }, { guestMonths: 24, answerMonths: null, feedbackTextMonths: null });
    expect(result).toMatchObject({ ok: true });
    expect(await prisma.retentionState.count({ where: { organisationId: orgId } })).toBe(0);
    // An event's change withdraws its own notice only.
    await runRetentionWork(now, later());
    const count = await prisma.retentionState.count({ where: { organisationId: orgId } });
    expect(count).toBeGreaterThan(0);
    expect(await updateEventRetention({ organisationId: orgId, actorUserId: admin.id }, eventId, null)).toMatchObject({ ok: true });
    expect(await prisma.retentionState.count({ where: { eventId } })).toBe(0);
  });

  it("withdraws a notice after an earlier part was removed, and waits 14 days from the new notice", async () => {
    const end = new Date("2025-01-10T18:00:00Z");
    const org = await makeOrg("partial", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 12, retentionAnswerMonths: 1 });
    const event = await makeEvent(org.id, end);
    await seedGuests(event.id, attendee.id);
    const noticeAt = new Date(addMonths(end, 1).getTime() - 10 * DAY);
    await runRetentionWork(noticeAt, later());
    await deliverNotices(org.id, noticeAt);
    await runRetentionWork(new Date(noticeAt.getTime() + 14 * DAY), later());
    expect(await prisma.rsvpAnswer.count({ where: { rsvp: { eventId: event.id } } })).toBe(0);
    const before = await rsvpSnapshot(event.id);

    // Months later the owner shortens the guest period to one that has already passed.
    const result = await updateOrganisationRetention({ organisationId: org.id, actorUserId: owner.id }, { guestMonths: 3, answerMonths: 1, feedbackTextMonths: null });
    expect(result).toEqual({ ok: true, data: { noticesWithdrawn: 1 } });
    const withdrawn = await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } });
    expect(withdrawn).toMatchObject({ noticeAt: null, noticeBatch: null, noticeDeliveredAt: null });
    expect(withdrawn.answersRemovedAt).not.toBeNull();

    const changedAt = new Date(addMonths(end, 6).getTime());
    await runRetentionWork(changedAt, later());
    expect(await rsvpSnapshot(event.id)).toEqual(before);
    expect(await notices(org.id)).toHaveLength(2);
    expect(await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } })).toMatchObject({ noticeAt: changedAt });
    await markRetentionNoticeDelivered(((await notices(org.id))[1]!.payload as { noticeBatch: string }).noticeBatch, changedAt);
    await runRetentionWork(new Date(changedAt.getTime() + 13 * DAY), later());
    expect(await rsvpSnapshot(event.id)).toEqual(before);
    await runRetentionWork(new Date(changedAt.getTime() + 14 * DAY), later());
    expect((await rsvpSnapshot(event.id)).every((row) => row.guestName === ANONYMISED_NAME)).toBe(true);
    await endPolicies(org.id);
  });

  it("withdraws nothing when the same values are saved again", async () => {
    const org = await makeOrg("unchanged", [{ userId: owner.id, role: MembershipRole.OWNER }], { retentionGuestMonths: 6 });
    const event = await makeEvent(org.id, new Date("2025-01-10T18:00:00Z"), { retentionMonths: 3 });
    const now = new Date("2026-01-01T00:00:00Z");
    await runRetentionWork(now, later());
    const state = await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } });
    expect(await updateOrganisationRetention({ organisationId: org.id, actorUserId: owner.id }, { guestMonths: 6, answerMonths: null, feedbackTextMonths: null })).toEqual({ ok: true, data: { noticesWithdrawn: 0 } });
    expect(await updateEventRetention({ organisationId: org.id, actorUserId: owner.id }, event.id, 3)).toMatchObject({ ok: true });
    expect(await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } })).toEqual(state);
    await endPolicies(org.id);
  });
});

describe("instance limit and audit log", () => {
  afterAll(async () => {
    await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { retentionMaxGuestMonths: null, auditLogRetentionMonths: null } });
  });

  it("caps organisations, including those whose own policy is off, and refuses periods it does not offer", async () => {
    expect(await updateInstanceRetention(owner.id, { retentionMaxGuestMonths: 5, auditLogRetentionMonths: null })).toMatchObject({ ok: false });
    expect(await updateInstanceRetention(owner.id, { retentionMaxGuestMonths: null, auditLogRetentionMonths: 6 })).toMatchObject({ ok: false });
    expect(await updateInstanceRetention(owner.id, { retentionMaxGuestMonths: 6, auditLogRetentionMonths: null })).toMatchObject({ ok: true });
    const org = await makeOrg("capped", [{ userId: owner.id, role: MembershipRole.OWNER }]);
    expect(await updateOrganisationRetention({ organisationId: org.id, actorUserId: owner.id }, { guestMonths: 12, answerMonths: null, feedbackTextMonths: null })).toMatchObject({ ok: false, field: "guestMonths" });
    const event = await makeEvent(org.id, new Date("2026-01-10T18:00:00Z"));
    const schedule = await getEventRetention(org.id, event.id, new Date("2026-02-01T00:00:00Z"));
    expect(schedule?.periods.guests).toBe(6);
    expect(schedule?.next?.dueAt).toEqual(new Date("2026-07-10T18:00:00Z"));
    await updateInstanceRetention(owner.id, { retentionMaxGuestMonths: null, auditLogRetentionMonths: null });
  });

  it("deletes audit entries older than the audit retention, and only those", async () => {
    const org = await makeOrg("audit", [{ userId: owner.id, role: MembershipRole.OWNER }]);
    const now = new Date();
    const old = await prisma.auditEvent.create({ data: { action: "TEST_OLD", organisationId: org.id, createdAt: new Date(addMonths(now, -13).getTime() - DAY) } });
    const recent = await prisma.auditEvent.create({ data: { action: "TEST_RECENT", organisationId: org.id, createdAt: new Date(addMonths(now, -11).getTime()) } });
    await updateInstanceRetention(owner.id, { retentionMaxGuestMonths: null, auditLogRetentionMonths: 12 });
    const result = await runRetentionWork(now, later());
    expect(result.auditEntriesDeleted).toBeGreaterThanOrEqual(1);
    expect(await prisma.auditEvent.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.auditEvent.findUnique({ where: { id: recent.id } })).not.toBeNull();
    expect(await prisma.auditEvent.findFirst({ where: { action: "AUDIT_LOG_PURGED" }, orderBy: { createdAt: "desc" } })).toMatchObject({ metadata: { olderThanMonths: 12 } });
  });
});

describe("the daily claim", () => {
  it("lets one runner in at a time, and none again within a day of a complete run", async () => {
    await prisma.operationalHeartbeat.deleteMany({ where: { key: RETENTION_HEARTBEAT_KEY } });
    const now = new Date();
    const claims = await Promise.all([claimRetentionRun(now), claimRetentionRun(now), claimRetentionRun(now)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    // A claim older than the lease (a runner that died) is taken over.
    expect(await claimRetentionRun(new Date(now.getTime() + 11 * 60_000))).toBe(true);

    await prisma.operationalHeartbeat.deleteMany({ where: { key: RETENTION_HEARTBEAT_KEY } });
    const result = await runRetentionPolicies({ now, budgetMs: 60_000 });
    expect(result).toMatchObject({ complete: true });
    const heartbeat = await prisma.operationalHeartbeat.findUniqueOrThrow({ where: { key: RETENTION_HEARTBEAT_KEY } });
    expect(heartbeat.lastSucceededAt).not.toBeNull();
    expect(heartbeat.lastError).toBeNull();
    expect(await runRetentionPolicies({ now: new Date(now.getTime() + 60 * 60_000) })).toBeNull();
    expect(await claimRetentionRun(new Date(now.getTime() + 2 * 60 * 60_000))).toBe(false);
  });
});

describe("delivering the owners' notice", () => {
  it("sends only to someone who is still an owner, at their account's address", async () => {
    const { enqueueRetentionNotice, deliverOutboxBatch } = await import("@/lib/outbox");
    const org = await makeOrg("delivery", [{ userId: owner.id, role: MembershipRole.OWNER }, { userId: admin.id, role: MembershipRole.ADMIN }]);
    const items = [{ title: "Spring meetup", date: "3 Jun 2027", what: "Guests' personal details" }];
    const event = await makeEvent(org.id, new Date("2025-01-10T18:00:00Z"));
    const noticeBatch = randomUUID();
    await prisma.retentionState.create({ data: { organisationId: org.id, eventId: event.id, noticeAt: new Date(), noticeBatch } });
    const notice = { organisationId: org.id, noticeBatch, items, more: 0 };
    const toOwner = await enqueueRetentionNotice(prisma, { ...notice, to: owner.email!, userId: owner.id });
    const toAdmin = await enqueueRetentionNotice(prisma, { ...notice, to: `admin-${suffix}@example.test`, userId: admin.id });
    const wrongAddress = await enqueueRetentionNotice(prisma, { ...notice, to: `someone-else-${suffix}@example.test`, userId: owner.id });
    // A notice a policy change withdrew, or a resend replaced, is not sent.
    const replaced = await enqueueRetentionNotice(prisma, { ...notice, noticeBatch: randomUUID(), to: owner.email!, userId: owner.id });
    for (let pass = 0; pass < 5; pass += 1) await deliverOutboxBatch(100);
    expect(await prisma.outboxMessage.findUnique({ where: { id: toOwner.id }, select: { status: true } })).toEqual({ status: "SENT" });
    expect(await prisma.outboxMessage.findUnique({ where: { id: toAdmin.id } })).toBeNull();
    expect(await prisma.outboxMessage.findUnique({ where: { id: wrongAddress.id } })).toBeNull();
    expect(await prisma.outboxMessage.findUnique({ where: { id: replaced.id } })).toBeNull();
    // Earlier tests' notices may go out in the same passes; never to anyone but the owner.
    expect(sentNotices.length).toBeGreaterThan(0);
    expect(sentNotices.every((notice) => notice.to === owner.email)).toBe(true);
    // The delivery starts the 14 days.
    const state = await prisma.retentionState.findUniqueOrThrow({ where: { eventId: event.id } });
    expect(state.noticeDeliveredAt).not.toBeNull();
  });
});
